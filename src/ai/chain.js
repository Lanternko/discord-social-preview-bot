const memoryPrefs = require("../memory-preferences");
const { openReadSource } = require("../memory-access");
const {
  AI_PROVIDER_FORCE,
  AI_LONG_TERM_MEMORY_ENABLED,
  AI_MEMORY_CONTEXT_CHARS,
  AI_MEMORY_RECALL_LIMIT,
  AI_FREE_DAILY_LIMIT,
  AI_OWNER_DAILY_LIMIT,
  AI_PEAK_PREFER_FALLBACK,
  EMOJI_TRUSTED_GUILD_IDS,
  APP_EMOJI_ENABLED,
  OPENAI_API_KEY,
  OPENAI_MODEL,
  STORY_OPENAI_TIMEOUT_MS,
  STORY_OPENAI_REASONING_HEADROOM,
  STORY_OPENAI_REASONING_EFFORT,
  DEEPSEEK_CHAT_TIMEOUT_MS,
  STORY_DEEPSEEK_MODEL,
  STORY_FLASH_MODEL,
  STORY_FLASH_TIMEOUT_MS,
  STORY_DEEPSEEK_TIMEOUT_MS,
  STORY_DEEPSEEK_REASONING_HEADROOM,
  GEMINI_API_KEY,
  GEMINI_MODEL,
  GROQ_API_KEY,
  GROQ_MODELS,
  KIMI_API_KEY,
  KIMI_ENABLED,
  KIMI_MODEL,
  GLM_ENABLED,
  AI_GATEWAY_API_KEY,
  GLM_MODEL,
  GLM_BASE_URL,
  GLM_TIMEOUT_MS,
  GLM_HEDGE_MS,
  GLM_REASONING_EFFORT,
  GLM_PROVIDER_ORDER,
  DEEPSEEK_API_KEY,
  DEEPSEEK_MODEL,
  DEEPSEEK_MODEL_FREE,
  DEEPSEEK_PREMIUM_GUILD_IDS,
  DEEPSEEK_REASONING_HEADROOM,
  DEEPSEEK_CHAT_REASONING_EFFORT,
  DEEPSEEK_VISION_MODEL,
  VISION_ENABLED,
  VISION_TIMEOUT_MS,
  OPENAI_VISION_ENABLED,
  RECAP_KIMI_TIMEOUT_MS,
  RECAP_DEEPSEEK_TIMEOUT_MS,
  RECAP_DEEPSEEK_REASONING_HEADROOM,
  RECAP_GEMINI_TIMEOUT_MS,
} = require("../config");
const { trimDescription, sanitizeName } = require("../utils");
const { screenPersonaReply } = require("./meta-leak");
const { enforceTraditional } = require("../traditional");
const { getGuildLanguage } = require("../language-store");
const { findReplyProvenance, buildProvenanceBlock } = require("../message-provenance");
const { getTierConfig, TIER_REQUIRES_KEY } = require("../tier-config");
const { isDeepSeekPeak } = require("./peak-hours");
const { buildUserTurn } = require("./persona");
const videoContext = require("./video-context");
const { lookupConversation, recordExchange } = require("./memory");
const { conversationScope } = require("./conversation-recall");
const { wantsRecall } = require("./chat/intent");
const { createLiveReader, fitLiveContext } = require("./chat/live-context");
const { t, allVariants } = require("../system-text");
const {
  extractEmbedContext,
  fetchGroupContext,
  buildGroupContextBlock,
  buildReplyContextBlock,
} = require("./group-context");
const {
  detectImitationIntent,
  resolveTargets,
  fetchUserSamples,
  buildTargetContextBlock,
} = require("./target-context");
const {
  getFamiliarityRoster,
  buildFamiliarityBlock,
} = require("../familiarity");
const {
  getUserProfile,
  buildUserProfileBlock,
  appendPendingInteraction,
  listUserProfiles,
  profileTextOf,
  confirmedAliases,
} = require("../user-profile-store");
const { applyAliasStatements } = require("./alias-statements");
const {
  maybeExtractObservations,
  maybeGuildExtract,
} = require("./observation-extractor");
const { recordAliasContext, maybeExtractAliases } = require("./alias-extractor");
const {
  detectGroupCompareIntent,
  selectCompareCandidates,
  buildGroupCompareBlock,
} = require("./group-compare");
const {
  pickDetails,
  buildMemoryDetailsBlock,
  topDetailsText,
} = require("./memory-details");
const {
  getGuildProfile,
  buildGuildProfileBlock,
  appendPendingContext,
} = require("../guild-profile-store");
const {
  buildEmojiMap,
  resolveCustomEmojis,
  buildEmojiPromptBlock,
} = require("./emoji-resolver");
const { buildStickerPromptBlock } = require("./sticker-resolver");
const { extractReactions, buildReactionPromptBlock } = require("./reaction-resolver");
const { collectFromMessage, loadVisionImages, buildImageNote } = require("./vision");
const {
  callGemini,
  callGroq,
  callKimi,
  callOpenAI,
  callDeepSeek,
} = require("./providers");
const {
  isProviderAvailable,
  recordProviderSuccess,
  recordProviderFailure,
} = require("./circuit");
const {
  getGuildApiKey,
  isGuildKeyUsable,
  markGuildKeyRejected,
  clearGuildKeyRejection,
  consumeGuildKeyNotice,
} = require("./guild-key-store");
const {
  checkAndIncrement,
  checkAndIncrementOwnerTotal,
  isOwnerTotalExhausted,
} = require("./rate-limiter");

const PERSONAL_CONTEXT_MEMORY_COUNT = 3;
const GUILD_KEY_REJECTED_NOTICE =
  "-# ⚠️ 這個伺服器設定的 DeepSeek 金鑰被拒絕了（無效或餘額不足），我先用入門方案回覆。管理員可以用 `/ai-key set` 換一把，或儲值後等我自動恢復（約 6 小時內）。";

// Decorates familiarity rows with the aliases group members actually use, so
// 西寶 can map 「峰哥」 to a roster name. Skipped when long-term memory is off.
function withConfirmedAliases(guildId, roster) {
  if (!AI_LONG_TERM_MEMORY_ENABLED) return roster;
  return roster.map((r) => {
    const aliases = r.userId ? confirmedAliases(getUserProfile(guildId, r.userId)) : [];
    return aliases.length > 0 ? { ...r, aliases } : r;
  });
}

function getPersonalMemoryContextEntries(groupContextLines, count = PERSONAL_CONTEXT_MEMORY_COUNT) {
  if (!Array.isArray(groupContextLines) || count <= 0) return [];
  return groupContextLines.slice(-count);
}

// Fallback chain shared by all guilds. Luna first because DeepSeek v4-pro
// chat hits the 25s abort when hidden reasoning runs long (same prompt size,
// more thinking). The Groq and Gemini layers below it were dead 404s from
// roughly 2026-08 until 2026-09-06 — model IDs rot silently, and the only
// symptom is `chain exhausted` in the log.
function buildFallbackChain() {
  const chain = [];
  const only = AI_PROVIDER_FORCE;
  if (OPENAI_API_KEY && (!only || only === "openai" || only === "luna")) {
    chain.push({
      label: `openai:${OPENAI_MODEL}`,
      call: (turns, persona, maxTokens) => callOpenAI(turns, persona, maxTokens),
    });
  }
  if (GROQ_API_KEY && (!only || only === "groq")) {
    for (const model of GROQ_MODELS) {
      chain.push({
        label: `groq:${model}`,
        call: (turns, persona, maxTokens) =>
          callGroq(turns, model, persona, maxTokens),
      });
    }
  }
  if (GEMINI_API_KEY && (!only || only === "gemini")) {
    chain.push({ label: `gemini:${GEMINI_MODEL}`, call: callGemini });
  }
  return chain;
}

