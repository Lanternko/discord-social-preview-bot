const { isStableEvidence } = require("../../user-profile-store");
const { EXTRACT_MAX_OBSERVATIONS } = require("./prompts");

// Old records predate the source field: a recorded assistant reply means the
// user talked to 西寶 directly, an empty one means a passively scooped
// group-context line.
function pendingSource(p) {
  if (p?.source === "passive" || p?.source === "direct") return p.source;
  return p?.assistantText ? "direct" : "passive";
}

function parseEvidenceIndices(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const v of value) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function parseExtractionResult(text) {
  if (!text) return [];
  const cleaned = text.replace(/^[^{]*/, "").replace(/[^}]*$/, "");
  try {
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed?.observations)) return [];
    return parsed.observations
      .filter((o) => o?.text && typeof o.text === "string")
      .slice(0, EXTRACT_MAX_OBSERVATIONS)
      .map((o) => ({
        text: o.text.slice(0, 120),
        confidence: o.confidence,
        evidence: parseEvidenceIndices(o.evidence),
      }));
  } catch {
    console.warn("[observation-extractor] failed to parse LLM output");
    return [];
  }
}

// Confidence is code-enforced, not LLM-trusted: resolve the model's evidence
// indices to real {messageId, at, source} records, then cap confidence by
// what the evidence actually supports. Passive-only evidence can never carry
// a high-confidence trait on its own.
const EVIDENCE_CAP_NO_MESSAGE = 0.3;
const EVIDENCE_CAP_SINGLE_MESSAGE = 0.4;
const EVIDENCE_CAP_PASSIVE_ONLY = 0.5;

function attachEvidence(observations, pending) {
  return observations.map((o) => {
    const evidence = [];
    const seen = new Set();
    for (const idx of o.evidence || []) {
      const p = pending[idx - 1];
      if (!p?.messageId || seen.has(p.messageId)) continue;
      seen.add(p.messageId);
      evidence.push({
        messageId: p.messageId,
        at: typeof p.at === "number" ? p.at : null,
        source: pendingSource(p),
      });
    }
    let confidence =
      typeof o.confidence === "number" && Number.isFinite(o.confidence)
        ? o.confidence
        : 0.5;
    if (evidence.length === 0) {
      confidence = Math.min(confidence, EVIDENCE_CAP_NO_MESSAGE);
    } else if (evidence.length === 1) {
      confidence = Math.min(confidence, EVIDENCE_CAP_SINGLE_MESSAGE);
    }
    if (evidence.length > 0 && evidence.every((e) => e.source === "passive")) {
      confidence = Math.min(confidence, EVIDENCE_CAP_PASSIVE_ONLY);
    }
    return { ...o, confidence, evidence };
  });
}

// Stability bar lives in the store (items share it); see isStableEvidence.
function isStableObservation(obs) {
  return isStableEvidence(obs?.evidence);
}

function describeObservationEvidence(obs) {
  const evidence = Array.isArray(obs?.evidence) ? obs.evidence : [];
  const ids = new Set(evidence.map((e) => e?.messageId).filter(Boolean));
  if (ids.size === 0) return "無訊息佐證";
  return `${ids.size} 則訊息佐證`;
}

module.exports = {
  pendingSource,
  parseExtractionResult,
  attachEvidence,
  isStableObservation,
  describeObservationEvidence,
  EVIDENCE_CAP_NO_MESSAGE,
  EVIDENCE_CAP_SINGLE_MESSAGE,
  parseEvidenceIndices,
};
