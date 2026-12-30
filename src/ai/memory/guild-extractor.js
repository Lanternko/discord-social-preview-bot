const memoryPrefs = require("../../memory-preferences");
const { listUserProfiles, confirmedAliases, freshObservations } = require("../../user-profile-store");
const {
  getGuildProfile,
  getPendingContexts,
  clearPendingContexts,
  appendObservations: appendGuildObservations,
  setGuildProfileItems,
  GUILD_FIELDS,
  isGuildStableEvidence,
  guildFieldOf,
  isGuildItemStale,
  sanitizeGuildItems,
} = require("../../guild-profile-store");
const { runGate, gateSkips, formatGate } = require("../decisions");
const {
  GUILD_TRAIT_GATE_QUESTION,
  GUILD_EXTRACT_MAX_OBSERVATIONS,
  GUILD_EXTRACTION_PERSONA,
  GUILD_CONSOLIDATION_PERSONA,
} = require("./prompts");
const {
  parseExtractionResult,
  EVIDENCE_CAP_NO_MESSAGE,
  EVIDENCE_CAP_SINGLE_MESSAGE,
  describeObservationEvidence,
} = require("./evidence");
const { EXTRACT_MAX_TOKENS } = require("./user-extractor");
const {
  CONSOLIDATE_MAX_TOKENS,
  CONSOLIDATE_ATTEMPTS,
  formatDay,
  parseConsolidationResult,
  selectConsolidatedItems,
  describeConsumed,
} = require("./consolidation");

// --- Guild memory ---

const GUILD_EXTRACT_MIN_COUNT = 5;
const GUILD_EXTRACT_MIN_COUNT_TIME = 3;
const GUILD_EXTRACT_TIME_THRESHOLD_MS = 60 * 60 * 1000;
const GUILD_CONSOLIDATE_MIN_COUNT = 12;
const GUILD_CONSOLIDATE_MIN_COUNT_TIME = 5;
const GUILD_CONSOLIDATE_TIME_THRESHOLD_MS = 24 * 60 * 60 * 1000;

const guildExtractInFlight = new Set();

const guildConsolidateInFlight = new Set();

const GUILD_ITEM_SCHEMA = {
  fields: GUILD_FIELDS,
  fieldOf: guildFieldOf,
  isStable: isGuildStableEvidence,
  sanitize: sanitizeGuildItems,
};

// Code-side backstop for the two things the prose summary kept smuggling in:
// notes about how people use the bot, and a named person. The prompts ask
// for neither; this drops whatever gets through anyway.
const GUILD_BOT_META_RE = /西寶|機器人|\bbots?\b|vx\w+|fx\w+|連結預覽/i;
const SPEAKER_NAME_MIN_LEN = 2;

function isGuildTextAllowed(text, speakerNames = []) {
  if (!text || GUILD_BOT_META_RE.test(text)) return false;
  return !speakerNames.some((n) => n.length >= SPEAKER_NAME_MIN_LEN && text.includes(n));
}

function shouldGuildExtract(guildId) {
  const entry = getGuildProfile(guildId);
  const pending = entry?.pendingContexts ?? [];
  if (pending.length === 0) return false;

  if (pending.length >= GUILD_EXTRACT_MIN_COUNT) return true;

  if (pending.length >= GUILD_EXTRACT_MIN_COUNT_TIME) {
    const last = entry.lastExtractedAt ?? 0;
    if (Date.now() - last >= GUILD_EXTRACT_TIME_THRESHOLD_MS) return true;
  }

  return false;
}

// Flattens pending snapshots into one numbered line list. Snapshots stored
// before lines carried messageIds only have `text`; those lines are shown but
// can't back an observation (no messageId → no evidence).
function flattenGuildPending(pendingContexts) {
  const out = [];
  const seen = new Set();
  for (const snap of pendingContexts || []) {
    const lines = Array.isArray(snap.lines)
      ? snap.lines
      : String(snap.text || "").split("\n").filter(Boolean).map((text) => ({ text }));
    for (const l of lines) {
      if (l.messageId) {
        if (seen.has(l.messageId)) continue;
        seen.add(l.messageId);
      }
      out.push({ ...l, at: typeof l.at === "number" ? l.at : (snap.at ?? null) });
    }
  }
  return out;
}

function buildGuildExtractionTurns(lines) {
  const numbered = lines.map((l, i) => `L${i + 1} ${l.text}`);
  return [
    {
      role: "user",
      content: `以下是 Discord 群組最近的聊天紀錄（逐行編號），請從中提取群組整體的穩定特徵，並在 evidence 附上依據的行號：\n\n${numbered.join("\n")}`,
    },
  ];
}

