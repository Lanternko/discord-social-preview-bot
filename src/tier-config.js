const {
  AI_PERSONA, DEEPSEEK_PREMIUM_GUILD_IDS, DEEPSEEK_MODEL, DEEPSEEK_MODEL_FREE,
  AI_FREE_DAILY_LIMIT, AI_OWNER_DAILY_LIMIT,
} = require("./config");
const { getGuildTier } = require("./tier-store");
const { isGuildKeyUsable, getGuildKeyRejection } = require("./ai/guild-key-store");
const { getUsage } = require("./ai/rate-limiter");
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

function getTierModel(tierKey) {
  return TIER_REQUIRES_KEY[tierKey] ? DEEPSEEK_MODEL : DEEPSEEK_MODEL_FREE;
}

// Use the same view for slash commands and the live help prompt. The
// configured text model is not a guarantee of which provider wins a retry.
function tierStatusLines(guildId) {
  const chosen = getGuildTier(guildId);
  const tier = getEffectiveTier(guildId);
  const saved = chosen === tier ? "" : `（已選${TIER_UI_LABELS[chosen]}，目前缺少可用金鑰）`;
  const lines = [
    `目前方案：${TIER_UI_LABELS[tier]}${saved}`,
    `DeepSeek 文字模型設定：\`${getTierModel(tier)}\``,
  ];
  if (isGuildKeyUsable(guildId)) {
    lines.push("使用本伺服器的 DeepSeek 金鑰，不受每日免費額度限制，費用由金鑰持有人負擔。");
    return lines;
  }
  const rejection = getGuildKeyRejection(guildId);
  if (rejection) {
    const reason = rejection.status === 402 ? "餘額不足" : "金鑰無效";
    lines.push(`⚠️ DeepSeek 拒絕了本伺服器的金鑰（${reason}）。管理員可用 \`/ai-key set\` 換新，原金鑰約 6 小時後可再試。`);
  }
  if (DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId)) {
    lines.push("白名單使用維護者金鑰，免計伺服器每日額度。");
  } else {
    lines.push(`本伺服器今日免費用量：${getUsage(guildId)?.count ?? 0} / ${AI_FREE_DAILY_LIMIT}。`);
  }
  if (AI_OWNER_DAILY_LIMIT > 0) lines.push("另有全站共用的每日上限。");
  lines.push("額度用完時暫停 AI 回覆，台北時間每天 0 點重置。");
  return lines;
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
  getTierModel,
  tierStatusLines,
  TIER_REQUIRES_KEY,
  buildPersonaFromTemplate,
  getEffectiveTier,
  getTierConfig,
};
