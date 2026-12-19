const memoryPrefs = require("./memory-preferences");
// Per-guild message-count tally for each user. Surfaces "who's who in this
// server" to 西寶 so she can be more familiar with frequent talkers and
// generic-shy with strangers — without us hand-curating any list.
//
// Storage: in-memory map + debounced 60s flush to data/familiarity.json. We
// can't write on every messageCreate (busy guilds = constant disk IO) and we
// can't only flush on shutdown (crashes lose data) — debounced is the
// compromise. Worst case loss = ~60s of counts.

const fs = require("node:fs");
const path = require("node:path");

const STORE_PATH = path.join(__dirname, "..", "data", "familiarity.json");
const FLUSH_INTERVAL_MS = 60 * 1000;
const ROSTER_LIMIT = 20;

// Tier thresholds, ordered high → low for first-match lookup.
const TIERS = [
  { min: 500, label: "摯友" },
  { min: 100, label: "老朋友" },
  { min: 20, label: "熟人" },
  { min: 5, label: "認識" },
  { min: 1, label: "剛認識" },
];

let cache = null;
let dirty = false;
let flushTimer = null;

function load() {
  if (cache !== null) return cache;
  try {
    const raw = fs.readFileSync(STORE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    cache = parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn(`[familiarity] failed to read ${STORE_PATH}: ${err.message}`);
    }
    cache = {};
  }
  return cache;
}

function flush() {
  if (!dirty || cache === null) return;
  try {
    fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
    fs.writeFileSync(STORE_PATH, JSON.stringify(cache, null, 2));
    dirty = false;
  } catch (err) {
    console.warn(`[familiarity] flush failed: ${err.message}`);
  }
}

function startFlushTimer() {
  if (flushTimer) return;
  flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

function stopFlushTimer() {
  if (!flushTimer) return;
  clearInterval(flushTimer);
  flushTimer = null;
}

function recordMessage(guildId, userId, displayName) {
  if (!guildId || !userId || !memoryPrefs.allowed(guildId, userId)) return;
  const data = load();
  if (!data[guildId]) data[guildId] = {};
  const entry = data[guildId][userId] || { name: displayName || "未知", count: 0 };
  entry.count += 1;
  if (displayName) entry.name = displayName;
  data[guildId][userId] = entry;
  dirty = true;
  startFlushTimer();
}

// Erasure writes through immediately — a deletion sitting in the 60s flush
// window would be lost (i.e. undone) by a crash.
function deleteUserFamiliarity(guildId, userId) {
  if (!guildId || !userId) return null;
  const data = load();
  const removed = data[guildId]?.[userId];
  if (!removed) return null;
  delete data[guildId][userId];
  if (Object.keys(data[guildId]).length === 0) delete data[guildId];
  dirty = true;
  flush();
  return removed;
}

function deleteGuildFamiliarity(guildId) {
  if (!guildId) return 0;
  const data = load();
  if (!(guildId in data)) return 0;
  const count = Object.keys(data[guildId]).length;
  delete data[guildId];
  dirty = true;
  flush();
  return count;
}

function listGuildIds() {
  return Object.keys(load());
}

function tierLabel(count) {
  for (const t of TIERS) {
    if (count >= t.min) return t.label;
  }
  return null;
}

function getFamiliarityRoster(guildId) {
  if (!guildId) return [];
  const data = load();
  const entries = data[guildId] || {};
  return Object.entries(entries)
    .filter(([id, e]) => e.count > 0 && memoryPrefs.allowed(guildId, id))
    .sort(([, a], [, b]) => b.count - a.count)
    .slice(0, ROSTER_LIMIT)
    .map(([userId, e]) => ({ userId, name: e.name, count: e.count, tier: tierLabel(e.count) }));
}

const { sanitizeName } = require("./utils");

function buildFamiliarityBlock(roster) {
  if (!roster || roster.length === 0) return "";

  // Group by tier in canonical order; only emit tiers that have members so
  // 西寶 doesn't see empty buckets.
  // Inside a tier, order by userId rather than count: count order reshuffles
  // the line whenever two people trade places, which breaks the DeepSeek
  // prefix cache for everything after it. Tier membership changes far less.
  const byTier = new Map();
  const ordered = [...roster].sort((x, y) => String(x.userId ?? "").localeCompare(String(y.userId ?? "")));
  for (const r of ordered) {
    if (!r.tier) continue;
    if (!byTier.has(r.tier)) byTier.set(r.tier, []);
    // aliases (optional, added by chain.js) = what group members call them.
    const aliases = Array.isArray(r.aliases) && r.aliases.length > 0
      ? `（群友叫：${r.aliases.map(sanitizeName).join("、")}）`
      : "";
    byTier.get(r.tier).push(sanitizeName(r.name) + aliases);
  }

  const lines = ["## 群友熟悉度 (這個伺服器累積發言計數；括號是群友平常叫他的綽號)"];
  for (const t of TIERS) {
    const names = byTier.get(t.label);
    if (!names || names.length === 0) continue;
    lines.push(`${t.label}（${t.min}+ 訊息）：${names.join("、")}`);
  }
  return "\n\n" + lines.join("\n");
}

function resetCacheForTests() {
  cache = null;
  dirty = false;
  stopFlushTimer();
}

module.exports = {
  STORE_PATH,
  TIERS,
  ROSTER_LIMIT,
  recordMessage,
  deleteUserFamiliarity,
  deleteGuildFamiliarity,
  listGuildIds,
  getFamiliarityRoster,
  buildFamiliarityBlock,
  tierLabel,
  flush,
  stopFlushTimer,
  resetCacheForTests,
};
