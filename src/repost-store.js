// A missing setting is on. Disabling also forgets all sightings in that guild.
const path = require("node:path");
const memoryPrefs = require("./memory-preferences");
const { statement, withTransaction } = require("./storage/database");
const STORE_PATH = path.join(__dirname, "..", "data", "repost-police.json");
const DAY_MS = 24 * 60 * 60 * 1000;
const REPOST_WINDOW_MS = 7 * DAY_MS; // Ticket lookups and short-link retries.
const REPOST_RETENTION_DAYS = 90;
const REPOST_RETENTION_MS = REPOST_RETENTION_DAYS * DAY_MS;
const DEFAULT_RANKING_DAYS = 30;
const MAX_TICKET_CANDIDATES = 5;

function isRepostPoliceOn(guildId) {
  return Boolean(guildId) && statement("SELECT enabled FROM repost_settings WHERE guild_id=?").get(guildId)?.enabled !== 0;
}

function setRepostPolice(guildId, on) {
  if (!guildId) throw Error("guildId required");
  if (isRepostPoliceOn(guildId) === on) return;
  withTransaction(() => {
    statement("INSERT INTO repost_settings VALUES (?,?) ON CONFLICT DO UPDATE SET enabled=excluded.enabled")
      .run(guildId, Number(on));
    if (!on) {
      statement("DELETE FROM repost_sightings WHERE guild_id=?").run(guildId);
      // A later re-enable must not revive boards from the erased data.
      memoryPrefs.invalidate(guildId);
    }
  });
}

function findSightings(guildId, key, { messageId, at }) {
  // Limit Discord lookups to the original and four latest alternatives.
  // Dropping the middle rows at write time would undercount frequent reposts.
  // Select by post key first so SQLite doesn't scan the guild's entire history.
  return statement(`WITH matching AS MATERIALIZED (
    SELECT rowid AS seq, message_id AS m, channel_id AS c, user_id AS u, at AS t
    FROM repost_sightings WHERE guild_id=? AND post_key=? AND message_id<>?
  ), earlier AS (
    SELECT *, ROW_NUMBER() OVER (ORDER BY t,seq) AS position, COUNT(*) OVER () AS total
    FROM matching WHERE t BETWEEN ? AND ?
  )
  SELECT m,c,u,t FROM earlier WHERE position=1 OR position>total-? ORDER BY position`)
    .all(guildId, key, messageId ?? "", at - REPOST_WINDOW_MS, at, MAX_TICKET_CANDIDATES - 1)
    .map(row => ({ ...row }));
}

// Filter before identifying originals: a hidden post must not turn a visible
// first share into a repost. As with tickets, count a multi-link message once.
function getRepostRanking(guildId, channelIds, now = Date.now(), days = DEFAULT_RANKING_DAYS) {
  if (!Number.isInteger(days) || days < 1 || days > REPOST_RETENTION_DAYS) {
    throw new RangeError("Invalid repost ranking period");
  }
  return statement(`WITH visible AS (
    SELECT s.user_id, s.message_id,
      ROW_NUMBER() OVER (PARTITION BY s.post_key ORDER BY s.at, s.rowid) AS position
    FROM repost_sightings s LEFT JOIN memory_preferences p USING(guild_id,user_id)
    WHERE s.guild_id=? AND s.at BETWEEN ? AND ?
      AND s.channel_id IN (SELECT value FROM json_each(?))
      AND (p.since IS NULL OR p.since BETWEEN 1 AND s.at)
  ), totals AS (
    SELECT user_id AS userId, COUNT(DISTINCT message_id) AS n
    FROM visible WHERE position>1 GROUP BY user_id
  )
  SELECT userId, n, RANK() OVER (ORDER BY n DESC) AS rank, f.name
  FROM totals LEFT JOIN familiarity f ON f.guild_id=? AND f.user_id=totals.userId
  ORDER BY n DESC, userId LIMIT 5`)
    .all(guildId, now - days * DAY_MS, now, JSON.stringify(channelIds), guildId);
}

function recordSightings(guildId, keys, { messageId, channelId, userId, at }) {
  if (!isRepostPoliceOn(guildId)) return;
  withTransaction(() => {
    statement("INSERT OR IGNORE INTO repost_settings VALUES (?,1)").run(guildId);
    statement("DELETE FROM repost_sightings WHERE guild_id=? AND at<?").run(guildId, at - REPOST_RETENTION_MS);
    for (const key of keys) {
      statement("INSERT INTO repost_sightings VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING")
        .run(guildId, key, messageId, channelId, userId, at);
    }
  });
}

function pendingThreadsShares(guildId, now = Date.now()) {
  // Keeping older records for rankings should not trigger extra network calls on restart.
  return statement(`SELECT DISTINCT post_key FROM repost_sightings
    WHERE guild_id=? AND at BETWEEN ? AND ? AND post_key LIKE 'short:threads/share/%'`)
    .all(guildId, now - REPOST_WINDOW_MS, now)
    .map(row => row.post_key).filter(k => /^short:threads\/share\/[A-Za-z0-9_-]{1,128}$/.test(k));
}

function mergeThreadsShare(guildId, from, to) {
  if (!from?.startsWith("short:threads/share/") || !to?.startsWith("threads:")) return false;
  return withTransaction(() => {
    const rows = statement("DELETE FROM repost_sightings WHERE guild_id=? AND post_key=? RETURNING *").all(guildId, from);
    if (!rows.length) return false;
    for (const row of rows) {
      statement("INSERT OR REPLACE INTO repost_sightings VALUES (?,?,?,?,?,?)")
        .run(guildId, to, row.message_id, row.channel_id, row.user_id, row.at);
    }
    statement("DELETE FROM repost_sightings WHERE guild_id=? AND post_key=? AND at<?")
      .run(guildId, to, Date.now() - REPOST_RETENTION_MS);
    return true;
  });
}

function forgetMessage(guildId, messageId) {
  return statement("DELETE FROM repost_sightings WHERE guild_id=? AND message_id=?").run(guildId, messageId).changes;
}

function deleteUserSightings(guildId, userId) {
  return statement("DELETE FROM repost_sightings WHERE guild_id=? AND user_id=?").run(guildId, userId).changes;
}

function pruneExpiredSightings(now = Date.now()) {
  return statement("DELETE FROM repost_sightings WHERE at<?").run(now - REPOST_RETENTION_MS).changes;
}

function deleteGuildReposts(guildId) {
  return statement("DELETE FROM repost_settings WHERE guild_id=?").run(guildId).changes > 0;
}

function listGuildIds() {
  return statement("SELECT guild_id FROM repost_settings").all().map(row => row.guild_id);
}

function resetCacheForTests() {}

module.exports = {
  STORE_PATH, REPOST_WINDOW_MS, REPOST_RETENTION_DAYS, DEFAULT_RANKING_DAYS,
  MAX_TICKET_CANDIDATES, isRepostPoliceOn, setRepostPolice,
  findSightings, getRepostRanking, recordSightings, pendingThreadsShares, mergeThreadsShare, forgetMessage,
  deleteUserSightings, pruneExpiredSightings, deleteGuildReposts, listGuildIds, resetCacheForTests,
};
