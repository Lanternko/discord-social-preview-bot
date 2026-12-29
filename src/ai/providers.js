const {
  AI_TIMEOUT_MS,
  OPENAI_API_KEY,
  OPENAI_MODEL,
  OPENAI_BASE_URL,
  OPENAI_REASONING_HEADROOM,
  OPENAI_REASONING_EFFORT,
  GEMINI_API_KEY,
  GEMINI_MODEL,
  GEMINI_REASONING_HEADROOM,
  GROQ_API_KEY,
  KIMI_API_KEY,
  KIMI_MODEL,
  KIMI_BASE_URL,
  DEEPSEEK_API_KEY,
  DEEPSEEK_MODEL,
  DEEPSEEK_REASONING_HEADROOM,
} = require("../config");
const { buildOpenAIMessages, buildGeminiContents } = require("./persona");
const { attachImagesToTurns } = require("./vision");

function ok(text, extra = {}) {
  return { ok: true, text, ...extra };
}

function fail(kind, extra = {}) {
  return { ok: false, kind, ...extra };
}

// A `.slice()` that lands between the two halves of an emoji leaves a lone
// surrogate. JSON.stringify then writes it as `\ud83d`, which is legal JS but
// DeepSeek and OpenAI both reject the whole request as invalid JSON (HTTP 400,
// "unexpected end of hex escape") — one emoji-heavy recap prompt killed the
// 2026-12-03 23:00 recaps. Every provider body goes through this so no caller's
// truncation can ever produce an unparseable request again.
function toJsonBody(body) {
  return JSON.stringify(body, (_key, value) =>
    typeof value === "string" ? value.toWellFormed() : value);
}

function parseRetryAfterMs(response) {
  const raw = response.headers.get("retry-after");
  if (!raw) return null;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.floor(seconds * 1000);
  }

  const at = Date.parse(raw);
  if (Number.isFinite(at)) {
    return Math.max(0, at - Date.now());
  }

  return null;
}

function classifyHttpFailure(response, errText) {
  const status = response.status;
  const detail = (errText ?? "").slice(0, 200);
  // 402 = insufficient balance. It shares auth's defining property: the call
  // cannot succeed again until a human does something (top up / fix the key),
  // so it belongs on auth's 10-minute cooldown rather than the 30 s `unknown`
  // default. Left as `unknown` it retried a provably dead provider twice a
  // minute for 18 hours (2026-09-09 DeepSeek balance ran dry), paying the
  // round-trip on every single reply and burying the log.
  if (status === 401 || status === 402 || status === 403) {
    return fail("auth", { status, detail });
  }
  if (status === 429) {
    return fail("rate_limit", { status, retryAfterMs: parseRetryAfterMs(response) ?? 60_000, detail });
  }
  if (status >= 500 && status <= 599) {
    return fail("server", { status, detail });
  }
  // 400 = this request's body was bad (malformed JSON, oversize prompt), not
  // the provider being down. Its own cooldown kind (0 s) keeps one bad prompt
  // from benching the provider for every other guild — on 2026-12-03 a broken
  // recap prompt cooled DeepSeek + Luna for 30 s and the next guild's perfectly
  // fine recap found nothing left but an overloaded Gemini.
  if (status === 400) {
    return fail("bad_request", { status, detail });
  }
  return fail("unknown", { status, detail });
}

async function withAbortTimeout(timeoutMs, providerLabel, fn, external) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  let outcome = "unknown";
  try {
    const signal = external ? AbortSignal.any([controller.signal, external]) : controller.signal;
    signal.throwIfAborted();
    const result = await fn(signal);
    signal.throwIfAborted();
    outcome = result?.ok ? "ok" : (result?.kind || "unknown");
    return result;
  } catch (error) {
    if (external?.aborted) {
      outcome = "aborted";
      return fail(outcome, { abortedByHedge: external.reason?.abortedByHedge === true });
    }
    if (error?.name === "AbortError") {
      outcome = "timeout";
      console.warn(`[ai] ${providerLabel} timed out after ${timeoutMs}ms`);
      return fail("timeout");
    }
    if (error instanceof TypeError) {
      outcome = "network";
      console.warn(`[ai] ${providerLabel} network failed: ${error.message}`);
      return fail("network", { detail: error.message });
    }
    outcome = "unknown";
    console.warn(`[ai] ${providerLabel} failed: ${error.message}`);
    return fail("unknown", { detail: error.message });
  } finally {
    clearTimeout(timer);
    console.log(
      `[ai] provider=${providerLabel} elapsedMs=${Date.now() - startedAt} outcome=${outcome}`,
    );
  }
}

