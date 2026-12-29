const memoryPrefs = require("../memory-preferences");
const { semanticScores } = require("./semantic-search");
const { searchTerms } = require("./memory-search");
const { inScope, selectConversation } = require("./conversation-recall");
const fs = require("node:fs");
const path = require("node:path");
const { AI_MEMORY_TTL_MS, AI_TURN_LOG_RETENTION_DAYS } = require("../config");

// Map<channelId, { turns: Array<{role, content}>, lastActivity: timestamp }>
const aiConversationHistory = new Map();

const DISTILL_LOG_PATH = path.join(__dirname, "..", "..", "data", "ai-turn-log.json");
const DISTILL_LOG_BAK_PATH = DISTILL_LOG_PATH + ".bak";
const DISTILL_LOG_MAX_TURNS_PER_CHANNEL = 500;
const AI_TURN_LOG_RETENTION_MS = AI_TURN_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

let distillLogCache = null;

function loadDistillLog() {
  if (distillLogCache !== null) return distillLogCache;
  try {
    const raw = fs.readFileSync(DISTILL_LOG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    distillLogCache = parsed && typeof parsed === "object" ? parsed : { channels: {} };
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn(`[ai-memory] failed to read ${DISTILL_LOG_PATH}: ${err.message}`);
    }
    distillLogCache = { channels: {} };
  }
  if (!distillLogCache.channels || typeof distillLogCache.channels !== "object") {
    distillLogCache.channels = {};
  }
  return distillLogCache;
}

function saveDistillLog() {
  const data = distillLogCache ?? { channels: {} };
  fs.mkdirSync(path.dirname(DISTILL_LOG_PATH), { recursive: true });
  try {
    fs.copyFileSync(DISTILL_LOG_PATH, DISTILL_LOG_BAK_PATH);
  } catch (_) {
    // no existing file to back up
  }
  const tmp = DISTILL_LOG_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DISTILL_LOG_PATH);
}

function cleanContent(content) {
  if (!content || typeof content !== "string") return "";
  return content.replace(CONTROL_CHARS_RE, " ").trim();
}

function appendDistillTurn(channelId, role, content, meta) {
  if (!channelId || !role || !memoryPrefs.allowed(meta.guildId, meta.userId)) return;
  const clean = cleanContent(content);
  if (!clean) return;

  const data = loadDistillLog();
  const now = Date.now();
  const entry = data.channels[channelId] || {
    guildId: meta.guildId || null,
    turns: [],
    lastActivity: null,
  };
  if (meta.guildId) entry.guildId = meta.guildId;
  entry.turns.push({
    role,
    content: clean,
    at: now,
    userId: meta.userId || null,
    displayName: meta.displayName || null,
    ...(meta.scope ? { scope: meta.scope } : {}),
    ...(meta.sourceIds?.length ? { sourceIds: meta.sourceIds } : {}),
  });
  entry.lastActivity = now;
  if (entry.turns.length > DISTILL_LOG_MAX_TURNS_PER_CHANNEL) {
    entry.turns = entry.turns.slice(-DISTILL_LOG_MAX_TURNS_PER_CHANNEL);
  }
  data.channels[channelId] = entry;
  return true;
}

function recordDistillTurn(channelId, role, content, meta = {}) {
  if (appendDistillTurn(channelId, role, content, meta)) saveDistillLog();
}

// saveDistillLog copies the previous file to .bak first, so after removing
// turns the .bak still has them. Overwrite it with the trimmed state.
function scrubDistillLogBackup() {
  try {
    fs.copyFileSync(DISTILL_LOG_PATH, DISTILL_LOG_BAK_PATH);
  } catch (_) {
    // nothing saved yet — no backup to scrub
  }
}

// Erasure: one member's turns in one guild, plus 西寶's reply to each (the
// pair is recorded back to back, and the reply quotes/answers them). The
// short-term history of touched channels goes too. A shared exchange is
// removed as a unit if the person was in its member list.
function deleteUserTurns(guildId, userId) {
  if (!guildId || !userId) return 0;
  const data = loadDistillLog();
  let removed = 0;
  for (const [channelId, entry] of Object.entries(data.channels)) {
    if (entry.guildId !== guildId || !Array.isArray(entry.turns)) continue;
    const kept = [];
    let dropReply = false;
    for (const turn of entry.turns) {
      const theirs = turn.userId === userId || turn.scope?.members?.includes(userId) || turn.sourceIds?.includes(userId);
      if (theirs || (dropReply && turn.role === "assistant")) {
        removed += 1;
        dropReply = theirs;
        continue;
      }
      dropReply = false;
      kept.push(turn);
    }
    if (kept.length === entry.turns.length) continue;
    aiConversationHistory.delete(channelId);
    if (kept.length === 0) delete data.channels[channelId];
    else entry.turns = kept;
  }
  if (removed > 0) {
    saveDistillLog();
    scrubDistillLogBackup();
  }
  return removed;
}

