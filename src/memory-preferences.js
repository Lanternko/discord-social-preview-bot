// Zero means disabled. After re-enabling, never ingest a backfill from the
// disabled interval. The cutoff is also used for delayed gateway events.
const { statement, afterCommit } = require("./storage/database");
const path = require("node:path");
const STORE_PATH = path.join(__dirname, "../data/memory-preferences.json");
const revisions = new Map();

function revision(guildId) { return revisions.get(guildId) || 0; }
function invalidate(guildId) {
  afterCommit(() => revisions.set(guildId, revision(guildId) + 1));
}

function allowed(guildId, userId, at = Date.now()) {
  if (!guildId || !userId) return true;
  const since = statement("SELECT since FROM memory_preferences WHERE guild_id=? AND user_id=?").get(guildId, userId)?.since;
  return since === undefined || (since > 0 && at >= since);
}

function canUseMessage(message, guildId = message?.guildId) {
  const at = message?.createdTimestamp ?? message?.createdAt?.getTime?.() ?? Date.now();
  if (!allowed(guildId, message?.author?.id, at)) return false;
  if (!allowed(guildId, message?.mentions?.repliedUser?.id, at)) return false;
  for (const [, id] of (message?.content || "").matchAll(/<@!?(\d+)>/g)) {
    if (!allowed(guildId, id, at)) return false;
  }
  return true;
}

function setEnabled(guildId, userId, enabled) {
  if (!guildId || !userId) throw Error("Missing memory preference owner");
  if (allowed(guildId, userId) === enabled) return;
  statement(`INSERT INTO memory_preferences VALUES (?,?,?) ON CONFLICT(guild_id,user_id)
    DO UPDATE SET since=excluded.since`).run(guildId, userId, enabled ? Date.now() : 0);
  invalidate(guildId);
}

function deleteGuild(guildId) {
  if (!statement("DELETE FROM memory_preferences WHERE guild_id=?").run(guildId).changes) return false;
  invalidate(guildId);
  return true;
}

function listGuildIds() {
  return statement("SELECT DISTINCT guild_id FROM memory_preferences").all().map(row => row.guild_id);
}

module.exports = { STORE_PATH, allowed, canUseMessage, setEnabled, revision, invalidate, listGuildIds, deleteGuild };