const FALLBACK_CHAIN = buildFallbackChain();

// Background memory work (nicknames, a person's preferences / habits, a
// guild's topics) only turns chat into JSON — no reasoning needed, and nobody
// waits on it. A Jev gate (decisions.js) decides whether a batch is worth an
// LLM at all; this chain runs the ones that are: flat-rate Luna first, then
// owner DeepSeek flash with thinking off (the [alias] batches alone were 160
// owner-paid thinking calls a day), then the free tail.
function buildMemoryProviderChain() {
  const only = AI_PROVIDER_FORCE;
  const luna = FALLBACK_CHAIN.filter((e) => e.label.startsWith("openai:"));
  const rest = FALLBACK_CHAIN.filter((e) => !e.label.startsWith("openai:"));
  const chain = [...luna];
  if (DEEPSEEK_API_KEY && (!only || only === "deepseek")) {
    const options = {
      model: DEEPSEEK_MODEL_FREE,
      thinking: { type: "disabled" },
      reasoningHeadroom: 0,
    };
    chain.push({
      label: `deepseek:${DEEPSEEK_MODEL_FREE}:direct`,
      options,
      call: (turns, persona, maxTokens) => callDeepSeek(turns, persona, maxTokens, options),
    });
  }
  return [...chain, ...rest];
}

const MEMORY_PROVIDER_CHAIN = buildMemoryProviderChain();

// Logged on transition only: peak lasts hours, so a per-request line would
// double the [ai] log for a third of every weekday.
let loggedPeakState = null;

// During DeepSeek's peak window the owner's key costs double per token, so the
// chain leads with the flat-rate fallback and keeps DeepSeek at the tail —
// still reachable if everything above it fails, just no longer the default
// spend. A guild's OWN key is never demoted: that guild chose and pays for
// DeepSeek, so the peak surcharge is theirs to make. Whitelisted guilds are
// not demoted either (see buildTextGuildChain).
function ownerDeepSeekIsDemoted(now) {
  const demoted = AI_PEAK_PREFER_FALLBACK && isDeepSeekPeak(now);
  if (demoted !== loggedPeakState) {
    console.log(
      demoted
        ? "[ai] deepseek peak window on — 尖峰改由 fallback 先跑，DeepSeek 移到鏈尾"
        : "[ai] deepseek peak window off — 恢復 DeepSeek 優先",
    );
    loggedPeakState = demoted;
  }
  return demoted;
}

// Scheduled chains (recap / story) lead with DeepSeek, so the peak rule is
// applied per run: Luna moves to the front, everything else keeps its order
// and DeepSeek stays reachable behind it.
function orderScheduledChainForPeak(chain, now = new Date()) {
  if (!ownerDeepSeekIsDemoted(now)) return chain;
  const isLuna = (p) => p.label.startsWith("openai:");
  return [...chain.filter(isLuna), ...chain.filter((p) => !isLuna(p))];
}

// GLM leads only the chains the owner pays for (whitelist + free brief). A
// guild that brought its own DeepSeek key chose DeepSeek, so it keeps it.
// Flat-rate, so it also stays first through DeepSeek's peak window.
function buildGlmPrimary() {
  const only = AI_PROVIDER_FORCE;
  if (!GLM_ENABLED || !AI_GATEWAY_API_KEY || (only && only !== "glm")) return [];
  const options = {
    model: GLM_MODEL,
    baseUrl: GLM_BASE_URL,
    apiKey: AI_GATEWAY_API_KEY,
    timeoutMs: GLM_TIMEOUT_MS,
    reasoningEffort: GLM_REASONING_EFFORT,
    gatewayOrder: GLM_PROVIDER_ORDER,
  };
  return [{
    label: `glm:${GLM_MODEL}`,
    options,
    hedgeAfterMs: GLM_HEDGE_MS,
    call: (turns, persona, maxTokens) => callOpenAI(turns, persona, maxTokens, options),
  }];
}

const GLM_PRIMARY = buildGlmPrimary();

function placeOwnerDeepSeek(entries, tail, demoted) {
  const list = Array.isArray(entries) ? entries : [entries];
  return demoted ? [...tail, ...list] : [...list, ...tail];
}

function buildAIProviderChain() {
  const chain = [...GLM_PRIMARY];
  const only = AI_PROVIDER_FORCE;
  if (DEEPSEEK_API_KEY && (!only || only === "deepseek")) {
    chain.push({ label: `deepseek:${DEEPSEEK_MODEL}`, call: callDeepSeek });
  }
  if (KIMI_ENABLED && KIMI_API_KEY && (!only || only === "kimi")) {
    chain.push({ label: `kimi:${KIMI_MODEL}`, call: callKimi });
  }
  return [...chain, ...FALLBACK_CHAIN];
}

// Full default chain — used for startup log and backwards-compat export.
const AI_PROVIDER_CHAIN = buildAIProviderChain();

// Daily recaps have a task-specific latency budget because generation starts
// one minute before publication. Keep Groq/Llama completely out of this chain:
// a recap should wait for the higher-quality providers instead of silently
// changing voice. DeepSeek remains first; a same-model no-think entry is
// second so a thinking-empty day still publishes from DeepSeek. Luna is
// third, ahead of Kimi/Gemini.
function buildRecapProviderChain() {
  const chain = [];
  const only = AI_PROVIDER_FORCE;
  if (DEEPSEEK_API_KEY && (!only || only === "deepseek")) {
    const thinkingOptions = {
      timeoutMs: RECAP_DEEPSEEK_TIMEOUT_MS,
      reasoningHeadroom: RECAP_DEEPSEEK_REASONING_HEADROOM,
      thinking: { type: "enabled" },
      reasoningEffort: "medium",
    };
    chain.push({
      label: `deepseek:${DEEPSEEK_MODEL}`,
      options: thinkingOptions,
      call: (turns, persona, maxTokens) =>
        callDeepSeek(turns, persona, maxTokens, thinkingOptions),
    });
    const directOptions = {
      timeoutMs: RECAP_DEEPSEEK_TIMEOUT_MS,
      reasoningHeadroom: 0,
      thinking: { type: "disabled" },
    };
    chain.push({
      label: `deepseek:${DEEPSEEK_MODEL}:direct`,
      options: directOptions,
      call: (turns, persona, maxTokens) =>
        callDeepSeek(turns, persona, maxTokens, directOptions),
    });
  }
  // DeepSeek out of balance (402) plus a Gemini 503/timeout left both
  // 2026-11-03 recaps unposted while Luna still had credits but wasn't in
  // this chain. Same low-effort settings as the story layer: a recap prompt
  // is the same size class, and default effort reasons through the cap.
  if (OPENAI_API_KEY && (!only || only === "openai" || only === "luna")) {
    const options = {
      timeoutMs: STORY_OPENAI_TIMEOUT_MS,
      reasoningHeadroom: STORY_OPENAI_REASONING_HEADROOM,
      reasoningEffort: STORY_OPENAI_REASONING_EFFORT,
    };
    chain.push({
      label: `openai:${OPENAI_MODEL}`,
      options,
      call: (turns, persona, maxTokens) =>
        callOpenAI(turns, persona, maxTokens, options),
    });
  }
  if (KIMI_ENABLED && KIMI_API_KEY && (!only || only === "kimi")) {
    const options = { timeoutMs: RECAP_KIMI_TIMEOUT_MS };
    chain.push({
      label: `kimi:${KIMI_MODEL}`,
      options,
      call: (turns, persona, maxTokens) =>
        callKimi(turns, persona, maxTokens, options),
    });
  }
  if (GEMINI_API_KEY && (!only || only === "gemini")) {
    const options = { timeoutMs: RECAP_GEMINI_TIMEOUT_MS };
    chain.push({
      label: `gemini:${GEMINI_MODEL}`,
      options,
      call: (turns, persona, maxTokens) =>
        callGemini(turns, persona, maxTokens, options),
    });
  }
  return chain;
}