function deleteGuildTurns(guildId) {
  if (!guildId) return 0;
  const data = loadDistillLog();
  let removed = 0;
  for (const [channelId, entry] of Object.entries(data.channels)) {
    if (entry.guildId !== guildId) continue;
    removed += (entry.turns || []).length;
    delete data.channels[channelId];
    aiConversationHistory.delete(channelId);
  }
  if (removed > 0) {
    saveDistillLog();
    scrubDistillLogBackup();
  }
  return removed;
}

function listDistillLogGuildIds() {
  const ids = new Set();
  for (const entry of Object.values(loadDistillLog().channels)) {
    if (entry.guildId) ids.add(entry.guildId);
  }
  return [...ids];
}

// The per-channel cap only bites in busy channels; a quiet one would keep
// its raw text forever. This is the time bound.
function pruneExpiredDistillTurns(maxAgeMs = AI_TURN_LOG_RETENTION_MS, now = Date.now()) {
  const data = loadDistillLog();
  const cutoff = now - maxAgeMs;
  let removed = 0;
  for (const [channelId, entry] of Object.entries(data.channels)) {
    const turns = Array.isArray(entry.turns) ? entry.turns : [];
    const kept = turns.filter((t) => typeof t.at === "number" && t.at >= cutoff);
    if (kept.length === turns.length) continue;
    removed += turns.length - kept.length;
    if (kept.length === 0) delete data.channels[channelId];
    else entry.turns = kept;
  }
  if (removed > 0) {
    saveDistillLog();
    scrubDistillLogBackup();
  }
  return removed;
}

function cleanupAIConversationHistory() {
  const now = Date.now();
  for (const [channelId, entry] of aiConversationHistory.entries()) {
    if (now - entry.lastActivity > AI_MEMORY_TTL_MS) {
      aiConversationHistory.delete(channelId);
    }
  }
}

function getChannelAIHistory(channelId) {
  cleanupAIConversationHistory();
  const entry = aiConversationHistory.get(channelId);
  return entry ? entry.turns.map(({ role, content }) => ({ role, content })) : [];
}

function exchangeSources(user) {
  return [...new Set([user.userId, ...(user.scope?.members || []), ...(user.sourceIds || [])].filter(Boolean))];
}

// Only a successful Discord send gets a message ID. Never infer authorship
// from a bot name, reply ping, or the shape of a generated answer.
function sentReplies(guildId, channelId) {
  cleanupAIConversationHistory();
  const turns = aiConversationHistory.get(channelId)?.turns || [];
  const replies = new Map();
  for (let i = 1; i < turns.length; i++) {
    const question = turns[i - 1], answer = turns[i];
    if (question.guildId !== guildId || question.role !== "user" || !question.userId ||
        answer.role !== "assistant" || !answer.messageId) continue;
    replies.set(answer.messageId, {
      content: answer.content, sourceIds: exchangeSources(question), at: question.at,
    });
  }
  return replies;
}

// On ordinary turns use only the live window. Explicit recall can also search
// retained pairs after restart. The log is already capped and erased in place.
function scopedPairs({ guildId, channelId, userId, scope, recall, eventsOnly, liveChat, excludeMessageIds, now = Date.now() }) {
  if (!userId || !memoryPrefs.allowed(guildId, userId)) return [];
  cleanupAIConversationHistory();
  const live = aiConversationHistory.get(channelId)?.turns || [];
  const log = recall && guildId && scope.kind !== "guild" ? loadDistillLog().channels[channelId] : null;
  const durable = log?.guildId === guildId && Array.isArray(log?.turns);
  const turns = durable ? log.turns : live;
  const pairs = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const user = turns[i], reply = turns[i + 1];
    if (user.role === "assistant" || exchangeSources(user).some(id => !memoryPrefs.allowed(guildId, id, user.at))) continue;
    if (!durable && excludeMessageIds?.has(reply?.messageId)) continue;
    if (user.role === "event" && user.userId && user.scope?.kind === "channel" && durable && scope.kind === "channel" &&
        user.at >= now - AI_TURN_LOG_RETENTION_MS && typeof user.content === "string") {
      pairs.push([user, { content: "" }]);
      continue;
    }
    if (eventsOnly || user.role !== "user" || reply?.role !== "assistant") continue;
    if (!durable && user.guildId !== guildId) continue;
    if (!(user.at >= now - AI_TURN_LOG_RETENTION_MS)) continue;
    // Scheduled posts stay visible in live channel chat only. They have no
    // human author and must never be revived as somebody's personal memory.
    const scheduled = !recall && !user.userId && user.scope?.kind === "scheduled"
      && (scope.kind === "personal" || scope.kind === "channel");
    // A mention changes the durable search, not the speaker's own ongoing
    // conversation. Other speakers' ordinary replies enter via Discord only.
    const ongoing = liveChat && !recall && user.userId === userId &&
      (reply.messageId || scope.kind === "group");
    if (!scheduled && !ongoing && !inScope(user, scope, userId)) continue;
    if (typeof user.content !== "string" || typeof reply.content !== "string") continue;
    const recent = !durable || live.some(t => t.role === "user" && t.userId === user.userId &&
      t.content === user.content && inScope(t, scope, userId));
    pairs.push([{ ...user, recent }, reply]);
  }
  return pairs;
}

