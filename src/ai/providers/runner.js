const { AI_CHAIN_DEADLINE_MS } = require("../../config");
const { callUntilAborted } = require("./execution");
const { isProviderAvailable, recordProviderSuccess, recordProviderFailure } = require("../circuit");
const { isGuildKeyUsable } = require("../guild-key-store");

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
async function runProviderChain(chain, turns, persona, maxTokens, {
  screen, failures, deadlineMs = AI_CHAIN_DEADLINE_MS, signal: external,
} = {}) {
  const deadline = new AbortController();
  const timer = deadlineMs > 0 ? setTimeout(() => deadline.abort(), deadlineMs) : null;
  const signal = external ? AbortSignal.any([external, deadline.signal]) : deadline.signal;
  try {
    return await runLayers(chain, { turns, persona, maxTokens, screen, failures, signal });
  } finally {
    clearTimeout(timer);
  }
}

async function runLayers(chain, ctx) {
  const { failures, signal } = ctx;
  for (let i = 0; i < chain.length && !signal.aborted; i++) {
    const provider = chain[i];
    // A 401 from the first attempt invalidates its same-key direct retry.
    if (provider.guildId && !isGuildKeyUsable(provider.guildId)) continue;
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
async function attemptProvider(provider, ctx) {
  const { screen, failures, signal } = ctx;
  const key = circuitKeyOf(provider);
  let raw;
  try {
    raw = await callUntilAborted(provider, ctx);
  } catch (err) {
    raw = { ok: false, kind: "unknown", detail: err?.message };
  }
  if (signal.aborted || raw?.abortedByHedge) return null;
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
// it. Each candidate has its own abort scope within the chain deadline.
async function runHedged(primary, backup, ctx) {
  const first = new AbortController();
  const second = new AbortController();
  const run = (provider, controller) => attemptProvider(provider, {
    ...ctx, signal: AbortSignal.any([ctx.signal, controller.signal]),
  });
  const primaryRun = run(primary, first);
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
  const won = await firstOk([primaryRun, run(backup, second)]);
  if (won) (won.provider === primary ? second : first).abort({ abortedByHedge: true });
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

module.exports = { runProviderChain };