function logRateHeaders(label, response) {
  const remainingTokens = response.headers.get("x-ratelimit-remaining-tokens");
  const remainingRequests = response.headers.get("x-ratelimit-remaining-requests");
  if (remainingTokens || remainingRequests) {
    console.log(
      `[ai] ${label} remaining tokens=${remainingTokens ?? "?"} req=${remainingRequests ?? "?"}`,
    );
  }
}

function openAIResponseMeta(payload) {
  const usage = payload?.usage || {};
  return {
    finishReason: payload?.choices?.[0]?.finish_reason,
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    reasoningTokens:
      usage?.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens,
    // DeepSeek context (prefix) cache: hit tokens bill at ~1/10 of a miss.
    cacheHitTokens: usage.prompt_cache_hit_tokens,
    cacheMissTokens: usage.prompt_cache_miss_tokens,
  };
}

// Which upstream host the Vercel AI Gateway actually used. The request's
// `order` is soft, so without this a quality problem (a leaked 簡體 char)
// can't be pinned on relace vs gmicloud vs pareto. The field path is not
// documented for the OpenAI-compatible endpoint, so several are tried; when
// none hits, the payload's key list is logged once to find the right one.
let gatewayHostMissLogged = false;
function gatewayHost(payload) {
  const msg = payload?.choices?.[0]?.message;
  const candidates = [
    payload?.provider_metadata?.gateway?.routing?.finalProvider,
    payload?.providerMetadata?.gateway?.routing?.finalProvider,
    msg?.provider_metadata?.gateway?.routing?.finalProvider,
    msg?.providerMetadata?.gateway?.routing?.finalProvider,
    payload?.provider,
  ];
  const host = candidates.find((c) => typeof c === "string" && c);
  if (!host && !gatewayHostMissLogged) {
    gatewayHostMissLogged = true;
    console.log(
      `[ai] gateway host not found; payload keys=${Object.keys(payload || {}).join(",")} message keys=${Object.keys(msg || {}).join(",")}`,
    );
  }
  return host || "?";
}

function geminiResponseMeta(payload) {
  const usage = payload?.usageMetadata || {};
  return {
    finishReason: payload?.candidates?.[0]?.finishReason,
    promptTokens: usage.promptTokenCount,
    completionTokens: usage.candidatesTokenCount,
    reasoningTokens: usage.thoughtsTokenCount,
  };
}

function logResponseMeta(label, meta) {
  const parts = [];
  if (meta?.finishReason) parts.push(`finish_reason=${meta.finishReason}`);
  if (Number.isFinite(meta?.promptTokens)) {
    parts.push(`prompt_tokens=${meta.promptTokens}`);
  }
  if (Number.isFinite(meta?.completionTokens)) {
    parts.push(`completion_tokens=${meta.completionTokens}`);
  }
  if (Number.isFinite(meta?.reasoningTokens)) {
    parts.push(`reasoning_tokens=${meta.reasoningTokens}`);
  }
  if (Number.isFinite(meta?.cacheHitTokens)) {
    parts.push(`cache_hit_tokens=${meta.cacheHitTokens}`);
  }
  if (Number.isFinite(meta?.cacheMissTokens)) {
    parts.push(`cache_miss_tokens=${meta.cacheMissTokens}`);
  }
  if (meta?.gatewayHost) parts.push(`host=${meta.gatewayHost}`);
  if (parts.length > 0) console.log(`[ai] provider=${label} ${parts.join(" ")}`);
}

async function callGemini(turns, persona, maxTokens, overrides = {}) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL,
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  // maxOutputTokens covers thinking as well (usageMetadata.thoughtsTokenCount),
  // so the display budget alone leaves nothing for the visible answer.
  const headroom = overrides.reasoningHeadroom ?? GEMINI_REASONING_HEADROOM;
  const body = {
    system_instruction: { parts: [{ text: persona }] },
    contents: buildGeminiContents(turns),
    generationConfig: {
      temperature: 0.9,
      topP: 0.95,
      maxOutputTokens: maxTokens + headroom,
    },
  };

  const label = `gemini:${GEMINI_MODEL}`;
  const timeoutMs = overrides.timeoutMs ?? AI_TIMEOUT_MS;
  return withAbortTimeout(timeoutMs, label, async (signal) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toJsonBody(body),
      signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const f = classifyHttpFailure(response, errText);
      console.warn(`[ai] gemini http ${response.status} kind=${f.kind}: ${errText.slice(0, 200)}`);
      return f;
    }

    const payload = await response.json();
    const meta = geminiResponseMeta(payload);
    logResponseMeta(label, meta);
    const text = payload?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim();

    if (!text) {
      const finishReason = payload?.candidates?.[0]?.finishReason ?? "unknown";
      console.warn(`[ai] gemini empty response, finishReason=${finishReason}`);
      return fail("empty", { detail: finishReason });
    }
    return ok(text, { meta });
  }, overrides.signal);
}

