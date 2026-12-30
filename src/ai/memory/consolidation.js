const memoryPrefs = require("../../memory-preferences");
const {
  getUserProfile,
  setProfileItems,
  isStableEvidence,
  isItemStale,
  mergeEvidenceNewest,
  fieldByKeyOrLabel,
  sanitizeItems,
  capByPriority,
  freshObservations,
  detailsOf,
  tokenSimilarity,
  PROFILE_FIELDS,
} = require("../../user-profile-store");
const { CONSOLIDATION_PERSONA } = require("./prompts");
const { isStableObservation, describeObservationEvidence } = require("./evidence");

const CONSOLIDATE_MIN_COUNT = 12;
const CONSOLIDATE_MAX_TOTAL_CHARS = 1200;
const CONSOLIDATE_MIN_COUNT_TIME = 5;
const CONSOLIDATE_TIME_THRESHOLD_MS = 24 * 60 * 60 * 1000;
// A full structured file (up to 12 items × field/text/from) runs ~600 tokens
// of JSON, and reasoning models spend 2-3k thinking first; 500 truncated it
// mid-array and the parse failed.
const CONSOLIDATE_MAX_TOKENS = 1500;
// A truncated/garbled answer is retried once — reasoning length varies run to
// run, so the second try usually fits. Never salvage a truncated array: every
// item cut off would read as "uncited" and silently vanish from the profile.
const CONSOLIDATE_ATTEMPTS = 2;
const consolidateInFlight = new Set();

function shouldConsolidate(guildId, userId) {
  const entry = getUserProfile(guildId, userId);
  const obs = freshObservations(entry?.observations);
  if (obs.length === 0) return false;

  if (obs.length >= CONSOLIDATE_MIN_COUNT) return true;

  const totalChars = obs.reduce((sum, o) => sum + (o.text?.length ?? 0), 0);
  if (totalChars >= CONSOLIDATE_MAX_TOTAL_CHARS) return true;

  if (obs.length >= CONSOLIDATE_MIN_COUNT_TIME) {
    const last = entry.profileAt ?? 0;
    if (Date.now() - last >= CONSOLIDATE_TIME_THRESHOLD_MS) return true;
  }

  return false;
}

function formatDay(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "?";
  return new Date(ms).toISOString().slice(0, 10);
}

// Pre-items profiles were one string, field-per-line, clauses joined with
// 「；」. Each clause becomes one source item (no per-item evidence — it
// predates that), which the model then rewrites into short items citing it.
// lastSeenAt = when that string was written, so migrated impressions still age
// out unless a new observation re-confirms them. Clauses the old profile
// already hedged (或許/可能/有時…) stay tentative, so a migration can't
// promote a guess into an assertion.
const LEGACY_HEDGE_RE = /^(或許|也許|可能|有時候?|偶爾)[，,、\s]*/;

function legacySourceItems(entry) {
  const lines = (entry?.profile || "").split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const at = typeof entry?.profileAt === "number" ? entry.profileAt : Date.now();
  const out = [];
  for (const line of lines) {
    const m = line.match(/^([^:：]{1,8})[:：]\s*(.+)$/);
    const field = (m && fieldByKeyOrLabel(m[1])) || PROFILE_FIELDS[PROFILE_FIELDS.length - 1];
    const clauses = (m ? m[2] : line).split(/[；;]/).map((c) => c.trim()).filter(Boolean);
    for (const clause of clauses) {
      const hedged = LEGACY_HEDGE_RE.test(clause);
      out.push({
        field: field.key,
        text: hedged ? clause.replace(LEGACY_HEDGE_RE, "") : clause,
        evidence: [],
        firstAt: at,
        lastSeenAt: at,
        tentative: hedged,
        legacy: true,
      });
    }
  }
  return out;
}

// The outline is distilled from the detail pool too: the best-supported
// details not already on the table as a new observation. Capped so a big pool
// can't balloon the consolidation prompt.
const DETAIL_CONSOLIDATION_OFFER = 12;

