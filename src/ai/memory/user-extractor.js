const memoryPrefs = require("../../memory-preferences");
const { getUserProfile, getPendingInteractions, clearPending, appendObservations } = require("../../user-profile-store");
const { runGate, gateSkips, formatGate } = require("../decisions");
const { USER_TRAIT_GATE_QUESTION, EXTRACTION_PERSONA } = require("./prompts");
const { pendingSource, parseExtractionResult, attachEvidence } = require("./evidence");
const { maybeConsolidateProfile } = require("./consolidation");

const EXTRACT_MIN_COUNT = 5;
const EXTRACT_MIN_COUNT_TIME = 2;
const EXTRACT_MAX_TOTAL_CHARS = 2000;
const EXTRACT_TIME_THRESHOLD_MS = 30 * 60 * 1000;
const EXTRACT_MAX_TOKENS = 300;
const extractInFlight = new Set();

function shouldExtract(guildId, userId) {
  const entry = getUserProfile(guildId, userId);
  const pending = entry?.pendingInteractions ?? [];
  if (pending.length === 0) return false;

  if (pending.length >= EXTRACT_MIN_COUNT) return true;

  const totalChars = pending.reduce(
    (sum, p) => sum + (p.userText?.length ?? 0) + (p.assistantText?.length ?? 0),
    0,
  );
  if (totalChars >= EXTRACT_MAX_TOTAL_CHARS) return true;

  if (pending.length >= EXTRACT_MIN_COUNT_TIME) {
    const last = entry.lastExtractedAt ?? 0;
    if (Date.now() - last >= EXTRACT_TIME_THRESHOLD_MS) return true;
  }

  return false;
}

function buildExtractionTurns(pending) {
  const lines = pending.map((p, i) => {
    const n = i + 1;
    if (pendingSource(p) === "passive") {
      return `#${n}【旁聽片段】${p.userText || "（空）"}`;
    }
    return `#${n}【直接互動】使用者：${p.userText || "（空）"}\n西寶：${p.assistantText || "（空）"}`;
  });
  return [
    {
      role: "user",
      content: `以下是最近的對話紀錄（逐條編號），請從中提取使用者的穩定人格特徵，並在 evidence 附上依據的編號：\n\n${lines.join("\n\n")}`,
    },
  ];
}

async function maybeExtractObservations(guildId, userId, displayName, runChain, deps = null) {
  const version = memoryPrefs.revision(guildId);
  if (!guildId || !userId || !runChain) return;
  if (!shouldExtract(guildId, userId)) return;

  const key = `${guildId}:${userId}`;
  if (extractInFlight.has(key)) return;
  extractInFlight.add(key);

  try {
    const pending = getPendingInteractions(guildId, userId);
    if (pending.length === 0) return;

    const turns = buildExtractionTurns(pending);
    const gate = await runGate("user_trait", USER_TRAIT_GATE_QUESTION, turns[0].content, deps?.gate);
    if (version !== memoryPrefs.revision(guildId)) return;
    if (gateSkips(gate)) {
      console.log(`[observation-extractor] user=${userId} llm=skipped from=${pending.length} pending${formatGate(gate)}`);
      clearPending(guildId, userId);
      return;
    }
    const result = await runChain(
      turns,
      EXTRACTION_PERSONA,
      EXTRACT_MAX_TOKENS,
    );
    if (version !== memoryPrefs.revision(guildId)) return;

    if (!result) {
      console.warn("[observation-extractor] chain exhausted, skipping extraction");
      return;
    }

    const observations = attachEvidence(parseExtractionResult(result.text), pending);
    console.log(
      `[observation-extractor] user=${userId} provider=${result.provider.label} extracted=${observations.length} from=${pending.length} pending evidence=${observations.map((o) => o.evidence.length).join(",") || "-"}${formatGate(gate)}`,
    );

    if (observations.length > 0) {
      appendObservations(guildId, userId, displayName, observations);
    }
    clearPending(guildId, userId);

    maybeConsolidateProfile(guildId, userId, runChain).catch(() => {});
  } catch (err) {
    console.warn(`[observation-extractor] error: ${err.message}`);
  } finally {
    extractInFlight.delete(key);
  }
}

module.exports = {
  EXTRACT_MAX_TOKENS,
  EXTRACT_MIN_COUNT,
  maybeExtractObservations,
  EXTRACT_MIN_COUNT_TIME,
  EXTRACT_MAX_TOTAL_CHARS,
  EXTRACT_TIME_THRESHOLD_MS,
  extractInFlight,
  shouldExtract,
  buildExtractionTurns,
};