const RECAP_PROVIDER_CHAIN = buildRecapProviderChain();

// Bedtime stories: flash thinking first, then v4-pro thinking, then flash
// no-think, then Luna. v4-pro led after the 2026-09-25 blind tests, but its
// cost is almost all reasoning (3-9k tokens for a ~200-token story); on the
// same ingredients flash thinking wrote stories as good at ~1/4 the price
// (2026-09-26 cost test). Luna scored last in both blind tests.
function buildStoryProviderChain() {
  const chain = [];
  const only = AI_PROVIDER_FORCE;
  if (DEEPSEEK_API_KEY && (!only || only === "deepseek")) {
    const flashThinkOptions = {
      model: STORY_FLASH_MODEL,
      timeoutMs: STORY_FLASH_TIMEOUT_MS,
      reasoningHeadroom: STORY_DEEPSEEK_REASONING_HEADROOM,
      thinking: { type: "enabled" },
      rejectTruncated: true,
    };
    chain.push({
      label: `deepseek:${STORY_FLASH_MODEL}:story`,
      options: flashThinkOptions,
      call: (turns, persona, maxTokens) =>
        callDeepSeek(turns, persona, maxTokens, flashThinkOptions),
    });
    const thinkOptions = {
      model: STORY_DEEPSEEK_MODEL,
      timeoutMs: STORY_DEEPSEEK_TIMEOUT_MS,
      reasoningHeadroom: STORY_DEEPSEEK_REASONING_HEADROOM,
      // A story cut mid-sentence is worse than the next layer's story.
      rejectTruncated: true,
    };
    chain.push({
      label: `deepseek:${STORY_DEEPSEEK_MODEL}:story`,
      options: thinkOptions,
      call: (turns, persona, maxTokens) =>
        callDeepSeek(turns, persona, maxTokens, thinkOptions),
    });
    const directOptions = {
      timeoutMs: RECAP_DEEPSEEK_TIMEOUT_MS,
      reasoningHeadroom: 0,
      thinking: { type: "disabled" },
      rejectTruncated: true,
    };
    chain.push({
      label: `deepseek:${DEEPSEEK_MODEL}:direct`,
      options: directOptions,
      call: (turns, persona, maxTokens) =>
        callDeepSeek(turns, persona, maxTokens, directOptions),
    });
  }
  if (OPENAI_API_KEY && (!only || only === "openai" || only === "luna")) {
    const options = {
      timeoutMs: STORY_OPENAI_TIMEOUT_MS,
      reasoningHeadroom: STORY_OPENAI_REASONING_HEADROOM,
      reasoningEffort: STORY_OPENAI_REASONING_EFFORT,
    };
    chain.push({
      label: `openai:${OPENAI_MODEL}`,
      options,
      call: (turns, persona, maxTokens) =>
        callOpenAI(turns, persona, maxTokens, options),
    });
  }
  // Last layer: with DeepSeek (402) and Luna (no credits) both out of balance
  // the whole chain exhausted and 搖E露營's 22:00 story never posted
  // (2026-11-02). Gemini's free tier doesn't depend on either balance.
  if (GEMINI_API_KEY && (!only || only === "gemini")) {
    const options = { timeoutMs: RECAP_GEMINI_TIMEOUT_MS };
    chain.push({
      label: `gemini:${GEMINI_MODEL}`,
      options,
      call: (turns, persona, maxTokens) =>
        callGemini(turns, persona, maxTokens, options),
    });
  }
  return chain;
}

const STORY_PROVIDER_CHAIN = buildStoryProviderChain();

// A guild key's verdict is recorded on the key itself, not just the circuit:
// the circuit only skips it for 10 minutes, after which every reply would pay
// a doomed round-trip and then land on the owner-paid fallback anyway.
function trackGuildKey(guildId, call) {
  return async (...args) => {
    const result = await call(...args);
    if (result?.ok) {
      if (clearGuildKeyRejection(guildId)) {
        console.log(`[ai-key] guild=${guildId} key accepted again → 恢復原方案`);
      }
    } else if (result?.kind === "auth") {
      const isNew = markGuildKeyRejected(guildId, result.status);
      if (isNew) {
        console.warn(`[ai-key] guild=${guildId} key rejected status=${result.status ?? "?"} → 降回入門`);
      }
    }
    return result;
  };
}

// Owner-paid replies are metered per REPLY, whichever layer answers it. The
// counter used to charge only the DeepSeek entry, so a guild past its quota
// simply kept talking on Luna — also the owner's bill, with no limit at all.
// Returns null when the reply may go ahead, else which limit stopped it.
function meterOwnerPaidReply(guildId, isWhitelisted) {
  if (isOwnerTotalExhausted(AI_OWNER_DAILY_LIMIT)) return "owner";
  if (!isWhitelisted && !checkAndIncrement(guildId, AI_FREE_DAILY_LIMIT).allowed) {
    return "guild";
  }
  checkAndIncrementOwnerTotal(AI_OWNER_DAILY_LIMIT);
  return null;
}

// Zero-cost, in-character replies for a metered-out request. The ops line says
// which limit it was and how it lifts, so nobody reads silence as a crash.
// Rendered in the guild's /language at send time (system-text.js).
function quotaReply(reason) {
  return t(`quota.${reason}`, { limit: AI_FREE_DAILY_LIMIT });
}
const QUOTA_REPLY_SET = new Set([
  ...allVariants("quota.guild", { limit: AI_FREE_DAILY_LIMIT }),
  ...allVariants("quota.owner"),
]);

// Lets the caller skip reply post-processing (a skill's heading rewrite) on a
// canned quota line.
function isQuotaReply(text) {
  return QUOTA_REPLY_SET.has(text);
}

function meteredOut(guildId, reason) {
  console.log(
    reason === "owner"
      ? `[ai] owner daily limit hit (${AI_OWNER_DAILY_LIMIT}) guild=${guildId}, canned reply`
      : `[ai] guild=${guildId} hit daily limit (${AI_FREE_DAILY_LIMIT}), canned reply`,
  );
  return { chain: [], rateLimited: true, limitReason: reason };
}

function guildKeyEntry(guildId, model, deepSeekOptions) {
  const guildKey = getGuildApiKey(guildId);
  return {
    label: `deepseek:${model}:guild`,
    circuitKey: `deepseek:${model}:guild:${guildId}`,
    call: trackGuildKey(guildId, (turns, persona, maxTokens) =>
      callDeepSeek(turns, persona, maxTokens, {
        apiKey: guildKey,
        model,
        reasoningHeadroom: DEEPSEEK_REASONING_HEADROOM,
        ...deepSeekOptions,
      })),
  };
}

