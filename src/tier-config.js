const { AI_PERSONA, DEEPSEEK_PREMIUM_GUILD_IDS } = require("./config");
const { getGuildTier } = require("./tier-store");
const { isGuildKeyUsable } = require("./ai/guild-key-store");
const { getGuildLanguage } = require("./language-store");
const {
  DEFAULT_LANGUAGE,
  languageSpec,
  buildLanguagePersonaBlock,
} = require("./reply-language");

// Hardcoded tier metadata. Numbers aligned in todo.md under 西寶 AI 分級.
// Internal keys are English (brief/standard/detailed); Discord UI shows 入門/標準/精細.
const TIERS = {
  brief: {
    tier: "brief",
    memoryMaxTurns: 8,
    maxReplyChars: 300,
    maxTokens: 180,
    sentenceMin: 1,
    sentenceMax: 4,
    groupContext: "recent_messages",
    groupContextCount: 8,
    learnGroupContext: false,
    vision: false,
  },
  standard: {
    tier: "standard",
    memoryMaxTurns: 40,
    maxReplyChars: 1200,
    maxTokens: 900,
    sentenceMin: 2,
    sentenceMax: 8,
    groupContext: "recent_messages",
    groupContextCount: 15,
    learnGroupContext: true,
    vision: false,
  },
  detailed: {
    tier: "detailed",
    memoryMaxTurns: 60,
    maxReplyChars: 2000,
    maxTokens: 1200,
    sentenceMin: 3,
    sentenceMax: 15,
    groupContext: "recent_messages",
    groupContextCount: 15,
    learnGroupContext: true,
    vision: true,
  },
};

const TIER_UI_LABELS = {
  brief: "入門",
  standard: "標準",
  detailed: "精細",
};

const TIER_DESCRIPTIONS = {
  brief: "flash 模型，1~4 句快速回覆",
  standard: "pro 模型，2~8 句一般聊天",
  detailed: "pro 模型，3~15 句詳細回答 + 群組上下文",
};

const TIER_REQUIRES_KEY = {
  brief: false,
  standard: true,
  detailed: true,
};

// Substitutes every placeholder the persona template understands. Unknown
// placeholders pass through unchanged — caller-provided `AI_PERSONA` overrides
// may or may not use them. The language block is appended rather than
// templated so a custom persona without {LANGUAGE} still switches language.
function buildPersonaFromTemplate(template, tier, language = DEFAULT_LANGUAGE) {
  const replacements = {
    "{LANGUAGE}": languageSpec(language).promptName,
    "{SENTENCE_MIN}": tier.sentenceMin,
    "{SENTENCE_MAX}": tier.sentenceMax,
  };
  // Custom pre-v7 templates still use the retired category placeholders.
  if (/\{[ABE]_/.test(template)) {
    const limits = {
      brief: [2, 3, 3, 4, 1, 2],
      standard: [3, 5, 6, 8, 2, 3],
      detailed: [5, 8, 10, 15, 3, 5],
    }[tier.tier];
    if (limits) {
      ["A_MIN", "A_MAX", "A_PLUS_MIN", "A_PLUS_MAX", "B_MIN", "B_MAX"].forEach((key, i) => {
        replacements["{" + key + "}"] = limits[i];
      });
      replacements["{E_MAX}"] = tier.sentenceMax;
    }
  }
  let out = template;
  for (const [key, value] of Object.entries(replacements)) {
    out = out.split(key).join(String(value));
  }
  return out + buildLanguagePersonaBlock(language);
}

// The stored tier is what the guild chose; the effective tier is what it can
// pay for right now. A paid tier whose key DeepSeek rejects runs as 入門 until
// the key works again — the stored choice is left alone so it comes back by
// itself, with no admin having to re-run /ai-tier.
function getEffectiveTier(guildId) {
  const tierKey = getGuildTier(guildId);
  if (!TIER_REQUIRES_KEY[tierKey]) return tierKey;
  if (DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId)) return tierKey;
  return isGuildKeyUsable(guildId) ? tierKey : "brief";
}

function getTierConfig(guildId) {
  const chosen = getGuildTier(guildId);
  const tierKey = getEffectiveTier(guildId);
  const base = TIERS[tierKey];
  return {
    ...base,
    ...(tierKey !== chosen ? { demotedFrom: chosen } : {}),
    label: TIER_UI_LABELS[tierKey],
    persona: buildPersonaFromTemplate(AI_PERSONA, base, getGuildLanguage(guildId)),
  };
}

module.exports = {
  TIERS,
  TIER_UI_LABELS,
  TIER_DESCRIPTIONS,
  TIER_REQUIRES_KEY,
  buildPersonaFromTemplate,
  getEffectiveTier,
  getTierConfig,
};