function detailCandidates(entry, now = Date.now()) {
  const obsTexts = (entry?.observations || []).map((o) => o.text);
  const fresh = detailsOf(entry, now).filter((d) =>
    !obsTexts.some((t) => t === d.text || tokenSimilarity(t, d.text) >= 0.6));
  return capByPriority(fresh, DETAIL_CONSOLIDATION_OFFER);
}

// Numbered sources the consolidation model may cite: live items as I1…, new
// observations as O1…. Stale items are left out entirely — not showing them is
// how they get dropped.
function collectConsolidationSources(entry, now = Date.now()) {
  const items = [];
  if (entry?.items) {
    for (const f of PROFILE_FIELDS) {
      for (const it of entry.items[f.key] || []) {
        if (!it?.text || isItemStale(it, now)) continue;
        items.push({ ...it, field: f.key });
      }
    }
  } else if (entry?.profile) {
    items.push(...legacySourceItems(entry));
  }
  const byId = new Map();
  items.forEach((it, i) => byId.set(`I${i + 1}`, { kind: "item", ...it }));
  (entry?.observations || []).forEach((o, i) => {
    byId.set(`O${i + 1}`, { kind: "obs", ...o, stable: isStableObservation(o) });
  });
  detailCandidates(entry, now).forEach((d, i) => {
    byId.set(`D${i + 1}`, { kind: "detail", ...d, stable: isStableEvidence(d.evidence) });
  });
  return byId;
}

function buildConsolidationTurns(entry, now = Date.now()) {
  const sources = collectConsolidationSources(entry, now);
  const parts = [];
  const labelOf = (key) => fieldByKeyOrLabel(key)?.label || key;

  const itemLines = [];
  const stableLines = [];
  const weakLines = [];
  const detailLines = [];
  for (const [id, src] of sources) {
    if (src.kind === "detail") {
      detailLines.push(`[${id}] ${src.text}（${describeObservationEvidence(src)}，最後出現 ${formatDay(src.lastSeenAt)}）`);
    } else if (src.kind === "item") {
      const support = src.legacy
        ? `舊版摘要轉入，無個別佐證${src.tentative ? "；原本就只是推測" : ""}`
        : `${new Set((src.evidence || []).map((e) => e?.messageId).filter(Boolean)).size} 則佐證，最後確認 ${formatDay(src.lastSeenAt)}`;
      itemLines.push(`[${id}] ${labelOf(src.field)}｜${src.text}（${support}）`);
    } else {
      const line = `[${id}] ${src.text}（信心 ${src.confidence}，${describeObservationEvidence(src)}）`;
      (src.stable ? stableLines : weakLines).push(line);
    }
  }

  if (itemLines.length > 0) {
    parts.push(`## 既有條目（舊印象——與新觀察矛盾時以新觀察為準）\n${itemLines.join("\n")}`);
  }
  parts.push(`## 暱稱（Discord 顯示名稱，可能含玩笑裝飾，僅供稱呼）\n${entry.name || "未知"}`);
  if (stableLines.length > 0) {
    parts.push(`## 新觀察：已達證據門檻\n${stableLines.join("\n")}`);
  }
  if (weakLines.length > 0) {
    parts.push(`## 新觀察：證據不足（寫進檔案會被標成「或許」）\n${weakLines.join("\n")}`);
  }
  if (detailLines.length > 0) {
    parts.push(`## 細節庫 D*（長期累積，挑真正有代表性的進大綱）\n${detailLines.join("\n")}`);
  }
  return [
    {
      role: "user",
      content: `請根據以下資料，輸出更新後的條列式人格檔案：\n\n${parts.join("\n\n")}`,
    },
  ];
}