// Per-guild chain: DeepSeek first, then Kimi when enabled, then
// shared fallback. Guilds with their own API key use that key for DeepSeek;
// whitelisted guilds use the owner's key; free guilds (brief only) use the
// owner's key with a daily rate limit.
// `metered: false` is for background work (the profile sweep): the daily
// limits count replies people asked for, not housekeeping.
function buildTextGuildChain(
  guildId,
  tierConfig,
  providerOptions = {},
  now = new Date(),
  { metered = true } = {},
) {
  const only = AI_PROVIDER_FORCE;
  const deepSeekOptions = { timeoutMs: DEEPSEEK_CHAT_TIMEOUT_MS, ...providerOptions.deepSeek };

  // Kimi is the second-choice provider. KIMI_ENABLED=false removes it entirely
  // while the account has insufficient balance, without deleting its key.
  const kimiSecondary = (KIMI_ENABLED && KIMI_API_KEY && (!only || only === "kimi"))
    ? [{ label: `kimi:${KIMI_MODEL}`, call: callKimi }]
    : [];

  if (only === "kimi") {
    return { chain: kimiSecondary, rateLimited: false };
  }
  if (only === "glm") {
    return { chain: GLM_PRIMARY, rateLimited: false };
  }
  if (only && only !== "deepseek") {
    return { chain: FALLBACK_CHAIN, rateLimited: false };
  }

  const demoted = ownerDeepSeekIsDemoted(now);
  const tierKey = tierConfig?.tier || "brief";
  const needsPro = TIER_REQUIRES_KEY[tierKey];
  // A rejected key counts as no key: the guild falls back to the free tier's
  // owner-key flash + daily limit (getTierConfig already demoted its budgets).
  const hasOwnKey = isGuildKeyUsable(guildId, now.getTime());
  const isWhitelisted = DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId);

  if (needsPro) {
    // standard/detailed → pro model, requires key or whitelist
    if (hasOwnKey) {
      const entry = guildKeyEntry(guildId, DEEPSEEK_MODEL, deepSeekOptions);
      return { chain: [entry, ...kimiSecondary, ...FALLBACK_CHAIN], rateLimited: false };
    }
    if (isWhitelisted && DEEPSEEK_API_KEY) {
      const limited = metered && meterOwnerPaidReply(guildId, true);
      if (limited) return meteredOut(guildId, limited);
      const entry = {
        label: `deepseek:${DEEPSEEK_MODEL}`,
        call: (turns, persona, maxTokens) =>
          callDeepSeek(turns, persona, maxTokens, deepSeekOptions),
      };
      // Whitelisted guilds are the ones the owner chose to pay for: they keep
      // DeepSeek first through peak. Demoting them handed 19 of 33 replies in
      // one guild to Luna (2026-09-27), which is why it felt dumber by day.
      return {
        chain: [...GLM_PRIMARY, entry, ...kimiSecondary, ...FALLBACK_CHAIN],
        rateLimited: false,
      };
    }
    // No key and not whitelisted — shouldn't happen (command blocks it),
    // but fall through to flash as safety net
  }

  // brief → flash model. A guild that brought its own key pays for its own
  // brief calls too — before this, brief + own key ran on the OWNER's key with
  // the daily limit waived, so the key the guild set was never used at all.
  if (hasOwnKey) {
    const entry = guildKeyEntry(guildId, DEEPSEEK_MODEL_FREE, deepSeekOptions);
    return { chain: [entry, ...kimiSecondary, ...FALLBACK_CHAIN], rateLimited: false };
  }
  // Everything below is paid by the owner — DeepSeek and the fallback alike —
  // so the reply is metered before any layer is chosen, peak window or not.
  const limited = metered && meterOwnerPaidReply(guildId, isWhitelisted);
  if (limited) return meteredOut(guildId, limited);

  if (!DEEPSEEK_API_KEY) {
    return { chain: [...GLM_PRIMARY, ...kimiSecondary, ...FALLBACK_CHAIN], rateLimited: false };
  }

  const entry = {
    label: `deepseek:${DEEPSEEK_MODEL_FREE}`,
    call: (turns, persona, maxTokens) =>
      callDeepSeek(turns, persona, maxTokens, {
        model: DEEPSEEK_MODEL_FREE,
        // flash thinks too — the tier system shipped assuming only v4-pro
        // did, so this entry alone ran with no headroom. It burned the whole
        // display budget on reasoning and returned empty on 42% of calls
        // (413/414 were finish_reason=length with completion == reasoning).
        // Headroom 0 is only correct alongside thinking:{type:"disabled"},
        // which is how the recap/story chains use it.
        reasoningHeadroom: DEEPSEEK_REASONING_HEADROOM,
        // Low effort: 663 reasoning tokens for ~50 visible ones on an average
        // brief reply, and 49/321 calls a day still hit finish_reason=length
        // with nothing visible (2026-11-08 bot.log).
        ...(DEEPSEEK_CHAT_REASONING_EFFORT
          ? { reasoningEffort: DEEPSEEK_CHAT_REASONING_EFFORT }
          : {}),
        ...deepSeekOptions,
      }),
  };
  // Same model, thinking off: a reply whose reasoning ran out of budget is
  // retried here instead of falling through to another voice.
  const direct = {
    label: `deepseek:${DEEPSEEK_MODEL_FREE}:direct`,
    call: (turns, persona, maxTokens) =>
      callDeepSeek(turns, persona, maxTokens, {
        model: DEEPSEEK_MODEL_FREE,
        ...deepSeekOptions,
        thinking: { type: "disabled" },
        reasoningHeadroom: 0,
      }),
  };
  return {
    chain: [
      ...GLM_PRIMARY,
      ...placeOwnerDeepSeek(
        [entry, direct],
        [...kimiSecondary, ...FALLBACK_CHAIN],
        demoted && !isWhitelisted,
      ),
    ],
    rateLimited: false,
  };
}

// Vision rides in FRONT of the text chain, not instead of it. DeepSeek's
// multimodal entry looks first, Luna's second (buildLunaVisionEntry); everything
// below stays blind and answers from the「附了 N 張圖片」note, so a dead/renamed vision model
// costs 西寶 her eyes for that reply, never her voice.
//
// It stays at the head even inside DeepSeek's peak window (where owner-key text
// calls get demoted for cost): an image is ~384 tokens at flash rates, and no
// amount of demotion makes a blind provider able to answer「這張是什麼」.
function buildVisionEntry(guildId, images) {
  if (!VISION_ENABLED || !Array.isArray(images) || images.length === 0) return null;
  const only = AI_PROVIDER_FORCE;
  if (only && only !== "deepseek") return null;
  if (!DEEPSEEK_VISION_MODEL) return null;

  const guildKey = isGuildKeyUsable(guildId) ? getGuildApiKey(guildId) : null;
  const apiKey = guildKey || DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  const label = `deepseek:${DEEPSEEK_VISION_MODEL}:vision`;
  // Longer timeout than a text call: DeepSeek fetches each Discord CDN URL
  // itself before the model sees anything.
  const options = {
    apiKey,
    model: DEEPSEEK_VISION_MODEL,
    images,
    label,
    timeoutMs: VISION_TIMEOUT_MS,
    // Thinking OFF, headroom 0 — the pairing this codebase already trusts
    // (recap :direct, story). Measured on the live endpoint 2026-09-10: with
    // thinking on, one sticker-sized image burned 300+ tokens of
    // reasoning_content and returned EMPTY content; with it off the same call
    // answered correctly in 1.8 s. A picture needs looking at, not deliberating.
    thinking: { type: "disabled" },
    reasoningHeadroom: 0,
  };
  return {
    label,
    // A guild key's failure must not blind the owner key (or other guilds).
    circuitKey: guildKey ? `${label}:guild:${guildId}` : label,
    options,
    call: guildKey
      ? trackGuildKey(guildId, (turns, persona, maxTokens) =>
        callDeepSeek(turns, persona, maxTokens, options))
      : (turns, persona, maxTokens) =>
        callDeepSeek(turns, persona, maxTokens, options),
  };
}

