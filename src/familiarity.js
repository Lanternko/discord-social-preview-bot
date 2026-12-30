const memoryPrefs = require("./memory-preferences");
// Per-guild message-count tally for each user. Surfaces "who's who in this
// server" to 西寶 so she can be more familiar with frequent talkers and
// generic-shy with strangers — without us hand-curating any list.
//
const { statement } = require("./storage/database");
const path = require("node:path");

const STORE_PATH = path.join(__dirname, "..", "data", "familiarity.json");
const ROSTER_LIMIT = 20;

// Tier thresholds, ordered high → low for first-match lookup.
const TIERS = [
  { min: 500, label: "摯友" },
  { min: 100, label: "老朋友" },
  { min: 20, label: "熟人" },
  { min: 5, label: "認識" },
  { min: 1, label: "剛認識" },
];

// One indexed increment per message, no deferred state to resurrect on erase.
function flush() {}
function stopFlushTimer() {}

function recordMessage(guildId, userId, displayName) {
  if (!guildId || !userId || !memoryPrefs.allowed(guildId, userId)) return;
  statement(`INSERT INTO familiarity VALUES (?,?,?,1)
    ON CONFLICT(guild_id,user_id) DO UPDATE SET count=count+1,name=coalesce(?,name)`)
    .run(guildId, userId, displayName || "未知", displayName || null);
}

function deleteUserFamiliarity(guildId, userId) {
  if (!guildId || !userId) return null;
  const row = statement("DELETE FROM familiarity WHERE guild_id=? AND user_id=? RETURNING name,count").get(guildId, userId);
  return row ? { ...row } : null;
}

function deleteGuildFamiliarity(guildId) {
  return guildId ? statement("DELETE FROM familiarity WHERE guild_id=?").run(guildId).changes : 0;
}

function listGuildIds() {
  return statement("SELECT DISTINCT guild_id FROM familiarity").all().map(row => row.guild_id);
}

function tierLabel(count) {
  for (const t of TIERS) {
    if (count >= t.min) return t.label;
  }
  return null;
}

function getFamiliarityRoster(guildId) {
  if (!guildId) return [];
  return statement(`SELECT f.user_id AS userId, f.name, f.count FROM familiarity f
    LEFT JOIN memory_preferences p USING(guild_id,user_id)
    WHERE f.guild_id=? AND f.count>0 AND (p.since IS NULL OR p.since BETWEEN 1 AND ?)
    ORDER BY f.count DESC,f.rowid LIMIT ?`).all(guildId, Date.now(), ROSTER_LIMIT)
    .map(row => ({ ...row, tier: tierLabel(row.count) }));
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

function resetCacheForTests() {}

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
