const { MessageFlags, PermissionsBitField } = require("discord.js");
const { getGuildTier, setGuildTier, isValidTier } = require("../../tier-store");
const { TIERS, TIER_UI_LABELS, TIER_REQUIRES_KEY, getEffectiveTier } = require("../../tier-config");
const { hasGuildApiKey, setGuildApiKey, removeGuildApiKey, getGuildKeyRejection } = require("../../ai/guild-key-store");
const { getUsage } = require("../../ai/rate-limiter");
const {
  DEEPSEEK_MODEL,
  DEEPSEEK_MODEL_FREE,
  DEEPSEEK_PREMIUM_GUILD_IDS,
  AI_FREE_DAILY_LIMIT,
} = require("../../config");

function getTierModelLabel(tierKey) {
  if (tierKey === "brief") return `\`${DEEPSEEK_MODEL_FREE}\`（flash）`;
  return `\`${DEEPSEEK_MODEL}\`（pro）`;
}

function getTierContextLabel(tierConfig) {
  if (!tierConfig.groupContextCount) return "不讀群組脈絡";
  return `會讀同頻道近 10 分鐘內最多 ${tierConfig.groupContextCount} 則對話（含西寶的回覆）`;
}

function getTierQuotaLine(tierKey, { hasKey, isWhitelisted, usage }) {
  if (TIER_REQUIRES_KEY[tierKey]) {
    if (hasKey) return "額度：無限制（使用本伺服器自訂 DeepSeek API 金鑰）";
    if (isWhitelisted) return "額度：無限制（白名單使用維護者金鑰）";
    return "額度：需要先用 `/ai-key set` 設定 DeepSeek API 金鑰";
  }

  if (hasKey) {
    return "額度：無限制（已有自訂金鑰；入門仍使用 flash 模型）";
  }
  if (isWhitelisted) {
    return "額度：無限制（白名單；入門仍使用 flash 模型）";
  }
  return `每日免費額度：${usage?.count ?? 0} / ${AI_FREE_DAILY_LIMIT}（用完後西寶今天先休息，台北時間 0 點重置）`;
}

function buildTierDetailLines(tierKey, status) {
  const tierConfig = TIERS[tierKey];
  return [
    `模型：${getTierModelLabel(tierKey)}`,
    `回覆：${tierConfig.sentenceMin}~${tierConfig.sentenceMax} 句，最多 ${tierConfig.maxReplyChars} 字`,
    `短期記憶：每頻道最近 ${tierConfig.memoryMaxTurns} 輪，30 分鐘沒聊天會清空`,
    `群組脈絡：${getTierContextLabel(tierConfig)}`,
    getTierQuotaLine(tierKey, status),
  ];
}

function buildTierOptionLine(tierKey, current, hasKey, isWhitelisted) {
  const tierConfig = TIERS[tierKey];
  const marker = tierKey === current ? "（目前）" : "";
  const lock = TIER_REQUIRES_KEY[tierKey] && !hasKey && !isWhitelisted ? " 🔒" : "";
  const keyRequirement = TIER_REQUIRES_KEY[tierKey] ? "需金鑰" : `${AI_FREE_DAILY_LIMIT}/天免費`;
  return [
    `**${TIER_UI_LABELS[tierKey]}**${marker}${lock} — ${getTierModelLabel(tierKey)}，${tierConfig.sentenceMin}~${tierConfig.sentenceMax} 句`,
    `　記憶 ${tierConfig.memoryMaxTurns} 輪；${getTierContextLabel(tierConfig)}；${keyRequirement}`,
  ];
}

