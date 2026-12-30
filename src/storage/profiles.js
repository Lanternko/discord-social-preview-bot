const { statement, withTransaction } = require("./database");

function readUser(guildId, userId, { includePending = true } = {}) {
  const row = statement("SELECT body FROM user_profiles WHERE guild_id=? AND user_id=?").get(guildId, userId);
  if (!row) return null;
  const entry = JSON.parse(row.body);
  if (includePending) entry.pendingInteractions = statement(`SELECT body FROM pending_interactions
    WHERE guild_id=? AND user_id=? ORDER BY id`).all(guildId, userId).map(r => JSON.parse(r.body));
  if (entry.aliases?.length) {
    for (const alias of entry.aliases) alias.evidence = [];
    for (const evidence of statement(`SELECT alias_index,body FROM alias_evidence
      WHERE guild_id=? AND user_id=? ORDER BY alias_index,position`).all(guildId, userId)) {
      entry.aliases[evidence.alias_index].evidence.push(JSON.parse(evidence.body));
    }
  }
  return entry;
}

// Alias order can change when new evidence arrives. Replace just that
// member's bounded evidence set together with its ordered alias metadata.
function writeUser(guildId, userId, entry, { aliasesChanged = false } = {}) {
  const { pendingInteractions, ...profile } = entry;
  if (entry.aliases) profile.aliases = entry.aliases.map(({ evidence, ...alias }) => alias);
  const save = () => {
    statement(`INSERT INTO user_profiles VALUES (?,?,?)
      ON CONFLICT(guild_id,user_id) DO UPDATE SET body=excluded.body`).run(guildId, userId, JSON.stringify(profile));
    if (!aliasesChanged) return;
    statement("DELETE FROM alias_evidence WHERE guild_id=? AND user_id=?").run(guildId, userId);
    for (const [i, alias] of (entry.aliases || []).entries()) {
      for (const [j, ev] of (alias.evidence || []).entries()) {
        statement("INSERT INTO alias_evidence VALUES (?,?,?,?,?,?,?)")
          .run(guildId, userId, i, j, ev.speakerId ?? null, ev.messageId ?? null, JSON.stringify(ev));
      }
    }
  };
  if (aliasesChanged) withTransaction(save);
  else save();
}

function insertPending(guildId, userId, item, sourceIds = item.sourceIds) {
  const { lastInsertRowid } = statement("INSERT INTO pending_interactions(guild_id,user_id,message_id,body) VALUES (?,?,?,?)")
    .run(guildId, userId, item.messageId ?? null, JSON.stringify(item));
  for (const id of new Set(sourceIds || [])) {
    statement("INSERT INTO pending_sources VALUES (?,?)").run(lastInsertRowid, id);
  }
}

function readGuild(guildId, includeContexts = true) {
  const row = statement("SELECT body FROM guild_profiles WHERE guild_id=?").get(guildId);
  if (!row) return null;
  const entry = JSON.parse(row.body);
  if (includeContexts) entry.pendingContexts = statement(`SELECT body FROM pending_contexts
    WHERE guild_id=? ORDER BY id`).all(guildId).map(r => JSON.parse(r.body));
  return entry;
}

function writeGuild(guildId, entry) {
  const { pendingContexts, ...profile } = entry;
  statement(`INSERT INTO guild_profiles VALUES (?,?) ON CONFLICT(guild_id)
    DO UPDATE SET body=excluded.body`).run(guildId, JSON.stringify(profile));
}

function insertContext(guildId, snapshot) {
  statement("INSERT INTO pending_contexts(guild_id,body) VALUES (?,?)").run(guildId, JSON.stringify(snapshot));
}

module.exports = { readUser, writeUser, insertPending, readGuild, writeGuild, insertContext };
