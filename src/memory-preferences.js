// Zero means disabled. After re-enabling, never ingest a backfill from the
// disabled interval. The cutoff is also used for delayed gateway events.
const fs = require("node:fs");
const path = require("node:path");
const STORE_PATH = path.join(__dirname, "../data/memory-preferences.json");
let cache;
const revisions = new Map();

function load() {
  if (cache) return cache;
  try {
    const data = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    if (!data || Array.isArray(data) || typeof data !== "object" ||
        Object.values(data).some(group => !group || typeof group !== "object" || Array.isArray(group) ||
          Object.values(group).some(v => !Number.isSafeInteger(v) || v < 0))) throw Error("Invalid memory preferences");
    cache = data;
  } catch (err) {
    // Never interpret unreadable choices as consent.
    if (err.code !== "ENOENT") throw err;
    cache = {};
  }
  return cache;
}

function save(data, guildId) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  const tmp = STORE_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
  cache = data;
  invalidate(guildId);
}

function revision(guildId) { return revisions.get(guildId) || 0; }
function invalidate(guildId) { revisions.set(guildId, revision(guildId) + 1); }

function allowed(guildId, userId, at = Date.now()) {
  if (!guildId || !userId) return true;
  const since = load()[guildId]?.[userId];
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
  const data = load();
  save({ ...data, [guildId]: { ...data[guildId], [userId]: enabled ? Date.now() : 0 } }, guildId);
}

function deleteGuild(guildId) {
  const data = { ...load() };
  if (!Object.hasOwn(data, guildId)) return false;
  delete data[guildId];
  save(data, guildId);
  return true;
}

module.exports = { STORE_PATH, allowed, canUseMessage, setEnabled, revision, invalidate,
  listGuildIds: () => Object.keys(load()), deleteGuild };
