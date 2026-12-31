const {
  AI_PROVIDER_FORCE,
  AI_FREE_DAILY_LIMIT,
  AI_OWNER_DAILY_LIMIT,
  OPENAI_API_KEY,
  OPENAI_MODEL,
  DEEPSEEK_CHAT_TIMEOUT_MS,
  KIMI_API_KEY,
  KIMI_ENABLED,
  KIMI_MODEL,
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
} = require("../../config");
const { TIER_REQUIRES_KEY } = require("../../tier-config");
const { withOptions } = require("./execution");
const { t, allVariants } = require("../../system-text");
const { callKimi, callOpenAI, callDeepSeek } = require("../providers");
const { getGuildApiKey, isGuildKeyUsable, markGuildKeyRejected, clearGuildKeyRejection } = require("../guild-key-store");
const { checkAndIncrement, checkAndIncrementOwnerTotal, isOwnerTotalExhausted } = require("../rate-limiter");
const {
  FALLBACK_CHAIN,
  ownerDeepSeekIsDemoted,
  buildGlmPrimary,
  GLM_PRIMARY,
  placeOwnerDeepSeek,
} = require("./chain-builder");

// A guild key's verdict is recorded on the key itself, not just the circuit:
// the circuit only skips it for 10 minutes, after which every reply would pay
// a doomed round-trip and then land on the owner-paid fallback anyway.
function trackGuildKey(guildId, call) {
  return async (...args) => {
    const result = await call(...args);
    if (args[3]?.signal?.aborted) return result;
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

function chatEntries(guildId, model, deepSeekOptions, ownKey, directFirst) {
  const label = `deepseek:${model}${ownKey ? ":guild" : ""}`;
  const common = {
    ...(ownKey ? { apiKey: getGuildApiKey(guildId) } : {}),
    model,
    reasoningHeadroom: DEEPSEEK_REASONING_HEADROOM,
    reasoningEffort: DEEPSEEK_CHAT_REASONING_EFFORT,
    ...deepSeekOptions,
  };
  const order = directFirst ? [true, false] : [false, true];
  return order.map(direct => {
    const options = direct ? {
      ...common, thinking: { type: "disabled" }, reasoningHeadroom: 0, reasoningEffort: undefined,
    } : common;
    const name = direct ? label + ":direct" : label;
    const call = withOptions(callDeepSeek, options);
    return {
      label: name,
      ...(ownKey && { circuitKey: `${name}:${guildId}`, guildId }),
      call: ownKey ? trackGuildKey(guildId, call) : call,
    };
  });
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
  // Same providers, credentials and metering. Only reorder the two calls
  // for the same key. Keep the reasoning layer as a fallback.
  const short = providerOptions.lightChat;
  const entriesFor = (model, ownKey) => chatEntries(guildId, model, deepSeekOptions, ownKey, short);
  const fallback = short && /^gpt-(?:5\.6|6)-luna$/.test(OPENAI_MODEL)
    ? FALLBACK_CHAIN.map(entry => entry.call === callOpenAI
      ? { ...entry, call: withOptions(callOpenAI, { reasoningEffort: "none", reasoningHeadroom: 0 }) }
      : entry)
    : FALLBACK_CHAIN;

  const glm = providerOptions.glm?.reasoningEffort
    ? buildGlmPrimary(providerOptions.glm.reasoningEffort) : GLM_PRIMARY;

  // Kimi is the second-choice provider. KIMI_ENABLED=false removes it entirely
  // while the account has insufficient balance, without deleting its key.
  const kimiSecondary = (KIMI_ENABLED && KIMI_API_KEY && (!only || only === "kimi"))
    ? [{ label: `kimi:${KIMI_MODEL}`, call: callKimi }]
    : [];

  if (only === "kimi") {
    return { chain: kimiSecondary, rateLimited: false };
  }
  if (only === "glm") {
    return { chain: glm, rateLimited: false };
  }
  if (only && only !== "deepseek") {
    return { chain: fallback, rateLimited: false };
  }

  const demoted = ownerDeepSeekIsDemoted(now);
  const tierKey = tierConfig?.tier || "brief";
  const needsKey = TIER_REQUIRES_KEY[tierKey];
  // A rejected key counts as no key: the guild falls back to the free tier's
  // owner-key flash + daily limit (getTierConfig already demoted its budgets).
  const hasOwnKey = isGuildKeyUsable(guildId, now.getTime());
  const isWhitelisted = DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId);

  if (needsKey) {
    // standard/detailed → configured model, requires key or whitelist
    if (hasOwnKey) {
      const entries = entriesFor(DEEPSEEK_MODEL, true);
      return { chain: [...entries, ...kimiSecondary, ...fallback], rateLimited: false };
    }
    if (isWhitelisted && DEEPSEEK_API_KEY) {
      const limited = metered && meterOwnerPaidReply(guildId, true);
      if (limited) return meteredOut(guildId, limited);
      const entries = entriesFor(DEEPSEEK_MODEL, false);
      // Whitelisted guilds are the ones the owner chose to pay for: they keep
      // DeepSeek first through peak. Demoting them handed 19 of 33 replies in
      // one guild to Luna (2026-09-27), which is why it felt dumber by day.
      return {
        chain: [...glm, ...entries, ...kimiSecondary, ...fallback],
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
    const entries = entriesFor(DEEPSEEK_MODEL_FREE, true);
    return { chain: [...entries, ...kimiSecondary, ...fallback], rateLimited: false };
  }
  // Everything below is paid by the owner — DeepSeek and the fallback alike —
  // so the reply is metered before any layer is chosen, peak window or not.
  const limited = metered && meterOwnerPaidReply(guildId, isWhitelisted);
  if (limited) return meteredOut(guildId, limited);

  if (!DEEPSEEK_API_KEY) {
    return { chain: [...glm, ...kimiSecondary, ...fallback], rateLimited: false };
  }

  return {
    chain: [
      ...glm,
      ...placeOwnerDeepSeek(
        entriesFor(DEEPSEEK_MODEL_FREE, false),
        [...kimiSecondary, ...fallback],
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
      ? trackGuildKey(guildId, withOptions(callDeepSeek, options))
      : withOptions(callDeepSeek, options),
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
    call: withOptions(callOpenAI, options),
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

module.exports = { quotaReply, isQuotaReply, buildVisionEntry, buildGuildChain, withVision };
