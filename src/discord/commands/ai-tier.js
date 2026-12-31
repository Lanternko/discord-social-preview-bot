const { MessageFlags, PermissionsBitField } = require("discord.js");
const { setGuildTier, isValidTier } = require("../../tier-store");
const { TIERS, TIER_UI_LABELS, TIER_REQUIRES_KEY, getEffectiveTier, getTierModel, tierStatusLines } = require("../../tier-config");
const { hasGuildApiKey, setGuildApiKey, removeGuildApiKey, isGuildKeyUsable } = require("../../ai/guild-key-store");
const { DEEPSEEK_PREMIUM_GUILD_IDS, AI_FREE_DAILY_LIMIT } = require("../../config");

function getTierContextLabel(tierConfig) {
  if (!tierConfig.groupContextCount) return "不讀群組脈絡";
  return `會讀同頻道近 10 分鐘內最多 ${tierConfig.groupContextCount} 則對話（含西寶的回覆）`;
}

function buildTierDetailLines(guildId) {
  const tierConfig = TIERS[getEffectiveTier(guildId)];
  return [
    ...tierStatusLines(guildId),
    `一般聊天：最多 ${tierConfig.sentenceMax} 句、${tierConfig.maxReplyChars} 字`,
    `短期記憶：每頻道最近 ${tierConfig.memoryMaxTurns} 輪，30 分鐘沒聊天會清空`,
    `群組脈絡：${getTierContextLabel(tierConfig)}`,
  ];
}

function buildTierOptionLine(tierKey, current, hasKey, isWhitelisted) {
  const tierConfig = TIERS[tierKey];
  const marker = tierKey === current ? "（目前）" : "";
  const lock = TIER_REQUIRES_KEY[tierKey] && !hasKey && !isWhitelisted ? " 🔒" : "";
  const keyRequirement = hasKey ? "使用自備金鑰" : isWhitelisted ? "白名單"
    : TIER_REQUIRES_KEY[tierKey] ? "需金鑰" : `${AI_FREE_DAILY_LIMIT}/天免費`;
  return [
    `**${TIER_UI_LABELS[tierKey]}**${marker}${lock} — \`${getTierModel(tierKey)}\`，最多 ${tierConfig.sentenceMax} 句`,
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
    const current = getEffectiveTier(guildId);
    const hasKey = isGuildKeyUsable(guildId);
    const isWhitelisted = DEEPSEEK_PREMIUM_GUILD_IDS.includes(guildId);
    const lines = buildTierDetailLines(guildId);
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
    await interaction.reply({
      content: [
        `已選擇 **${TIER_UI_LABELS[level]}** 方案。`,
        ...buildTierDetailLines(guildId),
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
    await interaction.reply({
      content: tierStatusLines(guildId).join("\n"),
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
        content: ["已儲存 API 金鑰。用 `/ai-tier` 選擇方案。", ...tierStatusLines(guildId)].join("\n"),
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
        content: ["已移除 API 金鑰。", ...tierStatusLines(guildId)].join("\n"),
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