async function callGroq(turns, model, persona, maxTokens, overrides = {}) {
  const body = {
    model,
    messages: buildOpenAIMessages(turns, persona),
    temperature: 0.9,
    top_p: 0.95,
    max_tokens: maxTokens,
  };
  const label = `groq:${model}`;

  const timeoutMs = overrides.timeoutMs ?? AI_TIMEOUT_MS;
  return withAbortTimeout(timeoutMs, label, async (signal) => {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GROQ_API_KEY}`,
      },
      body: toJsonBody(body),
      signal,
    });

    logRateHeaders(label, response);

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const f = classifyHttpFailure(response, errText);
      console.warn(`[ai] ${label} http ${response.status} kind=${f.kind}: ${errText.slice(0, 200)}`);
      return f;
    }

    const payload = await response.json();
    const meta = openAIResponseMeta(payload);
    logResponseMeta(label, meta);
    const text = payload?.choices?.[0]?.message?.content?.trim();
    if (!text) {
      const finishReason = payload?.choices?.[0]?.finish_reason ?? "unknown";
      console.warn(`[ai] ${label} empty response, finishReason=${finishReason}`);
      return fail("empty", { detail: finishReason });
    }
    return ok(text, { meta });
  }, overrides.signal);
}

async function callKimi(turns, persona, maxTokens, overrides = {}) {
  const body = {
    model: KIMI_MODEL,
    messages: buildOpenAIMessages(turns, persona),
    // kimi-k2.6 is a thinking model: with thinking ON it burns 700-960 hidden
    // reasoning tokens before the visible reply, pushing a real 西寶 imitation
    // call to ~19s and timing out the 25s budget on ~every mention. Disabling
    // thinking drops the SAME call to ~3.5s with the in-voice quality intact.
    // Caveat: non-thinking kimi-k2.6 is model-locked to temperature 0.6
    // (temp:1 → HTTP 400), and no reasoning headroom is needed once it's off.
    temperature: 0.6,
    max_tokens: maxTokens,
    thinking: { type: "disabled" },
  };
  const label = `kimi:${KIMI_MODEL}`;

  const timeoutMs = overrides.timeoutMs ?? AI_TIMEOUT_MS;
  return withAbortTimeout(timeoutMs, label, async (signal) => {
    const response = await fetch(KIMI_BASE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${KIMI_API_KEY}`,
      },
      body: toJsonBody(body),
      signal,
    });

    logRateHeaders(label, response);

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const f = classifyHttpFailure(response, errText);
      console.warn(`[ai] ${label} http ${response.status} kind=${f.kind}: ${errText.slice(0, 200)}`);
      return f;
    }

    const payload = await response.json();
    const meta = openAIResponseMeta(payload);
    logResponseMeta(label, meta);
    const text = payload?.choices?.[0]?.message?.content?.trim();
    if (!text) {
      const finishReason = payload?.choices?.[0]?.finish_reason ?? "unknown";
      console.warn(`[ai] ${label} empty response, finishReason=${finishReason}`);
      return fail("empty", { detail: finishReason });
    }
    return ok(text, { meta });
  }, overrides.signal);
}