function attachGuildEvidence(observations, lines) {
  const speakers = [...new Set(lines.map((l) => l.speaker).filter(Boolean))];
  const out = [];
  for (const o of observations) {
    if (!isGuildTextAllowed(o.text, speakers)) continue;
    const evidence = [];
    const seen = new Set();
    for (const idx of o.evidence || []) {
      const l = lines[idx - 1];
      if (!l?.messageId || seen.has(l.messageId)) continue;
      seen.add(l.messageId);
      evidence.push({ messageId: l.messageId, at: l.at ?? null, source: "passive" });
    }
    let confidence = typeof o.confidence === "number" && Number.isFinite(o.confidence) ? o.confidence : 0.5;
    if (evidence.length === 0) confidence = Math.min(confidence, EVIDENCE_CAP_NO_MESSAGE);
    else if (evidence.length === 1) confidence = Math.min(confidence, EVIDENCE_CAP_SINGLE_MESSAGE);
    out.push({ ...o, confidence, evidence });
  }
  return out;
}

function shouldGuildConsolidate(guildId) {
  const entry = getGuildProfile(guildId);
  const obs = freshObservations(entry?.observations);
  if (obs.length === 0) return false;

  if (obs.length >= GUILD_CONSOLIDATE_MIN_COUNT) return true;

  const totalChars = obs.reduce((sum, o) => sum + (o.text?.length ?? 0), 0);
  if (totalChars >= 1200) return true;

  if (obs.length >= GUILD_CONSOLIDATE_MIN_COUNT_TIME) {
    const last = entry.profileAt ?? 0;
    if (Date.now() - last >= GUILD_CONSOLIDATE_TIME_THRESHOLD_MS) return true;
  }

  return false;
}

// The prose summary predates items: each sentence becomes one tentative
// source (no evidence), aged from when the prose was written — so the old
// summary survives only as far as new observations re-confirm it.
function legacyGuildSourceItems(entry) {
  const at = typeof entry?.profileAt === "number" ? entry.profileAt : Date.now();
  return String(entry?.profile || "")
    .split(/[。；;\n]+/)
    .map((c) => c.trim())
    .filter(Boolean)
    .map((text) => ({
      field: "style",
      text,
      evidence: [],
      firstAt: at,
      lastSeenAt: at,
      tentative: true,
      legacy: true,
    }));
}

function collectGuildConsolidationSources(entry, now = Date.now()) {
  const items = [];
  if (entry?.items) {
    for (const f of GUILD_FIELDS) {
      for (const it of entry.items[f.key] || []) {
        if (!it?.text || isGuildItemStale(it, now)) continue;
        items.push({ ...it, field: f.key });
      }
    }
  } else if (entry?.profile) {
    items.push(...legacyGuildSourceItems(entry));
  }
  const byId = new Map();
  items.forEach((it, i) => byId.set(`I${i + 1}`, { kind: "item", ...it }));
  (entry?.observations || []).forEach((o, i) => {
    byId.set(`O${i + 1}`, { kind: "obs", ...o, stable: isGuildStableEvidence(o.evidence) });
  });
  return byId;
}

function buildGuildConsolidationTurns(entry, now = Date.now()) {
  const sources = collectGuildConsolidationSources(entry, now);
  const itemLines = [];
  const stableLines = [];
  const weakLines = [];
  for (const [id, src] of sources) {
    if (src.kind === "item") {
      const support = src.legacy
        ? "舊版摘要轉入，無個別佐證"
        : `${new Set((src.evidence || []).map((e) => e?.messageId).filter(Boolean)).size} 則佐證，最後確認 ${formatDay(src.lastSeenAt)}`;
      itemLines.push(`[${id}] ${src.legacy ? "舊摘要" : guildFieldOf(src.field)?.label}｜${src.text}（${support}）`);
    } else {
      const line = `[${id}] ${src.text}（信心 ${src.confidence}，${describeObservationEvidence(src)}）`;
      (src.stable ? stableLines : weakLines).push(line);
    }
  }
  const parts = [];
  if (itemLines.length > 0) {
    parts.push(`## 既有條目（舊印象——與新觀察矛盾時以新觀察為準）\n${itemLines.join("\n")}`);
  }
  if (stableLines.length > 0) parts.push(`## 新觀察：已在不同時段出現\n${stableLines.join("\n")}`);
  if (weakLines.length > 0) parts.push(`## 新觀察：證據不足（寫進檔案會被標成「或許」）\n${weakLines.join("\n")}`);
  return [
    {
      role: "user",
      content: `請根據以下資料，輸出更新後的條列式群組印象：\n\n${parts.join("\n\n")}`,
    },
  ];
}

// Members 西寶 already knows here — display names plus confirmed aliases —
// so an item naming a person is caught even when it came from old prose,
// where there are no speaker labels to check against.
function knownMemberNames(guildId) {
  if (!guildId) return [];
  const names = new Set();
  for (const p of listUserProfiles(guildId)) {
    if (p.name) names.add(p.name);
    for (const a of confirmedAliases(p, Date.now(), Infinity)) names.add(a);
  }
  return [...names];
}

function dropDisallowedGuildItems(items, memberNames = []) {
  if (!items) return null;
  let total = 0;
  for (const f of GUILD_FIELDS) {
    items[f.key] = (items[f.key] || []).filter((it) => isGuildTextAllowed(it.text, memberNames));
    total += items[f.key].length;
  }
  return total > 0 ? items : null;
}

