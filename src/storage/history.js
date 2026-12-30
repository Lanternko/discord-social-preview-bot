const { statement, withTransaction } = require("./database");
const MAX_TURNS = 500;

function participants(turn) {
  return [turn.userId, ...(turn.scope?.members || []), ...(turn.sourceIds || [])].filter(Boolean);
}

function addMembers(id, turn) {
  for (const member of participants(turn)) {
    statement("INSERT OR IGNORE INTO exchange_members VALUES (?,?)").run(id, member);
  }
}

// The legacy log can start with an orphan reply or end with a partial
// exchange. Keep these as singletons, never join across events or deletions.
function insertTurns(guildId, channelId, turns, { append = false } = {}) {
  // Index-only lookups on the append path. Do not sort or materialize all
  // the older message bodies just to allocate a sequence number.
  let seq = append ? statement(`SELECT max(
    coalesce((SELECT max(seq) FROM exchanges WHERE channel_id=?),0),
    coalesce((SELECT max(seq) FROM channel_events WHERE channel_id=?),0)) AS seq`)
    .get(channelId, channelId).seq : 0;
  let start = 0;
  if (seq && turns[0]?.role === "assistant") {
    const row = statement(`UPDATE exchanges SET answer=? WHERE channel_id=? AND seq=? AND guild_id IS ?
      AND answer IS NULL AND json_extract(body,'$.role')='user' RETURNING id`)
      .get(JSON.stringify(turns[0]), channelId, seq, guildId);
    if (row) {
      addMembers(row.id, turns[0]);
      start++;
    }
  }
  for (let i = start; i < turns.length; i++) {
    const first = turns[i];
    const body = JSON.stringify(first);
    const at = first.at ?? 0;
    if (first.role === "event") {
      statement("INSERT INTO channel_events(guild_id,channel_id,seq,user_id,at,body) VALUES (?,?,?,?,?,?)")
        .run(guildId, channelId, ++seq, first.userId ?? null, at, body);
      continue;
    }
    const answer = first.role === "user" && turns[i + 1]?.role === "assistant" ? turns[++i] : null;
    const { lastInsertRowid } = statement(`INSERT INTO exchanges(guild_id,channel_id,seq,at,body,answer)
      VALUES (?,?,?,?,?,?)`).run(guildId, channelId, ++seq, at, body, answer && JSON.stringify(answer));
    addMembers(lastInsertRowid, first);
    if (answer) addMembers(lastInsertRowid, answer);
  }
}

function appendTurns(guildId, channelId, turns) {
  if (!turns.length) return;
  withTransaction(() => {
    insertTurns(guildId, channelId, turns, { append: true });
    const { total } = statement(`SELECT
      coalesce((SELECT sum(turns) FROM exchanges WHERE channel_id=?),0) +
      (SELECT count(*) FROM channel_events WHERE channel_id=?) AS total`).get(channelId, channelId);
    if (total <= MAX_TURNS) return;
    // Evict complete exchanges, even when the cutoff bisects a pair.
    const oldest = statement(`SELECT seq,turns FROM exchanges WHERE channel_id=?
      UNION ALL SELECT seq,1 FROM channel_events WHERE channel_id=? ORDER BY seq LIMIT 2`).all(channelId, channelId);
    let excess = total - MAX_TURNS;
    for (const row of oldest) {
      statement("DELETE FROM exchanges WHERE channel_id=? AND seq=?").run(channelId, row.seq);
      statement("DELETE FROM channel_events WHERE channel_id=? AND seq=?").run(channelId, row.seq);
      if ((excess -= row.turns) <= 0) break;
    }
  });
}

function readPairs(guildId, channelId, { withIds = false } = {}) {
  return statement(`SELECT seq,body,answer,id FROM exchanges WHERE guild_id IS ? AND channel_id=?
    UNION ALL SELECT seq,body,NULL,-id FROM channel_events WHERE guild_id IS ? AND channel_id=?
    ORDER BY seq`).all(guildId, channelId, guildId, channelId).map(row => {
    const pair = [JSON.parse(row.body), row.answer ? JSON.parse(row.answer) : null];
    if (withIds) pair.push(row.id);
    return pair;
  });
}

module.exports = { MAX_TURNS, appendTurns, insertTurns, readPairs, participants };