// Second vision entry, right behind DeepSeek's. Before this, a DeepSeek vision
// miss dropped the picture on the floor: 33 image replies in bot.log were
// answered by Luna blind (dead guild key 401s, 25 s vision timeouts). Always
// the owner's key — Luna is already the owner-paid fallback for every guild.
function buildLunaVisionEntry(images) {
  if (!VISION_ENABLED || !OPENAI_VISION_ENABLED) return null;
  if (!Array.isArray(images) || images.length === 0) return null;
  const only = AI_PROVIDER_FORCE;
  if (only && only !== "openai" && only !== "luna") return null;
  if (!OPENAI_API_KEY) return null;

  const label = `openai:${OPENAI_MODEL}:vision`;
  const options = { images, label, timeoutMs: VISION_TIMEOUT_MS };
  return {
    label,
    options,
    call: (turns, persona, maxTokens) => callOpenAI(turns, persona, maxTokens, options),
  };
}

function buildGuildChain(
  guildId,
  tierConfig,
  providerOptions = {},
  now = new Date(),
  images = [],
  meterOptions = {},
) {
  const result = buildTextGuildChain(guildId, tierConfig, providerOptions, now, meterOptions);
  // A metered-out reply makes no call at all, pictures included.
  if (result.rateLimited) return result;

  return withVision(result, guildId, images);
}

function withVision(result, guildId, images) {
  const vision = [buildVisionEntry(guildId, images), buildLunaVisionEntry(images)]
    .filter(Boolean);
  if (vision.length === 0) return result;
  return { ...result, chain: [...vision, ...result.chain], vision: true };
}

// The circuit is keyed per credential, not per label: every guild that brings
// its own key shares the label `deepseek:<model>:guild`, so keying on the label
// let one guild's dead key (401 / 402) cool down every other guild's working
// one for 10 minutes — silently shipping their traffic to the owner-paid
// fallback. Entries built on a guild key set `circuitKey` to split them apart.
function circuitKeyOf(provider) {
  return provider.circuitKey || provider.label;
}

// `screen` (persona-voiced callers only — never the JSON extractors) vets an
// ok reply; a rejected one counts as an `empty` failure so the next layer runs.
function applyScreen(screen, key, result) {
  if (!screen || !result?.ok) return result;
  const { verdict, text } = screen(result.text);
  if (verdict === "clean") return result;
  console.warn(
    `[ai] meta-leak ${verdict} label=${key} head=${JSON.stringify(result.text.slice(0, 80))}`,
  );
  return text ? { ...result, text } : { ok: false, kind: "empty", detail: "meta-leak" };
}

// `failures`, when given, collects one { label, kind } per provider that did
// not answer (kind "cooling_down" for skipped ones) so a caller can say WHY the
// chain came up empty instead of guessing.
//
// An entry with `hedgeAfterMs` that hasn't answered by then gets the next
// entry started alongside it; whichever answers ok first wins. GLM's slow
// tail is gateway variance, not load (2026-12-07: p90 9 s on group-context
// prompts, 14% of those hit the 12 s timeout), so waiting it out wastes the
// user's time while DeepSeek would answer in 2-3 s.
async function runProviderChain(chain, turns, persona, maxTokens, { screen, failures } = {}) {
  const ctx = { turns, persona, maxTokens, screen, failures };
  for (let i = 0; i < chain.length; i++) {
    const provider = chain[i];
    const key = circuitKeyOf(provider);
    if (!isProviderAvailable(key)) {
      console.log(`[ai] skip cooling-down provider=${key}`);
      failures?.push({ label: key, kind: "cooling_down" });
      continue;
    }

    const backup = hedgeBackupFor(provider, chain[i + 1]);
    if (!backup) {
      const won = await attemptProvider(provider, ctx);
      if (won) return won;
      continue;
    }

    const { won, backupStarted } = await runHedged(provider, backup, ctx);
    if (won) return won;
    if (backupStarted) i += 1; // the backup already had its turn
  }
  return null;
}

// The entry to race against `provider`, or null when it shouldn't hedge.
function hedgeBackupFor(provider, next) {
  if (!(provider.hedgeAfterMs > 0) || !next) return null;
  return isProviderAvailable(circuitKeyOf(next)) ? next : null;
}

// One provider call plus its circuit-breaker bookkeeping. Never throws: under
// a hedge the loser settles after we've moved on, and a rejection there would
// be unhandled.
async function attemptProvider(provider, { turns, persona, maxTokens, screen, failures }) {
  const key = circuitKeyOf(provider);
  let raw;
  try {
    raw = await provider.call(turns, persona, maxTokens);
  } catch (err) {
    raw = { ok: false, kind: "unknown", detail: err?.message };
  }
  const result = applyScreen(screen, key, raw);

  if (result && result.ok) {
    recordProviderSuccess(key);
    return { provider, text: result.text };
  }

  const failure = result ?? { kind: "unknown" };
  const cooldownMs = recordProviderFailure(key, failure);
  failures?.push({ label: key, kind: failure.kind });
  console.warn(
    `[ai] provider failed label=${key} kind=${failure.kind} cooldownMs=${cooldownMs}`,
  );
  return null;
}

const HEDGE_PENDING = Symbol("hedge-pending");

// Gives `primary` hedgeAfterMs to answer; past that, races `backup` against
// it. The loser keeps running and still settles its circuit state.
async function runHedged(primary, backup, ctx) {
  const primaryRun = attemptProvider(primary, ctx);
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(HEDGE_PENDING), primary.hedgeAfterMs);
  });
  const early = await Promise.race([primaryRun, deadline]);
  clearTimeout(timer);
  if (early !== HEDGE_PENDING) {
    return { won: early, backupStarted: false };
  }

  const primaryKey = circuitKeyOf(primary);
  const backupKey = circuitKeyOf(backup);
  console.log(
    `[ai] hedge start primary=${primaryKey} backup=${backupKey} afterMs=${primary.hedgeAfterMs}`,
  );
  const won = await firstOk([primaryRun, attemptProvider(backup, ctx)]);
  console.log(
    `[ai] hedge result winner=${won ? circuitKeyOf(won.provider) : "none"}`,
  );
  return { won, backupStarted: true };
}

// Resolves with the first non-null result, or null once all came back null.
function firstOk(runs) {
  return new Promise((resolve) => {
    let pending = runs.length;
    for (const run of runs) {
      run.then((result) => {
        if (result) resolve(result);
        else if (--pending === 0) resolve(null);
      });
    }
  });
}

// Discord reply reference: when the @ is itself a reply to a specific message,
// that message is the explicit referent of "你剛剛說的" / "這張圖". Resolving it is
// crucial for replies to her OWN scheduled posts (daily recap / bedtime story),
// which never enter conv memory and are filtered out of group context.
async function fetchReferencedMessage(message) {
  if (!message?.reference?.messageId) return null;
  if (typeof message.fetchReference !== "function") return null;
  try {
    const ref = await message.fetchReference();
    if (ref?.channelId && ref.channelId !== message.channelId) return null;
    return memoryPrefs.canUseMessage(ref, message.guildId) ? ref : null;
  } catch (err) {
    // Referenced message deleted / unfetchable — skip silently.
    console.log(`[ai] reply reference unresolved: ${err.message}`);
    return null;
  }
}

