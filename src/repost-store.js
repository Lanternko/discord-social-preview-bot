// 海巡預設開啟。false 表示管理員已關閉，物件保存最近七天的貼文紀錄。
// data/repost-police.json: { [guildId]: false | { [postKey]: [{ m, c, u, t }] } }
//   m = 訊息 ID、c = 頻道 ID、u = 貼文者 ID、t = 貼出時間 (ms)

const fs = require("node:fs");
const path = require("node:path");

const STORE_PATH = path.join(__dirname, "..", "data", "repost-police.json");
const REPOST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// Several sightings per post: when the first one is deleted, expires or sits
// in a private channel, the next one can still back a ticket.
const MAX_SIGHTINGS_PER_POST = 5;

let cache = null;

function load() {
  if (cache !== null) return cache;
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    cache = parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
    cache = {};
  }
  return cache;
}

function save() {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  const tmp = STORE_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cache ?? {}), { mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
}

function isRepostPoliceOn(guildId) {
  return Boolean(guildId) && load()[guildId] !== false;
}

function setRepostPolice(guildId, on) {
  if (!guildId) throw new Error("guildId required");
  if (isRepostPoliceOn(guildId) === on) return;
  if (on) load()[guildId] = {};
  else load()[guildId] = false;
  save();
}

// Drop sightings matching `drop` in one guild; returns how many went.
function removeWhere(guildId, drop) {
  const posts = load()[guildId];
  if (!posts) return 0;
  let removed = 0;
  for (const [key, sightings] of Object.entries(posts)) {
    const kept = sightings.filter((s) => !drop(s));
    removed += sightings.length - kept.length;
    if (kept.length === 0) delete posts[key];
    else posts[key] = kept;
  }
  return removed;
}

function isExpired(sighting, now) {
  return now - sighting.t > REPOST_WINDOW_MS;
}

// Earlier sightings of a post inside the window, oldest first.
function findSightings(guildId, key, { messageId, at }) {
  const sightings = load()[guildId]?.[key] ?? [];
  return sightings
    .filter((s) => s.m !== messageId && s.t <= at && !isExpired(s, at))
    .sort((a, b) => a.t - b.t);
}

function recordSightings(guildId, keys, { messageId, channelId, userId, at }) {
  if (!isRepostPoliceOn(guildId)) return;
  const posts = (load()[guildId] ??= {});
  removeWhere(guildId, (s) => isExpired(s, at));
  for (const key of keys) {
    const sightings = (posts[key] ??= []);
    if (sightings.some((s) => s.m === messageId)) continue;
    sightings.push({ m: messageId, c: channelId, u: userId, t: at });
    sightings.sort((a, b) => a.t - b.t);
    // Keep the original poster on file; give up the second-oldest instead.
    if (sightings.length > MAX_SIGHTINGS_PER_POST) sightings.splice(1, 1);
  }
  save();
}

// Re-read after network I/O so deleted records cannot be restored.
function pendingThreadsShares(guildId) {
  return Object.keys(load()[guildId] || {}).filter(k => /^short:threads\/share\/[A-Za-z0-9_-]{1,128}$/.test(k));
}

function mergeThreadsShare(guildId, from, to) {
  const posts = load()[guildId];
  if (!from || !posts?.[from] || !from.startsWith("short:threads/share/") || !to?.startsWith("threads:")) return false;
  const combined = [...(posts[to] || []), ...posts[from]];
  const rows = [...new Map(combined.map(s => [s.m, s])).values()]
    .filter(s => !isExpired(s, Date.now())).sort((a, b) => a.t - b.t);
  if (rows.length > MAX_SIGHTINGS_PER_POST) rows.splice(1, rows.length - MAX_SIGHTINGS_PER_POST);
  if (rows.length) posts[to] = rows;
  else delete posts[to];
  delete posts[from];
  save();
  return true;
}

function forgetMessage(guildId, messageId) {
  const removed = removeWhere(guildId, (s) => s.m === messageId);
  if (removed > 0) save();
  return removed;
}

function deleteUserSightings(guildId, userId) {
  const removed = removeWhere(guildId, (s) => s.u === userId);
  if (removed > 0) save();
  return removed;
}

function pruneExpiredSightings(now = Date.now()) {
  let removed = 0;
  for (const guildId of listGuildIds()) {
    removed += removeWhere(guildId, (s) => isExpired(s, now));
  }
  if (removed > 0) save();
  return removed;
}

function deleteGuildReposts(guildId) {
  if (!Object.hasOwn(load(), guildId)) return false;
  delete load()[guildId];
  save();
  return true;
}

function listGuildIds() {
  return Object.keys(load());
}

function resetCacheForTests() {
  cache = null;
}

module.exports = {
  STORE_PATH,
  REPOST_WINDOW_MS,
  MAX_SIGHTINGS_PER_POST,
  isRepostPoliceOn,
  setRepostPolice,
  findSightings,
  recordSightings,
  pendingThreadsShares,
  mergeThreadsShare,
  forgetMessage,
  deleteUserSightings,
  pruneExpiredSightings,
  deleteGuildReposts,
  listGuildIds,
  resetCacheForTests,
};