function getConversationContext(options) {
  return selectConversation({ ...options, pairs: scopedPairs(options) });
}

async function lookupConversation(options, encode = semanticScores) {
  const version = memoryPrefs.revision(options.guildId);
  let pairs = scopedPairs(options);
  if (options.canReadMember) {
    const permitted = await Promise.all(pairs.map(async ([user]) =>
      (await Promise.all(exchangeSources(user).map(options.canReadMember))).every(Boolean)));
    pairs = pairs.filter((_, i) => permitted[i]);
    if (version !== memoryPrefs.revision(options.guildId)) return selectConversation({ ...options, pairs: [] });
  }
  const exact = selectConversation({ ...options, pairs });
  if (!options.recall || exact.hits || !pairs.length || !options.maxChars) return exact;
  const terms = searchTerms(options.query).join(" ");
  if (!terms) return exact;
  const pool = pairs.slice(0, 24);
  const scores = await encode(terms, pool.map(([u, r]) => {
    const question = u.content.replace(/^<sender [^\n]*\n/, "").slice(0, 85);
    return r.content ? question + " " + r.content.slice(0, 34) : question;
  }));
  if (version !== memoryPrefs.revision(options.guildId)) return selectConversation({ ...options, pairs: [] });
  const best = scores.indexOf(Math.max(...scores));
  if (best < 0 || scores[best] < 0.52) return exact;
  return selectConversation({ ...options, pairs, semanticHit: pool[best][0] });
}

function recordAITurn(channelId, role, content, maxTurns, meta = {}) {
  if (!memoryPrefs.allowed(meta.guildId, meta.userId)) return;
  recordTurns(channelId, maxTurns, [{ role, content, ...meta }]);
}

function recordExchange(channelId, guildId, maxTurns, question, answer) {
  if (exchangeSources(question).some(id => !memoryPrefs.allowed(guildId, id, question.createdTimestamp))) return;
  recordTurns(channelId, maxTurns, [
    { ...question, role: "user", guildId },
    { ...answer, role: "assistant", guildId },
  ]);
}

function recordTurns(channelId, maxTurns, turns) {
  const now = Date.now();
  let entry = aiConversationHistory.get(channelId);
  if (!entry) {
    entry = { turns: [], lastActivity: now };
    aiConversationHistory.set(channelId, entry);
  }
  for (const turn of turns) entry.turns.push({ ...turn, at: now });
  entry.lastActivity = now;
  const maxEntries = maxTurns * 2;
  if (entry.turns.length > maxEntries) {
    entry.turns = entry.turns.slice(-maxEntries);
  }
  let changed = false;
  for (const turn of turns) {
    if (appendDistillTurn(channelId, turn.role, turn.content, turn)) changed = true;
  }
  if (changed) saveDistillLog();
}

const AI_MEMORY_SWEEP_INTERVAL_MS = Math.max(
  60_000,
  Math.floor(AI_MEMORY_TTL_MS / 4),
);

let sweepTimer = null;

function startMemorySweepTimer() {
  if (sweepTimer) return sweepTimer;
  sweepTimer = setInterval(cleanupAIConversationHistory, AI_MEMORY_SWEEP_INTERVAL_MS);
  if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  return sweepTimer;
}

function stopMemorySweepTimer() {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

function resetDistillLogCacheForTests() {
  distillLogCache = { channels: {} };
}

module.exports = {
  DISTILL_LOG_PATH,
  DISTILL_LOG_MAX_TURNS_PER_CHANNEL,
  aiConversationHistory,
  cleanupAIConversationHistory,
  getChannelAIHistory,
  sentReplies,
  getConversationContext,
  lookupConversation,
  recordAITurn,
  recordExchange,
  recordDistillTurn,
  deleteUserTurns,
  deleteGuildTurns,
  listDistillLogGuildIds,
  pruneExpiredDistillTurns,
  AI_TURN_LOG_RETENTION_MS,
  AI_MEMORY_SWEEP_INTERVAL_MS,
  startMemorySweepTimer,
  stopMemorySweepTimer,
  resetDistillLogCacheForTests,
};
