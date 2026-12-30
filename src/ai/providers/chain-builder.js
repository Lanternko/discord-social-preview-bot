const {
  AI_PROVIDER_FORCE,
  AI_PEAK_PREFER_FALLBACK,
  OPENAI_API_KEY,
  OPENAI_MODEL,
  STORY_OPENAI_TIMEOUT_MS,
  STORY_OPENAI_REASONING_HEADROOM,
  STORY_OPENAI_REASONING_EFFORT,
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
  GLM_REASONING_HEADROOM,
  GLM_PROVIDER_ORDER,
  DEEPSEEK_API_KEY,
  DEEPSEEK_MODEL,
  DEEPSEEK_MODEL_FREE,
  RECAP_KIMI_TIMEOUT_MS,
  RECAP_DEEPSEEK_TIMEOUT_MS,
  RECAP_DEEPSEEK_REASONING_HEADROOM,
  RECAP_GEMINI_TIMEOUT_MS,
} = require("../../config");
const { isDeepSeekPeak } = require("../peak-hours");
const { withOptions } = require("./execution");
const { callGemini, callGroq, callKimi, callOpenAI, callDeepSeek } = require("../providers");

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
      call: callOpenAI,
    });
  }
  if (GROQ_API_KEY && (!only || only === "groq")) {
    for (const model of GROQ_MODELS) {
      chain.push({
        label: `groq:${model}`,
        call: (turns, persona, maxTokens, options) =>
          callGroq(turns, model, persona, maxTokens, options),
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
  const extraction = {
    reasoningEffort: OPENAI_MODEL === "gpt-5-nano" ? "minimal" : "none",
    reasoningHeadroom: 0,
  };
  const chain = luna.map(entry => ({
    ...entry, options: extraction, call: withOptions(callOpenAI, extraction),
  }));
  if (DEEPSEEK_API_KEY && (!only || only === "deepseek")) {
    const options = {
      model: DEEPSEEK_MODEL_FREE,
      thinking: { type: "disabled" },
      reasoningHeadroom: 0,
    };
    chain.push({
      label: `deepseek:${DEEPSEEK_MODEL_FREE}:direct`,
      options,
      call: withOptions(callDeepSeek, options),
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
function buildGlmPrimary(reasoningEffort = GLM_REASONING_EFFORT) {
  const only = AI_PROVIDER_FORCE;
  if (!GLM_ENABLED || !AI_GATEWAY_API_KEY || (only && only !== "glm")) return [];
  const options = {
    model: GLM_MODEL,
    baseUrl: GLM_BASE_URL,
    apiKey: AI_GATEWAY_API_KEY,
    timeoutMs: GLM_TIMEOUT_MS,
    reasoningEffort,
    reasoningHeadroom: GLM_REASONING_HEADROOM,
    gatewayOrder: GLM_PROVIDER_ORDER,
  };
  return [{
    label: `glm:${GLM_MODEL}`,
    options,
    hedgeAfterMs: GLM_HEDGE_MS,
    call: withOptions(callOpenAI, options),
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
      call: withOptions(callDeepSeek, thinkingOptions),
    });
    const directOptions = {
      timeoutMs: RECAP_DEEPSEEK_TIMEOUT_MS,
      reasoningHeadroom: 0,
      thinking: { type: "disabled" },
    };
    chain.push({
      label: `deepseek:${DEEPSEEK_MODEL}:direct`,
      options: directOptions,
      call: withOptions(callDeepSeek, directOptions),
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
      call: withOptions(callOpenAI, options),
    });
  }
  if (KIMI_ENABLED && KIMI_API_KEY && (!only || only === "kimi")) {
    const options = { timeoutMs: RECAP_KIMI_TIMEOUT_MS };
    chain.push({
      label: `kimi:${KIMI_MODEL}`,
      options,
      call: withOptions(callKimi, options),
    });
  }
  if (GEMINI_API_KEY && (!only || only === "gemini")) {
    const options = { timeoutMs: RECAP_GEMINI_TIMEOUT_MS };
    chain.push({
      label: `gemini:${GEMINI_MODEL}`,
      options,
      call: withOptions(callGemini, options),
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
      call: withOptions(callDeepSeek, flashThinkOptions),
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
      call: withOptions(callDeepSeek, thinkOptions),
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
      call: withOptions(callDeepSeek, directOptions),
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
      call: withOptions(callOpenAI, options),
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
      call: withOptions(callGemini, options),
    });
  }
  return chain;
}

const STORY_PROVIDER_CHAIN = buildStoryProviderChain();

module.exports = {
  FALLBACK_CHAIN,
  ownerDeepSeekIsDemoted,
  buildGlmPrimary,
  GLM_PRIMARY,
  placeOwnerDeepSeek,
  buildMemoryProviderChain,
  MEMORY_PROVIDER_CHAIN,
  orderScheduledChainForPeak,
  buildAIProviderChain,
  AI_PROVIDER_CHAIN,
  buildRecapProviderChain,
  RECAP_PROVIDER_CHAIN,
  buildStoryProviderChain,
  STORY_PROVIDER_CHAIN,
};