function parseConsolidationResult(text) {
  if (!text) return null;
  const cleaned = text.replace(/^[^{]*/, "").replace(/[^}]*$/, "");
  try {
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed?.items)) return null;
    const items = parsed.items
      .filter((it) => it && typeof it.text === "string" && it.text.trim())
      .map((it) => ({
        field: typeof it.field === "string" ? it.field : "",
        text: it.text.trim(),
        from: Array.isArray(it.from) ? it.from.map((v) => String(v).trim().toUpperCase()) : [],
      }));
    return items.length > 0 ? items : null;
  } catch {
    console.warn(`[consolidate] failed to parse LLM output len=${text.length} tail=${JSON.stringify(text.slice(-60))}`);
    return null;
  }
}

function latestEvidenceAt(evidence) {
  const ats = (evidence || []).map((e) => e?.at).filter((v) => typeof v === "number");
  return ats.length > 0 ? Math.max(...ats) : null;
}

function earliestEvidenceAt(evidence) {
  const ats = (evidence || []).map((e) => e?.at).filter((v) => typeof v === "number");
  return ats.length > 0 ? Math.min(...ats) : null;
}

// Code-enforced provenance: an item survives only if it cites at least one
// real source. Its evidence is the union of what it cites; lastSeenAt only
// moves forward when a NEW observation backs it (carrying an old item forward
// verbatim does not re-confirm it — that's what lets impressions decay); and
// it is hedged as 或許 unless the pooled evidence clears the stability bar or
// it inherits from a source that already had. `schema` swaps in the guild
// profile's fields / stability bar; the provenance rules are the same.
const USER_ITEM_SCHEMA = {
  fields: PROFILE_FIELDS,
  fieldOf: fieldByKeyOrLabel,
  isStable: isStableEvidence,
  sanitize: sanitizeItems,
};

// Resolves the model's answer into items AND reports which offered
// observations made it into a surviving item (`cited`, by text) — the rest
// are carried to the next consolidation instead of silently discarded.
function selectConsolidatedItems(parsed, sources, now = Date.now(), schema = USER_ITEM_SCHEMA) {
  const offered = [...sources.values()].filter((s) => s.kind === "obs").map((s) => s.text);
  if (!Array.isArray(parsed)) return { items: null, offered, cited: [] };
  const out = {};
  for (const f of schema.fields) out[f.key] = [];

  for (const it of parsed) {
    const field = schema.fieldOf(it.field);
    if (!field) continue;
    const cited = [...new Set(it.from)].map((id) => sources.get(id)).filter(Boolean);
    if (cited.length === 0) continue;

    const evidence = mergeEvidenceNewest(...cited.map((c) => c.evidence || []));
    const obsCited = cited.filter((c) => c.kind === "obs");
    // Observations and details both carry real message evidence, so either
    // can re-confirm an item; re-citing an old item cannot.
    const evCited = cited.filter((c) => c.kind !== "item");
    const itemCited = cited.filter((c) => c.kind === "item");

    let lastSeenAt;
    if (evCited.length > 0) {
      lastSeenAt = Math.max(
        ...evCited.map((o) => latestEvidenceAt(o.evidence) ?? o.lastSeenAt ?? (typeof o.at === "number" ? o.at : now)),
      );
    } else {
      lastSeenAt = Math.max(...itemCited.map((c) => c.lastSeenAt ?? 0));
    }
    const firstCandidates = [
      ...itemCited.map((c) => c.firstAt),
      ...evCited.map((o) => earliestEvidenceAt(o.evidence) ?? o.firstAt ?? o.at),
    ].filter((v) => typeof v === "number");
    const firstAt = firstCandidates.length > 0 ? Math.min(...firstCandidates) : now;

    const sourceTentative = (c) => (c.kind === "item" ? Boolean(c.tentative) : !c.stable);
    const tentative = !schema.isStable(evidence) && cited.every(sourceTentative);

    out[field.key].push({
      text: it.text, evidence, firstAt, lastSeenAt, tentative,
      obsTexts: obsCited.map((o) => o.text),
    });
  }

  // Cap here (same rule sanitize applies) so we know which items — and so
  // which observations — actually survive.
  const cited = new Set();
  for (const f of schema.fields) {
    out[f.key] = capByPriority(out[f.key], f.max, schema.isStable);
    for (const it of out[f.key]) for (const t of it.obsTexts) cited.add(t);
  }

  const clean = schema.sanitize(out);
  const total = schema.fields.reduce((n, f) => n + clean[f.key].length, 0);
  return { items: total > 0 ? clean : null, offered, cited: [...cited] };
}