async function generateAIReply(message, userText, options = {}) {
  const {
    personaOverride = null,
    personaSuffix: suffix = "",
    maxReplyChars = null,
    // Floors, not overrides: a skill declares the budget its output format
    // needs (a story cannot fit 入門's 180 tokens), but a tier already granting
    // more keeps its own, larger limit.
    minTokens: tokenFloor = 0,
    minReplyChars: replyFloor = 0,
    // Extra material a skill gathered for THIS call (story ingredients). It is
    // user-authored Discord text, so it goes in as a user turn beside the group
    // context — never into the system prompt.
    extraUserContext = "",
    recordMemory: shouldRecord = true,
    // The caller owns delivery. Generating a string is not a send receipt.
    onReplyReady = null,
    intentText = userText,
    includeHistory: useHistory = true,
    includeContext: useContext = true,
    includeEmojiPrompt = true,
    resolveEmojis = true,
    // Name→entry map of the stickers 西寶 may post, built by the CALLER
    // (src/stickers.js) because it needs a guild fetch + a disk read. Only the
    // paths that can actually attach a sticker pass one; everything else omits
    // it and she never sees the table, so she never emits [貼圖:…] into a recap.
    stickerCatalog = null,
    // Array the CALLER owns: when given, 西寶 is told she may write [反應:…]
    // and the reactions she asked for are pushed into it (stripped from the
    // returned text). Only the mention path passes one — a recap has no
    // message to react to.
    reactionSink = null,
    // The caller read the text as a question; if the replied-to message holds a
    // video, 西寶 watches it first.
    videoQuestion = false,
    providerOptions = {},
  } = options;
  let personaSuffix = suffix;
  let minTokens = tokenFloor;
  let minReplyChars = replyFloor;
  const version = memoryPrefs.revision(message.guildId);
  const enabled = memoryPrefs.canUseMessage(message);
  const requester = {
    guild: message.guild, guildId: message.guildId, user: message.author, channelId: message.channelId,
  };
  const access = enabled && useContext && await openReadSource(requester, message.channelId);
  const recordMemory = shouldRecord && Boolean(access) && typeof onReplyReady === "function";
  const includeHistory = enabled && useHistory;
  const includeContext = Boolean(access);
  const current = () => version === memoryPrefs.revision(message.guildId);
  const tierConfig = getTierConfig(message.guildId);

  // 「別叫我X」 said to 西寶 is recorded before anything is assembled, so the
  // reply to that very message already stops using X.
  if (AI_LONG_TERM_MEMORY_ENABLED && recordMemory) {
    applyAliasStatements(message.guildId, message.author?.id, message.member?.displayName || message.author?.username, intentText, {
      messageId: message.id,
      at: message.createdTimestamp,
    });
  }

  // Resolved once, used twice: the referenced message supplies both the reply
  // context block (further down) and — when the @ itself carries no attachment
  // —— the image 西寶 is being asked about.
  const read = createLiveReader({
    guildId: message.guildId, channelId: message.channelId, botId: message.client?.user?.id,
    canReadMember: access?.canReadMember,
  });
  const ref = includeContext ? await fetchReferencedMessage(message) : null;
  const refInfo = ref && await read(ref, { direct: true });
  const referenced = refInfo ? ref : null;
  // A picture attached to the question itself is what she is being asked about.
  const videoSource = videoQuestion && referenced && collectFromMessage(message).length === 0
    ? await videoContext.findVideoSource(referenced, {
        channelId: message.channelId,
        guildId: message.guildId,
      })
    : null;
  let images = videoSource ? [] : await loadVisionImages(message, referenced);

  let metered = buildGuildChain(
    message.guildId,
    tierConfig,
    providerOptions,
    new Date(),
    images,
  );
  if (metered.rateLimited) return quotaReply(metered.limitReason);
  // Downloading and transcribing only starts once the quota let this reply
  // through; the frames then get the same vision entries a photo would.
  const video = videoSource ? await videoContext.loadVideoContext(videoSource) : null;
  if (videoSource) {
    images = video ? video.images : await loadVisionImages(message, referenced);
    metered = withVision(metered, message.guildId, images);
  }
  if (video) {
    personaSuffix = [personaSuffix, videoContext.VIDEO_ANSWER_RULES].filter(Boolean).join("\n\n");
    minTokens = Math.max(minTokens, 900);
    minReplyChars = Math.max(minReplyChars, 1500);
  }
  const guildChain = metered.chain;
  if (guildChain.length === 0) return null;
  const userTurn = buildUserTurn(message, userText, buildImageNote(images.length));
  const scope = conversationScope(message, intentText);
  const recalling = includeHistory && includeContext && AI_LONG_TERM_MEMORY_ENABLED && wantsRecall(intentText);
  const personal = scope.kind === "personal";
  let remaining = AI_MEMORY_CONTEXT_CHARS;
  const take = (block) => {
    if (!block || block.length > remaining) return "";
    remaining -= block.length;
    return block;
  };

  // Allocate by priority, independently of where each block goes in the
  // prompt. Bound the quote so it leaves room for the scene around it.
  let replyBlock = "";
  if (referenced) {
    const content = refInfo.kind === "chat" ? refInfo.content
      : refInfo.kind === "preview" ? extractEmbedContext(referenced) : referenced.content;
    const render = text => buildReplyContextBlock({
      content: text,
      authorName: sanitizeName(referenced.member?.displayName || referenced.author?.globalName || referenced.author?.username),
      isSelf: referenced.author?.id === message.client?.user?.id,
    });
    const limit = Math.min(500, Math.floor(remaining / 2) - render("x").length + 1);
    if (limit > 0 && content) replyBlock = take(render(trimDescription(content, limit).toWellFormed()));
  }

  const liveContextEntries = includeContext && tierConfig.groupContextCount
    ? await fetchGroupContext(access.channel, tierConfig.groupContextCount, message.id, message.client?.user?.id, { read })
    : [];
  // Opening the brief window must not start passive learning. Also keep
  // explicit recalls and tagged groups out of the existing intake path.
  const learningEntries = tierConfig.learnGroupContext && !recalling && (personal || scope.kind === "channel")
    ? liveContextEntries.filter(entry => entry.userId && !entry.isSelf)
    : [];
  const sceneBudget = Math.min(remaining, Math.max(256, Math.floor(remaining * 0.45)));
  const scene = fitLiveContext(liveContextEntries, sceneBudget, buildGroupContextBlock);
  const groupBlock = take(scene.block);
  const groupContextSize = scene.visible.length;
  const shown = new Set(scene.visible.map(e => e.messageId).filter(Boolean));
  if (replyBlock) shown.add(referenced.id);
  const lookup = {
    guildId: message.guildId, channelId: message.channelId, userId: message.author?.id,
    scope, query: intentText, canReadMember: access?.canReadMember,
    maxTurns: tierConfig.memoryMaxTurns, maxHits: AI_MEMORY_RECALL_LIMIT,
  };
  const recent = includeContext && includeHistory
    ? await lookupConversation({
        ...lookup, liveChat: true, recall: false, excludeMessageIds: shown,
        maxChars: Math.floor(remaining * (recalling ? 0.3 : 0.55)),
      })
    : { recent: [], chars: 0 };
  remaining -= recent.chars;
  const history = recent.recent;
  const conversation = recalling && scope.kind !== "guild"
    ? await lookupConversation({
        ...lookup, recall: true, recallOnly: true,
        eventsOnly: scope.kind === "channel" && /共同事件|共同行程/.test(intentText),
        maxChars: Math.floor(remaining * 0.65),
      })
    : { block: "", hits: 0, chars: 0 };
  remaining -= conversation.chars;
  let turns = [...history, { role: "user", content: userTurn }];

  // System-prompt assembly is ordered most-stable → most-volatile so the
  // prefix stays byte-identical across calls and stays cache-eligible
  // (DeepSeek context caching keys on the longest shared prefix). Order:
  //   1. persona template (per AI plan, changes only on /ai-tier)
  //   2. emoji table     (per bot session — memoized, same string every call)
  //   3. familiarity      (per-guild, drifts slowly as talk counts grow)
  //   3b. guild profile, then the speaker's user profile
  // Live Discord text stays in user-role turns, outside the system prompt.
  let persona = personaOverride || tierConfig.persona;

  const emojiMap = buildEmojiMap(
    message.client,
    message.guildId,
    EMOJI_TRUSTED_GUILD_IDS,
    { includeAppEmojis: APP_EMOJI_ENABLED },
  );
  if (includeEmojiPrompt) persona += buildEmojiPromptBlock(emojiMap);
  if (stickerCatalog) persona += buildStickerPromptBlock(stickerCatalog);
  if (reactionSink) persona += buildReactionPromptBlock();

  // Familiarity roster lists who in this server has spoken how much. Tied to
  // identity (not topic), so it goes in for ALL tiers including brief — the
  // ~300 token cost buys 西寶 the ability to greet 摯友 vs 剛認識 differently
  // without us hand-curating any list.
  const roster = includeContext
    ? withConfirmedAliases(message.guildId, getFamiliarityRoster(message.guildId))
    : [];
  const rosterBlock = roster.length ? buildFamiliarityBlock(roster) : "";

  // Target-aware imitation/mention context: when the request is about a
  // specific person (first-person 我 / @mention / named), surface THAT person's
  // profile and — for an explicit imitation — their real recent messages as
  // verbatim voice samples. Without this the profile block only ever describes
  // the speaker, so imitation degrades to trait-list cosplay (it cosplays the
  // labels instead of matching the voice). See target-context.js. The extra
  // sample fetch only runs on imitation intent.
  let targetCtxSize = 0;
  let targetBlock = "";
  let imitationActive = false;
  let compareBlock = "";
  let compareCtxSize = 0;
  let detailBlock = "";
  let detailCtxSize = 0;
  if (includeContext) {
    imitationActive = detectImitationIntent(intentText);
    const knownProfiles = AI_LONG_TERM_MEMORY_ENABLED && imitationActive
      ? listUserProfiles(message.guildId)
      : [];
    const targets = resolveTargets(
      message,
      intentText,
      liveContextEntries,
      knownProfiles,
      imitationActive,
    );
    if (targets.length > 0) {
      const samplesByUser = {};
      if (imitationActive) {
        for (const t of targets) {
          if (!await access.canReadMember(t.userId)) continue;
          samplesByUser[t.userId] = await fetchUserSamples(
            access.channel,
            t.userId,
            message.id,
            message.client?.user?.id,
          );
        }
      }
      const enriched = targets.map((t) => ({
        ...t,
        profile: AI_LONG_TERM_MEMORY_ENABLED
          ? profileTextOf(getUserProfile(message.guildId, t.userId)) || null
          : null,
      }));
      targetBlock = buildTargetContextBlock(enriched, {
        samplesByUser,
        imitation: imitationActive,
      });
      if (targetBlock) targetCtxSize = targets.length;
    }

    // 「群組裡誰最…／給出排名」: the question is about the whole group, which
    // neither the speaker profile nor target resolution covers. See
    // group-compare.js. People already in the target block are skipped.
    if (AI_LONG_TERM_MEMORY_ENABLED && personal && !recalling && !imitationActive && detectGroupCompareIntent(userText)) {
      const people = selectCompareCandidates({
        roster,
        groupEntries: liveContextEntries,
        profileTextFor: (userId) => {
          const entry = getUserProfile(message.guildId, userId);
          const outline = profileTextOf(entry);
          const extra = topDetailsText(entry, 2, outline);
          return extra ? `${outline}\n細節：${extra}` : outline;
        },
        excludeIds: targets.map((t) => t.userId),
      });
      compareBlock = buildGroupCompareBlock(people);
      if (compareBlock) compareCtxSize = people.length;
    }

    // Second memory tier: details from the speaker's (and any target's)
    // detail pool that this message touches — or all of them when the
    // message asks for an overview. See memory-details.js.
    if (AI_LONG_TERM_MEMORY_ENABLED && !imitationActive && (personal || scope.kind === "group")) {
      const authorId = message.author?.id;
      const people = [];
      const seen = new Set();
      const add = (userId, name, self) => {
        if (!userId || seen.has(userId)) return;
        seen.add(userId);
        const entry = getUserProfile(message.guildId, userId);
        if (!entry) return;
        // On a recall question about someone else, the speaker's own pool
        // stays relevance-only.
        const full = recalling && (!self || targets.every((t) => t.userId === authorId));
        const details = pickDetails(entry, intentText, { recall: full, outlineText: profileTextOf(entry) });
        people.push({ name: name || entry.name, details, recall: full, self });
      };
      for (const t of targets) add(t.userId, t.displayName, t.userId === authorId);
      add(authorId, message.member?.displayName || message.author?.username, true);
      detailBlock = buildMemoryDetailsBlock(people);
      if (detailBlock) detailCtxSize = people.reduce((n, p) => n + p.details.length, 0);
    }
  }

  targetBlock = take(targetBlock);
  const profileBlock = AI_LONG_TERM_MEMORY_ENABLED && includeContext
    ? take(buildUserProfileBlock(getUserProfile(message.guildId, message.author?.id))) : "";
  persona += take(rosterBlock);
  if (AI_LONG_TERM_MEMORY_ENABLED && includeContext) {
    persona += take(buildGuildProfileBlock(getGuildProfile(message.guildId)));
  }
  persona += profileBlock;
  if (personaSuffix) persona += `\n\n${personaSuffix}`;
  compareBlock = take(compareBlock);
  detailBlock = take(detailBlock);
  if (!detailBlock) detailCtxSize = 0;
  if (!targetBlock) targetCtxSize = 0;
  if (!compareBlock) compareCtxSize = 0;

  // The reply chain leads back to one of her scheduled posts → put what that
  // post was written from in front of her, so she argues from the originals
  // instead of from her own summary of them (src/message-provenance.js).
  let provenanceBlock = "";
  if (referenced) {
    const found = await findReplyProvenance(referenced, { channelId: message.channelId, guildId: message.guildId });
    if (found && found.entry.guildId === message.guildId && found.entry.channelId === message.channelId) {
      provenanceBlock = take(buildProvenanceBlock(found.entry, userText));
      console.log(`[provenance] reply-chain hit message=${found.messageId} kind=${found.entry.kind} chars=${provenanceBlock.length}`);
    }
  }

  // Inject group context at the front (topic awareness); target block and reply
  // block right before the user turn (closest to the request). We deliberately
  // KEEP group context on imitation turns: the user wants "imitate me about the
  // current topic" (e.g. comment on the football chat in my voice), so the
  // topic must stay visible. Dropping any ongoing roleplay CHARACTER is the job
  // of the target block's instruction, not of hiding the context.
  if (groupBlock) {
    turns = [{ role: "user", content: groupBlock }, ...turns];
  }
  // Skill material sits in front of the group context: it is background the
  // story draws on, while the group context is the immediate scene.
  const material = includeContext ? take(extraUserContext) : "";
  if (material) {
    turns = [{ role: "user", content: material }, ...turns];
  }
  if (compareBlock) {
    turns.splice(turns.length - 1, 0, { role: "user", content: compareBlock });
  }
  if (targetBlock) {
    turns.splice(turns.length - 1, 0, { role: "user", content: targetBlock });
  }
  if (detailBlock) {
    turns.splice(turns.length - 1, 0, { role: "user", content: detailBlock });
  }
  if (conversation.block) {
    turns.splice(turns.length - 1, 0, { role: "user", content: conversation.block });
  }
  if (provenanceBlock) {
    turns.splice(turns.length - 1, 0, { role: "user", content: provenanceBlock });
  }
  if (replyBlock) {
    turns.splice(turns.length - 1, 0, { role: "user", content: replyBlock });
  }
  // Outside the memory budget: it has its own cap and is what was asked about.
  if (video) {
    turns.splice(turns.length - 1, 0, { role: "user", content: video.block });
  }

  if (!current()) return null;
  const result = await runProviderChain(
    guildChain,
    turns,
    persona,
    Math.max(tierConfig.maxTokens, minTokens),
    { screen: screenPersonaReply },
  );
  // Membership or permissions may have changed during generation.
  if (result && access && !await access.stillReadable()) return null;
  if (!current()) return null;
  if (result) {
    // Before the cap and before memory, so the next turn never sees (and
    // copies) a Simplified character from 西寶's own previous reply.
    const replyText = enforceTraditional(result.text, {
      language: getGuildLanguage(message.guildId),
      protect: [
        ...roster.map((r) => r.name),
        message.member?.displayName,
        message.author?.globalName,
        message.author?.username,
      ],
      label: result.provider.label,
    });
    const capped = trimDescription(
      replyText,
      Math.max(maxReplyChars || tierConfig.maxReplyChars, minReplyChars),
    );
    if (recordMemory) {
      let committed = false;
      onReplyReady((sentText, messageId) => {
        if (committed || !current() || !memoryPrefs.canUseMessage(message)) return;
        const answer = sentText.replace(GUILD_KEY_REJECTED_NOTICE, "")
          .replace(/<a?:(\w+):\d+>/g, ":$1:").trim();
        if (!answer || isQuotaReply(answer)) return;
        committed = true;
        const displayName = message.member?.displayName || message.author?.globalName || message.author?.username;
        const sourceIds = new Set(refInfo?.sourceIds);
        const repliedUser = message.mentions?.repliedUser;
        if (repliedUser?.id && !repliedUser.bot) sourceIds.add(repliedUser.id);
        sourceIds.delete(message.author?.id);
        sourceIds.delete(message.client?.user?.id);
        recordExchange(message.channelId, message.guildId, tierConfig.memoryMaxTurns,
          { content: userTurn, scope, userId: message.author?.id, displayName, sourceIds: [...sourceIds], createdTimestamp: message.createdTimestamp },
          { content: answer, messageId, userId: message.client?.user?.id, displayName: message.client?.user?.username || "西寶" },
        );
        if (AI_LONG_TERM_MEMORY_ENABLED) {
          learnFromReply(message, displayName, userText, answer, personal, learningEntries);
        }
      });
    }
    const isPremium = isGuildKeyUsable(message.guildId) || DEEPSEEK_PREMIUM_GUILD_IDS.includes(message.guildId);
    console.log(
      `[ai] used ${result.provider.label} tier=${tierConfig.tier} premium=${isPremium} len=${result.text.length} history_before=${history.length} scope=${scope.kind} recall_hits=${conversation.hits} memory_chars=${AI_MEMORY_CONTEXT_CHARS - remaining} group_ctx=${groupContextSize} target_ctx=${targetCtxSize} compare_ctx=${compareCtxSize} details=${detailCtxSize} reply_ctx=${replyBlock ? 1 : 0} provenance=${provenanceBlock ? 1 : 0} images=${images.length} video=${video ? 1 : 0} roster=${roster.length} profile=${profileBlock ? 1 : 0} extra_ctx=${material.length}`,
    );

    // Told once, in the channel that hit it, right after the reply the demoted
    // tier produced — not recorded into memory, it is ops, not conversation.
    const reply = consumeGuildKeyNotice(message.guildId)
      ? `${capped}\n\n${GUILD_KEY_REJECTED_NOTICE}`
      : capped;
    // Before resolveCustomEmojis, which strips Unicode emoji out of the marker.
    let outText = reply;
    if (reactionSink) {
      const { text, reactions } = extractReactions(reply, emojiMap);
      outText = text;
      reactionSink.push(...reactions);
    }
    return resolveEmojis ? resolveCustomEmojis(outText, emojiMap) : outText;
  }

  console.warn(
    `[ai] chain exhausted (${guildChain.length} providers tried), falling back to hardcoded reply`,
  );
  return null;
}

