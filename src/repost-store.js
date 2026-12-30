// A missing setting is on. Disabling also forgets all sightings in that guild.
const path = require("node:path");
const { statement, withTransaction } = require("./storage/database");
const STORE_PATH = path.join(__dirname, "..", "data", "repost-police.json");
const REPOST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SIGHTINGS_PER_POST = 5;

function isRepostPoliceOn(guildId) {
  return Boolean(guildId) && statement("SELECT enabled FROM repost_settings WHERE guild_id=?").get(guildId)?.enabled !== 0;
}

function setRepostPolice(guildId, on) {
  if (!guildId) throw Error("guildId required");
  if (isRepostPoliceOn(guildId) === on) return;
  withTransaction(() => {
    statement("INSERT INTO repost_settings VALUES (?,?) ON CONFLICT DO UPDATE SET enabled=excluded.enabled")
      .run(guildId, Number(on));
    if (!on) statement("DELETE FROM repost_sightings WHERE guild_id=?").run(guildId);
  });
}

function findSightings(guildId, key, { messageId, at }) {
  return statement(`SELECT message_id AS m,channel_id AS c,user_id AS u,at AS t FROM repost_sightings
    WHERE guild_id=? AND post_key=? AND message_id<>? AND at BETWEEN ? AND ? ORDER BY at,rowid`)
    .all(guildId, key, messageId ?? "", at - REPOST_WINDOW_MS, at).map(row => ({ ...row }));
}

// Preserve the original post and the four most recent alternatives.
function cap(guildId, key) {
  const rows = statement(`SELECT rowid FROM repost_sightings WHERE guild_id=? AND post_key=?
    ORDER BY at,rowid`).all(guildId, key);
  for (let i = 1; i <= rows.length - MAX_SIGHTINGS_PER_POST; i++) {
    statement("DELETE FROM repost_sightings WHERE rowid=?").run(rows[i].rowid);
  }
}

function recordSightings(guildId, keys, { messageId, channelId, userId, at }) {
  if (!isRepostPoliceOn(guildId)) return;
  withTransaction(() => {
    statement("INSERT OR IGNORE INTO repost_settings VALUES (?,1)").run(guildId);
    statement("DELETE FROM repost_sightings WHERE guild_id=? AND at<?").run(guildId, at - REPOST_WINDOW_MS);
    for (const key of keys) {
      statement("INSERT INTO repost_sightings VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING")
        .run(guildId, key, messageId, channelId, userId, at);
      cap(guildId, key);
    }
  });
}

function pendingThreadsShares(guildId) {
  return statement("SELECT DISTINCT post_key FROM repost_sightings WHERE guild_id=? AND post_key LIKE 'short:threads/share/%'")
    .all(guildId).map(row => row.post_key).filter(k => /^short:threads\/share\/[A-Za-z0-9_-]{1,128}$/.test(k));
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
      .run(guildId, to, Date.now() - REPOST_WINDOW_MS);
    cap(guildId, to);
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
  return statement("DELETE FROM repost_sightings WHERE at<?").run(now - REPOST_WINDOW_MS).changes;
}

function deleteGuildReposts(guildId) {
  return statement("DELETE FROM repost_settings WHERE guild_id=?").run(guildId).changes > 0;
}

function listGuildIds() {
  return statement("SELECT guild_id FROM repost_settings").all().map(row => row.guild_id);
}

function resetCacheForTests() {}

module.exports = {
  STORE_PATH, REPOST_WINDOW_MS, MAX_SIGHTINGS_PER_POST, isRepostPoliceOn, setRepostPolice,
  findSightings, recordSightings, pendingThreadsShares, mergeThreadsShare, forgetMessage,
  deleteUserSightings, pruneExpiredSightings, deleteGuildReposts, listGuildIds, resetCacheForTests,
};
