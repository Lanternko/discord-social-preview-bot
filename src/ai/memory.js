const memoryPrefs = require("../memory-preferences");
const { rankPairs, expandQuery } = require("./memory/retrieval");
const { wantsRecall } = require("./chat/intent");
const { searchTerms } = require("./memory-search");
const { inScope, selectConversation } = require("./conversation-recall");
const { statement, withTransaction, afterCommit } = require("../storage/database");
const { appendTurns, readPairs, MAX_TURNS, participants } = require("../storage/history");
const path = require("node:path");
const { AI_MEMORY_TTL_MS, AI_TURN_LOG_RETENTION_DAYS } = require("../config");

// Map<channelId, { turns: Array<{role, content}>, lastActivity: timestamp }>
const aiConversationHistory = new Map();

const DISTILL_LOG_PATH = path.join(__dirname, "..", "..", "data", "ai-turn-log.json");
const DISTILL_LOG_MAX_TURNS_PER_CHANNEL = MAX_TURNS;
const AI_TURN_LOG_RETENTION_MS = AI_TURN_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

function durableTurn(role, content, meta, at) {
  if (typeof content !== "string" || !role) return null;
  const clean = content.replace(CONTROL_CHARS_RE, " ").trim();
  if (!clean) return null;
  return {
    role, content: clean, at, userId: meta.userId || null, displayName: meta.displayName || null,
    ...(meta.scope ? { scope: meta.scope } : {}),
    ...(meta.sourceIds?.length ? { sourceIds: meta.sourceIds } : {}),
  };
}

function recordDistillTurn(channelId, role, content, meta = {}) {
  if (!channelId || participants(meta).some(id => !memoryPrefs.allowed(meta.guildId, id))) return;
  const turn = durableTurn(role, content, meta, Date.now());
  if (turn) appendTurns(meta.guildId ?? null, channelId, [turn]);
}

function eraseTurns(guildId, userId) {
  return withTransaction(() => {
    const removed = userId
      ? statement(`DELETE FROM exchanges WHERE guild_id=? AND id IN
          (SELECT exchange_id FROM exchange_members WHERE user_id=?) RETURNING channel_id,turns`).all(guildId, userId)
      : statement("DELETE FROM exchanges WHERE guild_id=? RETURNING channel_id,turns").all(guildId);
    const events = userId
      ? statement("DELETE FROM channel_events WHERE guild_id=? AND user_id=? RETURNING channel_id").all(guildId, userId)
      : statement("DELETE FROM channel_events WHERE guild_id=? RETURNING channel_id").all(guildId);
    const touched = new Set([...removed, ...events].map(row => row.channel_id));
    afterCommit(() => {
      // The live cache can outlast the stored pair after a retention sweep.
      for (const [id, entry] of aiConversationHistory) {
        if (touched.has(id) || entry.turns.some(t => t.guildId === guildId &&
            (!userId || participants(t).includes(userId)))) aiConversationHistory.delete(id);
      }
    });
    return removed.reduce((n, row) => n + row.turns, events.length);
  });
}

function deleteUserTurns(guildId, userId) {
  return guildId && userId ? eraseTurns(guildId, userId) : 0;
}

function deleteGuildTurns(guildId) {
  return guildId ? eraseTurns(guildId) : 0;
}

function listDistillLogGuildIds() {
  return statement(`SELECT guild_id FROM exchanges WHERE guild_id IS NOT NULL
    UNION SELECT guild_id FROM channel_events WHERE guild_id IS NOT NULL`).all().map(row => row.guild_id);
}

function pruneExpiredDistillTurns(maxAgeMs = AI_TURN_LOG_RETENTION_MS, now = Date.now()) {
  return withTransaction(() => {
    const cutoff = now - maxAgeMs;
    const events = statement("DELETE FROM channel_events WHERE at < ?").run(cutoff).changes;
    return statement("DELETE FROM exchanges WHERE at < ? RETURNING turns").all(cutoff)
      .reduce((count, row) => count + row.turns, events);
  });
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
  return [...new Set(participants(user))];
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
      imageSourceId: answer.imageSourceId,
    });
  }
  return replies;
}

// On ordinary turns use only the live window. Explicit recall can also search
// retained pairs after restart. The log is already capped and erased in place.
function scopedPairs({ guildId, channelId, userId, scope, recall, eventsOnly, liveChat, excludeMessageIds, now = Date.now() }) {
  if (recall && (!guildId || !channelId || scope.kind === "guild")) return [];
  if (!userId || !memoryPrefs.allowed(guildId, userId)) return [];
  cleanupAIConversationHistory();
  const live = aiConversationHistory.get(channelId)?.turns || [];
  const durable = recall;
  const turns = durable ? readPairs(guildId, channelId, { withIds: true }) : live;
  const pairs = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const [user, reply, id] = durable ? turns[i] : [turns[i], turns[i + 1]];
    if (user.role === "assistant" || exchangeSources(user).some(id => !memoryPrefs.allowed(guildId, id, user.at))) continue;
    if (!durable && excludeMessageIds?.has(reply?.messageId)) continue;
    if (user.role === "event" && user.userId && user.scope?.kind === "channel" && durable && scope.kind === "channel" &&
        user.at >= now - AI_TURN_LOG_RETENTION_MS && typeof user.content === "string") {
      pairs.push([user, { content: "" }, id]);
      continue;
    }
    if (eventsOnly || user.role !== "user" || reply?.role !== "assistant") continue;
    if (exchangeSources(reply).some(id => !memoryPrefs.allowed(guildId, id, reply.at ?? user.at))) continue;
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
    pairs.push([{ ...user, recent }, reply, id]);
  }
  return pairs;
}

function getConversationContext(options) {
  return selectConversation({ ...options, pairs: scopedPairs(options) });
}

async function lookupConversation(options, rewrite) {
  const version = memoryPrefs.revision(options.guildId);
  let pairs = scopedPairs(options);
  if (!options.recall || !pairs.length || !options.maxChars) return selectConversation({ ...options, pairs });
  const terms = searchTerms(options.query);
  let ranked = rankPairs(pairs, terms, options.guildId);
  if (rewrite && options.recallOnly && !options.searchOnly && terms.length &&
      wantsRecall(options.query) && (!ranked.length || ranked[0].score < 12)) {
    const variants = await expandQuery(terms, rewrite);
    if (version !== memoryPrefs.revision(options.guildId)) return selectConversation({ ...options, pairs: [] });
    pairs = scopedPairs(options);
    ranked = rankPairs(pairs, terms, options.guildId, variants);
  }
  return selectConversation({ ...options, pairs, ranked });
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
  const durable = turns.map(t => durableTurn(t.role, t.content, t, now)).filter(Boolean);
  if (channelId) appendTurns(turns[0].guildId ?? null, channelId, durable);
  afterCommit(() => {
    const entry = aiConversationHistory.get(channelId) ?? { turns: [] };
    for (const turn of turns) entry.turns.push({ ...turn, at: now });
    entry.lastActivity = now;
    entry.turns = entry.turns.slice(-maxTurns * 2);
    aiConversationHistory.set(channelId, entry);
  });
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
  if (process.env.XIBAO_DB_PATH !== ":memory:") return;
  statement("DELETE FROM exchanges").run();
  statement("DELETE FROM channel_events").run();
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