function resolveConsolidatedItems(parsed, sources, now = Date.now(), schema = USER_ITEM_SCHEMA) {
  return selectConsolidatedItems(parsed, sources, now, schema).items;
}

function describeConsumed(consumed) {
  if (!consumed) return "";
  return ` cited=${consumed.cited.length}/${consumed.offered.length} obs`;
}

// Single consolidation pass: build → call → resolve. Returns the items map (or
// null) plus `consumed` = { offered, cited } observation texts for
// setProfileItems. Shared with scripts/redistill-profiles.js.
async function runConsolidation(entry, runChain, extraTurns = []) {
  const now = Date.now();
  const sources = collectConsolidationSources(entry, now);
  const turns = [...buildConsolidationTurns(entry, now), ...extraTurns];
  let result = null;
  for (let attempt = 1; attempt <= CONSOLIDATE_ATTEMPTS; attempt++) {
    result = await runChain(turns, CONSOLIDATION_PERSONA, CONSOLIDATE_MAX_TOKENS);
    if (!result) return { result: null, items: null, consumed: null };
    const parsed = parseConsolidationResult(result.text);
    if (parsed) {
      const { items, offered, cited } = selectConsolidatedItems(parsed, sources, now);
      return { result, items, consumed: { offered, cited } };
    }
  }
  return { result, items: null, consumed: null };
}

function countItems(items) {
  return items ? PROFILE_FIELDS.reduce((n, f) => n + (items[f.key]?.length ?? 0), 0) : 0;
}

async function maybeConsolidateProfile(guildId, userId, runChain) {
  const version = memoryPrefs.revision(guildId);
  if (!guildId || !userId || !runChain) return;
  if (!shouldConsolidate(guildId, userId)) return;

  const key = `${guildId}:${userId}`;
  if (consolidateInFlight.has(key)) return;
  consolidateInFlight.add(key);

  try {
    const entry = getUserProfile(guildId, userId);
    if (!entry || (entry.observations?.length ?? 0) === 0) return;

    const { result, items, consumed } = await runConsolidation(entry, runChain);
    if (version !== memoryPrefs.revision(guildId)) return;
    if (!result) {
      console.warn("[consolidate] chain exhausted, skipping consolidation");
      return;
    }

    console.log(
      `[consolidate] user=${userId} provider=${result.provider.label} items=${countItems(items)} from=${entry.observations.length} obs${describeConsumed(consumed)}`,
    );

    if (items) {
      setProfileItems(guildId, userId, items, consumed);
    }
  } catch (err) {
    console.warn(`[consolidate] error: ${err.message}`);
  } finally {
    consolidateInFlight.delete(key);
  }
}

module.exports = {
  maybeConsolidateProfile,
  CONSOLIDATE_MAX_TOKENS,
  CONSOLIDATE_ATTEMPTS,
  formatDay,
  parseConsolidationResult,
  selectConsolidatedItems,
  describeConsumed,
  CONSOLIDATE_MIN_COUNT,
  CONSOLIDATE_MAX_TOTAL_CHARS,
  CONSOLIDATE_MIN_COUNT_TIME,
  CONSOLIDATE_TIME_THRESHOLD_MS,
  consolidateInFlight,
  shouldConsolidate,
  collectConsolidationSources,
  buildConsolidationTurns,
  resolveConsolidatedItems,
  runConsolidation,
  countItems,
};