async function callOpenAI(turns, persona, maxTokens, overrides = {}) {
  const model = overrides.model || OPENAI_MODEL;
  const apiKey = overrides.apiKey || OPENAI_API_KEY;
  const url = overrides.baseUrl || OPENAI_BASE_URL;
  // maxTokens is a *display* budget. OpenAI bills reasoning against
  // max_completion_tokens as well, so without headroom a thinking model can
  // spend the entire budget before emitting a single visible character.
  const headroom = overrides.reasoningHeadroom ?? OPENAI_REASONING_HEADROOM;
  // Same override-only image path as callDeepSeek: `turns` stays plain strings
  // so the blind layers below this one never see array content.
  const images = overrides.images || [];
  const body = {
    model,
    messages: buildOpenAIMessages(attachImagesToTurns(turns, images), persona),
    max_completion_tokens: maxTokens + headroom,
  };
  const effort = overrides.reasoningEffort ?? OPENAI_REASONING_EFFORT;
  if (effort) body.reasoning_effort = effort;
  // Vercel AI Gateway only: preferred upstream hosts, still with failover.
  if (overrides.gatewayOrder?.length) {
    body.providerOptions = { gateway: { order: overrides.gatewayOrder } };
  }
  const label = overrides.label || `openai:${model}`;

  const timeoutMs = overrides.timeoutMs ?? AI_TIMEOUT_MS;
  if (images.length > 0) {
    console.log(`[vision] openai model=${model} images=${images.length}`);
  }
  return withAbortTimeout(timeoutMs, label, async (signal) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: toJsonBody(body),
      signal,
    });

    logRateHeaders(label, response);

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const f = classifyHttpFailure(response, errText);
      console.warn(`[ai] ${label} http ${response.status} kind=${f.kind}: ${errText.slice(0, 200)}`);
      return f;
    }

    const payload = await response.json();
    const meta = openAIResponseMeta(payload);
    if (overrides.gatewayOrder?.length) meta.gatewayHost = gatewayHost(payload);
    logResponseMeta(label, meta);
    const raw = payload?.choices?.[0]?.message?.content;
    const text = (typeof raw === "string" ? raw : "").trim();
    if (!text) {
      const finishReason = payload?.choices?.[0]?.finish_reason ?? "unknown";
      console.warn(`[ai] ${label} empty response, finishReason=${finishReason}`);
      return fail("empty", { detail: finishReason });
    }
    return ok(text, { meta });
  }, overrides.signal);
}

async function callDeepSeek(turns, persona, maxTokens, overrides = {}) {
  const model = overrides.model || DEEPSEEK_MODEL;
  const apiKey = overrides.apiKey || DEEPSEEK_API_KEY;
  const headroom = overrides.reasoningHeadroom ?? DEEPSEEK_REASONING_HEADROOM;

  // Images ride on the LAST user turn as OpenAI-style content blocks. They are
  // passed as an override rather than baked into `turns` because the same turns
  // array is handed to every provider below this one in the chain, and a
  // text-only endpoint 400s on array content.
  const images = overrides.images || [];
  const body = {
    model,
    messages: buildOpenAIMessages(attachImagesToTurns(turns, images), persona),
    temperature: 0.9,
    top_p: 0.95,
    max_tokens: maxTokens + headroom,
  };
  if (overrides.thinking) body.thinking = overrides.thinking;
  if (overrides.reasoningEffort) {
    body.reasoning_effort = overrides.reasoningEffort;
  }
  const label = overrides.label || `deepseek:${model}`;

  const timeoutMs = overrides.timeoutMs ?? AI_TIMEOUT_MS;
  if (images.length > 0) {
    console.log(`[vision] deepseek model=${model} images=${images.length}`);
  }
  return withAbortTimeout(timeoutMs, label, async (signal) => {
    const response = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: toJsonBody(body),
      signal,
    });

    logRateHeaders(label, response);

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const f = classifyHttpFailure(response, errText);
      console.warn(`[ai] ${label} http ${response.status} kind=${f.kind}: ${errText.slice(0, 200)}`);
      return f;
    }

    const payload = await response.json();
    const meta = openAIResponseMeta(payload);
    logResponseMeta(label, meta);
    const text = payload?.choices?.[0]?.message?.content?.trim();
    if (!text) {
      const finishReason = payload?.choices?.[0]?.finish_reason ?? "unknown";
      console.warn(`[ai] ${label} empty response, finishReason=${finishReason}`);
      return fail("empty", { detail: finishReason });
    }
    // Opt-in: chat replies keep a clipped answer (better than nothing), but a
    // caller that would rather fall through than post a half-sentence says so.
    if (overrides.rejectTruncated && meta.finishReason === "length") {
      console.warn(`[ai] ${label} truncated response, finishReason=length`);
      return fail("empty", { detail: "length" });
    }
    return ok(text, { meta });
  }, overrides.signal);
}

module.exports = {
  ok,
  fail,
  parseRetryAfterMs,
  classifyHttpFailure,
  toJsonBody,
  withAbortTimeout,
  logRateHeaders,
  openAIResponseMeta,
  geminiResponseMeta,
  logResponseMeta,
  callGemini,
  callGroq,
  callKimi,
  callOpenAI,
  callDeepSeek,
};