// Shared with scripts/redistill-guild-profiles.js.
async function runGuildConsolidation(entry, runChain, extraTurns = [], guildId = null) {
  const now = Date.now();
  const sources = collectGuildConsolidationSources(entry, now);
  const turns = [...buildGuildConsolidationTurns(entry, now), ...extraTurns];
  let result = null;
  for (let attempt = 1; attempt <= CONSOLIDATE_ATTEMPTS; attempt++) {
    result = await runChain(turns, GUILD_CONSOLIDATION_PERSONA, CONSOLIDATE_MAX_TOKENS);
    if (!result) return { result: null, items: null, consumed: null };
    const parsed = parseConsolidationResult(result.text);
    if (parsed) {
      // Observations cited only by a disallowed item still count as cited:
      // re-offering them would just re-produce the same disallowed item.
      const { items, offered, cited } = selectConsolidatedItems(parsed, sources, now, GUILD_ITEM_SCHEMA);
      return {
        result,
        items: dropDisallowedGuildItems(items, knownMemberNames(guildId)),
        consumed: { offered, cited },
      };
    }
  }
  return { result, items: null, consumed: null };
}

function countGuildItems(items) {
  return items ? GUILD_FIELDS.reduce((n, f) => n + (items[f.key]?.length ?? 0), 0) : 0;
}

async function maybeGuildExtract(guildId, guildName, runChain, deps = null) {
  const version = memoryPrefs.revision(guildId);
  if (!guildId || !runChain) return;
  if (!shouldGuildExtract(guildId)) return;

  if (guildExtractInFlight.has(guildId)) return;
  guildExtractInFlight.add(guildId);

  try {
    const pending = getPendingContexts(guildId);
    if (pending.length === 0) return;

    const lines = flattenGuildPending(pending);
    const turns = buildGuildExtractionTurns(lines);
    const gate = await runGate("guild_trait", GUILD_TRAIT_GATE_QUESTION, turns[0].content, deps?.gate);
    if (version !== memoryPrefs.revision(guildId)) return;
    if (gateSkips(gate)) {
      console.log(`[guild-extract] guild=${guildId} llm=skipped from=${lines.length} lines${formatGate(gate)}`);
      clearPendingContexts(guildId);
      return;
    }
    const result = await runChain(turns, GUILD_EXTRACTION_PERSONA, EXTRACT_MAX_TOKENS);
    if (version !== memoryPrefs.revision(guildId)) return;

    if (!result) {
      console.warn("[guild-extract] chain exhausted, skipping");
      return;
    }

    const parsed = parseExtractionResult(result.text).slice(0, GUILD_EXTRACT_MAX_OBSERVATIONS);
    const observations = attachGuildEvidence(parsed, lines);
    console.log(
      `[guild-extract] guild=${guildId} provider=${result.provider.label} extracted=${observations.length} dropped=${parsed.length - observations.length} from=${lines.length} lines evidence=${observations.map((o) => o.evidence.length).join(",") || "-"}${formatGate(gate)}`,
    );

    if (observations.length > 0) {
      appendGuildObservations(guildId, guildName, observations);
    }
    clearPendingContexts(guildId);

    maybeGuildConsolidate(guildId, runChain).catch(() => {});
  } catch (err) {
    console.warn(`[guild-extract] error: ${err.message}`);
  } finally {
    guildExtractInFlight.delete(guildId);
  }
}

async function maybeGuildConsolidate(guildId, runChain) {
  const version = memoryPrefs.revision(guildId);
  if (!guildId || !runChain) return;
  if (!shouldGuildConsolidate(guildId)) return;

  if (guildConsolidateInFlight.has(guildId)) return;
  guildConsolidateInFlight.add(guildId);

  try {
    const entry = getGuildProfile(guildId);
    if (!entry || (entry.observations?.length ?? 0) === 0) return;

    const { result, items, consumed } = await runGuildConsolidation(entry, runChain, [], guildId);
    if (version !== memoryPrefs.revision(guildId)) return;
    if (!result) {
      console.warn("[guild-consolidate] chain exhausted, skipping");
      return;
    }

    console.log(
      `[guild-consolidate] guild=${guildId} provider=${result.provider.label} items=${countGuildItems(items)} from=${entry.observations.length} obs${describeConsumed(consumed)}`,
    );

    if (items) {
      setGuildProfileItems(guildId, items, consumed);
    }
  } catch (err) {
    console.warn(`[guild-consolidate] error: ${err.message}`);
  } finally {
    guildConsolidateInFlight.delete(guildId);
  }
}

module.exports = {
  GUILD_EXTRACT_MIN_COUNT,
  GUILD_EXTRACT_MIN_COUNT_TIME,
  GUILD_CONSOLIDATE_MIN_COUNT,
  GUILD_CONSOLIDATE_MIN_COUNT_TIME,
  guildExtractInFlight,
  guildConsolidateInFlight,
  isGuildTextAllowed,
  shouldGuildExtract,
  flattenGuildPending,
  buildGuildExtractionTurns,
  attachGuildEvidence,
  shouldGuildConsolidate,
  collectGuildConsolidationSources,
  buildGuildConsolidationTurns,
  runGuildConsolidation,
  countGuildItems,
  maybeGuildExtract,
  maybeGuildConsolidate,
};