async function handleTierCommand(interaction) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "這個指令只能在伺服器裡使用。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const level = interaction.options.getString("level");
  const guildId = interaction.guildId;

  if (!level) {
    const current = getGuildTier(guildId);
    const hasKey = hasGuildApiKey(guildId);
    const isWhitelisted = DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId);
    const usage = getUsage(guildId);

    const status = { hasKey, isWhitelisted, usage };
    const lines = [
      `**目前方案：${TIER_UI_LABELS[current]}**`,
      ...buildTierDetailLines(current, status),
    ];
    const effective = getEffectiveTier(guildId);
    if (effective !== current) {
      lines.push(describeKeyRejection(guildId, effective));
    }
    lines.push("");
    lines.push("**方案差異：**");
    for (const key of Object.keys(TIER_UI_LABELS)) {
      lines.push(...buildTierOptionLine(key, current, hasKey, isWhitelisted));
    }
    if (!hasKey && !isWhitelisted) {
      lines.push("");
      lines.push("🔒 = 需先用 `/ai-key set` 設定 DeepSeek API 金鑰");
    }
    lines.push("");
    lines.push("所有成員都能查看；切換方案需要「管理伺服器」權限。");
    await interaction.reply({
      content: lines.join("\n"),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!isValidTier(level)) {
    await interaction.reply({
      content: `未知的方案：${level}`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const member = interaction.member;
  const canManageGuild = member?.permissions?.has?.(
    PermissionsBitField.Flags.ManageGuild,
  );
  if (!canManageGuild) {
    await interaction.reply({
      content: "需要「管理伺服器」權限才能切換方案。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (TIER_REQUIRES_KEY[level] && !hasGuildApiKey(guildId) && !DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId)) {
    await interaction.reply({
      content: `**${TIER_UI_LABELS[level]}**方案需要 DeepSeek API 金鑰。\n請先使用 \`/ai-key set\` 設定金鑰後再切換。`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    setGuildTier(guildId, level);
    console.log(`[tier] guild=${guildId} set tier=${level} by user=${interaction.user.id}`);
    const status = {
      hasKey: hasGuildApiKey(guildId),
      isWhitelisted: DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId),
      usage: getUsage(guildId),
    };
    await interaction.reply({
      content: [
        `已切換為 **${TIER_UI_LABELS[level]}** 方案。`,
        ...buildTierDetailLines(level, status),
        "",
        "這個設定已儲存，重啟後仍會保留。",
      ].join("\n"),
      flags: MessageFlags.Ephemeral,
    });
  } catch (err) {
    console.warn(`[tier] setGuildTier failed: ${err.message}`);
    await interaction.reply({
      content: "切換失敗，請稍後再試。",
      flags: MessageFlags.Ephemeral,
    });
  }
}

function describeKeyRejection(guildId, effectiveTier) {
  const rejection = getGuildKeyRejection(guildId);
  const reason = rejection?.status === 402 ? "餘額不足（HTTP 402）"
    : rejection?.status ? `金鑰無效（HTTP ${rejection.status}）`
    : "金鑰無效或餘額不足";
  return `⚠️ DeepSeek 拒絕了這個伺服器的金鑰：${reason}。目前以**${TIER_UI_LABELS[effectiveTier]}**運作（每天 ${AI_FREE_DAILY_LIMIT} 次）；用 \`/ai-key set\` 換新金鑰立即恢復，儲值的話約 6 小時內會自動重試。`;
}

async function handleAiKeyCommand(interaction) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "這個指令只能在伺服器裡使用。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId;

  if (sub === "status") {
    const hasKey = hasGuildApiKey(guildId);
    const isWhitelisted = DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId);
    const isPremium = hasKey || isWhitelisted;

    const lines = ["**AI 方案狀態**"];
    if (hasKey && getGuildKeyRejection(guildId)) {
      lines.push("方案：進階（自訂金鑰）");
      lines.push(describeKeyRejection(guildId, getEffectiveTier(guildId)));
    } else if (hasKey) {
      lines.push("方案：進階（自訂金鑰）");
      lines.push(`模型：\`${DEEPSEEK_MODEL}\``);
      lines.push("額度：無限制");
    } else if (isWhitelisted) {
      lines.push("方案：進階（白名單）");
      lines.push(`模型：\`${DEEPSEEK_MODEL}\``);
      lines.push("額度：無限制");
    } else {
      const usage = getUsage(guildId);
      lines.push("方案：免費");
      lines.push(`模型：\`${DEEPSEEK_MODEL_FREE}\`（超過額度後使用備用模型）`);
      lines.push(`今日用量：${usage?.count ?? 0} / ${AI_FREE_DAILY_LIMIT}`);
    }
    await interaction.reply({
      content: lines.join("\n"),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const canManageGuild = interaction.member?.permissions?.has?.(
    PermissionsBitField.Flags.ManageGuild,
  );
  if (!canManageGuild) {
    await interaction.reply({
      content: "需要「管理伺服器」權限才能設定或移除 API 金鑰。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (sub === "set") {
    const key = interaction.options.getString("key");
    if (!key || !key.startsWith("sk-")) {
      await interaction.reply({
        content: "金鑰格式不正確，DeepSeek API 金鑰應以 `sk-` 開頭。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      setGuildApiKey(guildId, key);
      console.log(`[ai-key] guild=${guildId} set by user=${interaction.user.id}`);
      await interaction.reply({
        content: `已設定 API 金鑰，本伺服器已升級為進階方案。\n模型：\`${DEEPSEEK_MODEL}\`\n額度：無限制`,
        flags: MessageFlags.Ephemeral,
      });
    } catch (err) {
      console.warn(`[ai-key] setGuildApiKey failed: ${err.message}`);
      await interaction.reply({
        content: "設定失敗，請稍後再試。",
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (sub === "remove") {
    const removed = removeGuildApiKey(guildId);
    if (removed) {
      console.log(`[ai-key] guild=${guildId} removed by user=${interaction.user.id}`);
      await interaction.reply({
        content: `已移除 API 金鑰，本伺服器已回到免費方案。\n模型：\`${DEEPSEEK_MODEL_FREE}\`\n每日額度：${AI_FREE_DAILY_LIMIT} 次`,
        flags: MessageFlags.Ephemeral,
      });
    } else {
      await interaction.reply({
        content: "本伺服器沒有設定過 API 金鑰。",
        flags: MessageFlags.Ephemeral,
      });
    }
  }
}

module.exports = { handleTierCommand, handleAiKeyCommand };