function learnFromReply(message, displayName, userText, answer, personal, learningEntries) {
  const guildId = message.guildId;
  const userId = message.author?.id;
  if (guildId && userId && personal) {
    appendPendingInteraction(guildId, userId, displayName, userText, answer, {
      messageId: message.id,
      source: "direct",
      at: message.createdTimestamp,
    });
    maybeExtractObservations(guildId, userId, displayName, runMemoryChain).catch(() => {});
  }
  if (guildId && learningEntries.length > 0) {
    const guildName = message.guild?.name;
    appendPendingContext(guildId, guildName, learningEntries);
    maybeGuildExtract(guildId, guildName, runMemoryChain).catch(() => {});

    recordAliasContext(guildId, learningEntries, message.channelId);
    maybeExtractAliases(guildId, message.channelId, runMemoryChain).catch(() => {});

    const personalContextLines = getPersonalMemoryContextEntries(learningEntries);
    for (const entry of personalContextLines) {
      if (entry.userId) {
        appendPendingInteraction(
          guildId, entry.userId, entry.displayName,
          entry.line, "",
          { messageId: entry.messageId, source: "passive", at: entry.at },
        );
      }
    }
  }
}

// Both alias feeds (this reply path and index.js's passive one) share it.
function runMemoryChain(turns, persona, maxTokens) {
  return runProviderChain(MEMORY_PROVIDER_CHAIN, turns, persona, maxTokens);
}

module.exports = {
  AI_PROVIDER_CHAIN,
  MEMORY_PROVIDER_CHAIN,
  buildMemoryProviderChain,
  runMemoryChain,
  RECAP_PROVIDER_CHAIN,
  STORY_PROVIDER_CHAIN,
  FALLBACK_CHAIN,
  PERSONAL_CONTEXT_MEMORY_COUNT,
  buildAIProviderChain,
  buildRecapProviderChain,
  orderScheduledChainForPeak,
  buildStoryProviderChain,
  buildGuildChain,
  buildVisionEntry,
  fetchReferencedMessage,
  getPersonalMemoryContextEntries,
  runProviderChain,
  generateAIReply,
  isQuotaReply,
  quotaReply,
};
