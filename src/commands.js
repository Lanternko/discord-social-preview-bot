const memoryPrefs = require("./memory-preferences");
const { MessageFlags, PermissionsBitField, ChannelType } = require("discord.js");
const { isAuthorizedToDelete } = require("./reaction-delete");
const { getGuildTier, setGuildTier, isValidTier } = require("./tier-store");
const { getGuildLanguage, setGuildLanguage } = require("./language-store");
const {
  getGuildAiChatMode,
  setGuildAiChatMode,
  isValidAiChatMode,
} = require("./ai-chat-store");
const { isRepostPoliceOn, setRepostPolice } = require("./repost-store");
const {
  LANGUAGES,
  VALID_LANGUAGES,
  isValidLanguage,
} = require("./reply-language");
const {
  TIERS,
  TIER_UI_LABELS,
  TIER_REQUIRES_KEY,
  getEffectiveTier,
} = require("./tier-config");
const {
  getGuildSchedules,
  getScheduleById,
  addSchedule,
  removeSchedule,
} = require("./schedule-store");
const {
  getUserProfile,
  PROFILE_FIELDS,
  isAliasConfirmed,
  isItemStale,
  detailsOf,
} = require("./user-profile-store");
const {
  getGuildProfile,
  guildProfileTextOf,
} = require("./guild-profile-store");
const { eraseUserData, describeErasure } = require("./data-erasure");
const {
  TASK_TYPES,
  VALID_TASK_TYPES,
  registerJob,
  unregisterJob,
} = require("./scheduler");
const {
  hasGuildApiKey,
  setGuildApiKey,
  removeGuildApiKey,
  getGuildKeyRejection,
} = require("./ai/guild-key-store");
const { getUsage } = require("./ai/rate-limiter");
const { handleVoiceCommand } = require("./voice-reply");
const {
  isStableObservation,
  describeObservationEvidence,
} = require("./ai/observation-extractor");
const {
  DEEPSEEK_MODEL,
  DEEPSEEK_MODEL_FREE,
  DEEPSEEK_PREMIUM_GUILD_IDS,
  AI_FREE_DAILY_LIMIT,
  VOICE_ENABLED,
} = require("./config");

const SERVER_COUNT_COMMAND = {
  name: "servers",
  description: "顯示目前機器人加入的伺服器數量",
};

const HELP_COMMAND = {
  name: "help",
  description: "認識西寶的功能、指令與伺服器設定方式",
};

const TIER_COMMAND = {
  name: "ai-tier",
  description: "查看或切換西寶的 AI 方案（切換需管理伺服器權限）",
  options: [
    {
      name: "level",
      description: "要切換的方案（不填則顯示目前設定）",
      type: 3, // STRING
      required: false,
      choices: [
        { name: "入門 — flash，1~4 句", value: "brief" },
        { name: "標準 — pro，2~8 句（需 API 金鑰）", value: "standard" },
        { name: "精細 — pro，3~15 句（需 API 金鑰）", value: "detailed" },
      ],
    },
  ],
};

const LANGUAGE_COMMAND = {
  name: "language",
  description: "查看或切換西寶回覆用的語言（切換需管理伺服器權限）",
  options: [
    {
      name: "language",
      description: "要切換的語言（不填則顯示目前設定）",
      type: 3, // STRING
      required: false,
      choices: VALID_LANGUAGES.map((code) => ({
        name: LANGUAGES[code].label,
        value: code,
      })),
    },
  ],
};

const AI_CHAT_MODE_LABELS = {
  all: "開啟 — 回覆西寶的訊息、@everyone 也會叫她聊天",
  direct: "關閉 — 只有直接 @西寶 才會回",
};

const AI_CHAT_COMMAND = {
  name: "ai-chat",
  description: "查看或切換什麼情況會叫出西寶聊天（切換需管理伺服器權限）",
  options: [
    {
      name: "mode",
      description: "要切換的模式（不填則顯示目前設定）",
      type: 3, // STRING
      required: false,
      choices: Object.entries(AI_CHAT_MODE_LABELS).map(([value, name]) => ({
        name,
        value,
      })),
    },
  ],
};

const REPOST_POLICE_COMMAND = {
  name: "repost-police",
  description: "查看或切換海巡警察：抓 7 天內重複貼的貼文（切換需管理伺服器權限）",
  options: [
    {
      name: "mode",
      description: "開啟或關閉（不填則顯示目前設定）",
      type: 3, // STRING
      required: false,
      choices: [
        { name: "開啟", value: "on" },
        { name: "關閉（並刪除已記下的連結）", value: "off" },
      ],
    },
  ],
};

const SCHEDULE_COMMAND = {
  name: "schedule",
  description: "管理西寶的定時任務（新增 / 列出 / 刪除）",
  options: [
    {
      name: "add",
      description: "新增定時任務",
      type: 1, // SUB_COMMAND
      options: [
        {
          name: "channel",
          description: "要發送的頻道",
          type: 7, // CHANNEL
          required: true,
          channel_types: [ChannelType.GuildText],
        },
        {
          name: "time",
          description: "每天執行時間（24小時制，如 23:00）",
          type: 3, // STRING
          required: true,
        },
        {
          name: "task",
          description: "任務類型",
          type: 3, // STRING
          required: true,
          choices: VALID_TASK_TYPES.map((key) => ({
            name: TASK_TYPES[key].label,
            value: key,
          })),
        },
      ],
    },
    {
      name: "list",
      description: "列出這個伺服器的所有定時任務",
      type: 1, // SUB_COMMAND
    },
    {
      name: "remove",
      description: "刪除定時任務",
      type: 1, // SUB_COMMAND
      options: [
        {
          name: "id",
          description: "要刪除的任務 ID（用 /schedule list 查看）",
          type: 3, // STRING
          required: true,
        },
      ],
    },
  ],
};

const { controls, handleControl } = require("./memory-commands");
const MEMORY_COMMAND = {
  name: "memory",
  description: "管理西寶的記憶、搜尋問答與記錄共同事件",
  options: [
    ...controls,
    {
      name: "show",
      description: "查看西寶對你的記憶",
      type: 1, // SUB_COMMAND
    },
    {
      name: "forget-me",
      description: "刪除西寶對你的記憶、對話紀錄、活躍度統計與重複貼文紀錄",
      type: 1, // SUB_COMMAND
    },
    {
      name: "forget-user",
      description: "刪除西寶對指定使用者的記憶（需管理伺服器權限）",
      type: 1, // SUB_COMMAND
      options: [
        {
          name: "user",
          description: "要刪除記憶的使用者",
          type: 6, // USER
          required: true,
        },
      ],
    },
    {
      name: "guild",
      description: "查看西寶對這個群的記憶",
      type: 1, // SUB_COMMAND
    },
  ],
};

const AI_KEY_COMMAND = {
  name: "ai-key",
  description: "管理這個伺服器的 AI API 金鑰",
  options: [
    {
      name: "status",
      description: "查看目前的 AI 方案狀態",
      type: 1, // SUB_COMMAND
    },
    {
      name: "set",
      description: "設定 DeepSeek API 金鑰（解鎖進階模型 + 無限額度）",
      type: 1, // SUB_COMMAND
      options: [
        {
          name: "key",
          description: "你的 DeepSeek API 金鑰",
          type: 3, // STRING
          required: true,
        },
      ],
    },
    {
      name: "remove",
      description: "移除已設定的 API 金鑰",
      type: 1, // SUB_COMMAND
    },
  ],
};

// Message context menu command (Apps > 刪除西寶訊息) — same authorization as
// the 🗑️ reaction (poster / ManageMessages mod / bot owner), for people who
// reach for a menu instead of a reaction. type 3 = MESSAGE context menu;
// description MUST be "" (API rejects non-empty for context menu commands,
// and commandSpecMatches needs it present to diff stably).
const DELETE_MESSAGE_COMMAND = {
  name: "刪除西寶訊息",
  description: "",
  type: 3,
};

const VOICE_COMMAND = {
  name: "voice",
  description: "讓西寶用語音回答（不影響原本的文字回覆）",
  options: [
    {
      name: "message",
      description: "想對西寶說的話",
      type: 3, // STRING
      required: true,
      max_length: 500,
    },
  ],
};

// Returns true when the registered command matches the expected spec on the
// fields we care about. Memory controls must also reach existing installations.
function commandSpecMatches(existing, expected) {
  if (existing.description !== expected.description) return false;

  if (expected.name === MEMORY_COMMAND.name) {
    const shape = options => (options || []).map(o => [o.name, o.type, !!o.required, shape(o.options)]);
    if (JSON.stringify(shape(existing.options)) !== JSON.stringify(shape(expected.options))) return false;
  }
  const expectedDmpRaw = expected.defaultMemberPermissions;
  const hasExpectedDmp =
    expectedDmpRaw !== undefined && expectedDmpRaw !== null;
  const hasExistingDmp =
    existing.defaultMemberPermissions !== null &&
    existing.defaultMemberPermissions !== undefined;
  if (hasExpectedDmp !== hasExistingDmp) return false;
  if (
    hasExpectedDmp &&
    !existing.defaultMemberPermissions.equals(BigInt(expectedDmpRaw))
  ) {
    return false;
  }

  return true;
}

async function ensureApplicationCommands(client) {
  const expectedCommands = [
    HELP_COMMAND,
    SERVER_COUNT_COMMAND,
    TIER_COMMAND,
    LANGUAGE_COMMAND,
    AI_CHAT_COMMAND,
    REPOST_POLICE_COMMAND,
    SCHEDULE_COMMAND,
    MEMORY_COMMAND,
    AI_KEY_COMMAND,
    DELETE_MESSAGE_COMMAND,
    VOICE_COMMAND,
  ];
  const commands = await client.application.commands.fetch();
  for (const expectedCommand of expectedCommands) {
    const existing = commands.find((c) => c.name === expectedCommand.name);

    if (!existing) {
      await client.application.commands.create(expectedCommand);
      console.log(`[commands] registered /${expectedCommand.name}`);
      continue;
    }

    if (!commandSpecMatches(existing, expectedCommand)) {
      await existing.edit(expectedCommand);
      console.log(`[commands] updated /${expectedCommand.name}`);
    }
  }

  const expectedNames = new Set(expectedCommands.map((c) => c.name));
  for (const [, cmd] of commands) {
    if (!expectedNames.has(cmd.name)) {
      await cmd.delete();
      console.log(`[commands] deleted stale /${cmd.name}`);
    }
  }
}

// Every name a member shows up under in stored chat excerpts.
function namesOf(user, member) {
  return [member?.displayName, user?.globalName, user?.username].filter(Boolean);
}

function buildHelpMessage() {
  return [
    "## 西寶使用說明",
    "把支援的社群連結貼到頻道，我會自動回覆比較完整的預覽；也可以 `@西寶` 跟我聊天。",
    "",
    "**主要功能**",
    "- 支援 Threads、X、Instagram、Reddit、Pixiv、Bluesky、Bilibili、Facebook、Pinterest、巴哈姆特與 PTT",
    "- 自動移除常見追蹤參數、避免短時間內重複預覽",
    "- 對西寶的訊息按 🗑️，或右鍵選「Apps → 刪除西寶訊息」即可請我刪除",
    "",
    "**大家都能用**",
    "- `/help`：顯示這份說明",
    VOICE_ENABLED ? "- `/voice`：讓西寶用語音回答" : "- `/voice`：日文語音升級休眠中",
    "- `/memory show`、`guild`、`forget-me`：查看我記得你／這個群什麼，或叫我忘掉你",
    "- `/memory off` 清除並停用、`on` 啟用、`status` 查設定、`search` 私下搜尋、`event` 記下頻道共用事件",
    "- `/servers`：查看西寶加入的伺服器數量",
    "",
    "**伺服器設定**（任何人都能查看，更改需「管理伺服器」權限）",
    "- `/ai-tier`：AI 方案",
    "- `/ai-key status`、`set`、`remove`：DeepSeek 金鑰",
    "- `/ai-chat`：關閉後只有直接 `@西寶` 才會回（回覆我的訊息、@everyone 不算）",
    "- `/repost-police`：海巡警察，抓 7 天內重複貼的貼文（預設開啟）",
    "- `/language`：回覆語言（繁體／简体／日本語／English）",
    "- `/schedule add`、`list`、`remove`：每日定時任務",
    "- `/memory forget-user`：刪除指定使用者的記憶",
    "",
    "**安裝設定**",
    "1. 邀請時啟用 `bot` 與 `applications.commands` scopes。",
    "2. 授予查看頻道、傳送訊息、讀取歷史訊息與嵌入連結權限。",
    "3. 建議加上「管理訊息」，讓我能收起原始連結預覽。",
    "4. 想使用進階 AI：管理員先執行 `/ai-key set`，再用 `/ai-tier` 選擇方案。",
    "",
    "小技巧：訊息包含 `nopreview`、`previewignore` 或 `fxignore`，我就不會產生預覽。",
  ].join("\n");
}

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

// ── /language handler ─────────────────────────────────────────────────
async function handleLanguageCommand(interaction) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "這個指令只能在伺服器裡使用。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const code = interaction.options.getString("language");
  const guildId = interaction.guildId;

  if (!code) {
    const current = getGuildLanguage(guildId);
    await interaction.reply({
      content: [
        `**目前回覆語言：${LANGUAGES[current].label}**`,
        "",
        "可選：" + VALID_LANGUAGES.map((c) => LANGUAGES[c].label).join("、"),
        "西寶的 AI 回覆（聊天、講故事、排程貼文）和自動訊息（預覽失敗、限動、抽籤、額度提示等）都會跟著切換。",
        "所有成員都能查看；切換語言需要「管理伺服器」權限。",
      ].join("\n"),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!isValidLanguage(code)) {
    await interaction.reply({
      content: `未知的語言：${code}`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const canManageGuild = interaction.member?.permissions?.has?.(
    PermissionsBitField.Flags.ManageGuild,
  );
  if (!canManageGuild) {
    await interaction.reply({
      content: "需要「管理伺服器」權限才能切換語言。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    setGuildLanguage(guildId, code);
    console.log(`[language] guild=${guildId} set language=${code} by user=${interaction.user.id}`);
    await interaction.reply({
      content: `之後西寶的回覆和自動訊息都會用 **${LANGUAGES[code].label}**。這個設定已儲存，重啟後仍會保留。`,
      flags: MessageFlags.Ephemeral,
    });
  } catch (err) {
    console.warn(`[language] setGuildLanguage failed: ${err.message}`);
    await interaction.reply({
      content: "切換失敗，請稍後再試。",
      flags: MessageFlags.Ephemeral,
    });
  }
}

// ── /ai-chat handler ──────────────────────────────────────────────────
async function handleAiChatCommand(interaction) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "這個指令只能在伺服器裡使用。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const mode = interaction.options.getString("mode");
  const guildId = interaction.guildId;

  if (!mode) {
    const current = getGuildAiChatMode(guildId);
    await interaction.reply({
      content: [
        `**目前聊天設定：${AI_CHAT_MODE_LABELS[current]}**`,
        "",
        "關閉時連結預覽照常運作；直接 `@西寶` 還是會回（聊天、抽籤都算）。",
        "所有成員都能查看；切換需要「管理伺服器」權限。",
      ].join("\n"),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!isValidAiChatMode(mode)) {
    await interaction.reply({
      content: `未知的模式：${mode}`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const canManageGuild = interaction.member?.permissions?.has?.(
    PermissionsBitField.Flags.ManageGuild,
  );
  if (!canManageGuild) {
    await interaction.reply({
      content: "需要「管理伺服器」權限才能切換聊天設定。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    setGuildAiChatMode(guildId, mode);
    console.log(`[ai-chat] guild=${guildId} set mode=${mode} by user=${interaction.user.id}`);
    await interaction.reply({
      content: `已切換為 **${AI_CHAT_MODE_LABELS[mode]}**。這個設定已儲存，重啟後仍會保留。`,
      flags: MessageFlags.Ephemeral,
    });
  } catch (err) {
    console.warn(`[ai-chat] setGuildAiChatMode failed: ${err.message}`);
    await interaction.reply({
      content: "切換失敗，請稍後再試。",
      flags: MessageFlags.Ephemeral,
    });
  }
}

// ── /repost-police handler ────────────────────────────────────────────
async function handleRepostPoliceCommand(interaction) {
  const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
  if (!interaction.inGuild()) return reply("這個指令只能在伺服器裡使用。");

  const { guildId } = interaction;
  const mode = interaction.options.getString("mode");
  if (!mode) {
    return reply([
      `**海巡警察：${isRepostPoliceOn(guildId) ? "開啟" : "關閉"}**`,
      "",
      "開啟後，7 天內重貼自己或別人貼過的同一篇貼文，西寶會回一行提醒並附上原訊息，不會 ping 人，不再發預覽，有權限時也會隱藏 Discord 預覽。",
      "為了比對，會記下貼文代號、誰貼的、哪則訊息和時間，最多保留 7 天；關閉時立即刪除。",
      "所有成員都能查看；切換需要「管理伺服器」權限。",
    ].join("\n"));
  }
  if (mode !== "on" && mode !== "off") return reply(`未知的模式：${mode}`);
  if (!interaction.member?.permissions?.has?.(PermissionsBitField.Flags.ManageGuild)) {
    return reply("需要「管理伺服器」權限才能切換海巡警察。");
  }

  try {
    setRepostPolice(guildId, mode === "on");
  } catch (err) {
    console.warn(`[repost] setRepostPolice failed: ${err.message}`);
    return reply("切換失敗，請稍後再試。");
  }
  console.log(`[repost] guild=${guildId} set mode=${mode} by user=${interaction.user.id}`);
  return reply(mode === "on"
    ? "🚨 海巡警察開始巡邏。從現在起貼的連結才會列入比對。"
    : "海巡警察收工，已記下的連結都刪掉了。");
}

// ── Time parsing ──────────────────────────────────────────────────────
function parseTime(str) {
  const m = str.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hour = parseInt(m[1], 10);
  const minute = parseInt(m[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

// ── /schedule handler ─────────────────────────────────────────────────
async function handleScheduleCommand(interaction, client) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "這個指令只能在伺服器裡使用。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId;

  // ── list ──
  if (sub === "list") {
    const schedules = getGuildSchedules(guildId);
    if (schedules.length === 0) {
      await interaction.reply({
        content: "這個伺服器還沒有任何定時任務。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const lines = schedules.map((s) => {
      const taskLabel = TASK_TYPES[s.taskType]?.label ?? s.taskType;
      const time = `${String(s.hour).padStart(2, "0")}:${String(s.minute).padStart(2, "0")}`;
      const status = s.enabled ? "✅" : "⏸️";
      return `${status} \`${s.id}\` — <#${s.channelId}> 每天 ${time}　${taskLabel}`;
    });
    await interaction.reply({
      content: `**定時任務列表**\n${lines.join("\n")}`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // ── add / remove require ManageGuild ──
  const canManage = interaction.member?.permissions?.has?.(
    PermissionsBitField.Flags.ManageGuild,
  );
  if (!canManage) {
    await interaction.reply({
      content: "需要「管理伺服器」權限才能新增或刪除定時任務。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // ── add ──
  if (sub === "add") {
    const channel = interaction.options.getChannel("channel");
    const timeStr = interaction.options.getString("time");
    const taskType = interaction.options.getString("task");

    const parsed = parseTime(timeStr);
    if (!parsed) {
      await interaction.reply({
        content: "時間格式錯誤，請用 24 小時制如 `23:00`。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    try {
      const entry = addSchedule({
        guildId,
        channelId: channel.id,
        hour: parsed.hour,
        minute: parsed.minute,
        taskType,
        timezone: "Asia/Taipei",
        createdBy: interaction.user.id,
      });
      registerJob(entry, client);
      const taskLabel = TASK_TYPES[taskType]?.label ?? taskType;
      const time = `${String(parsed.hour).padStart(2, "0")}:${String(parsed.minute).padStart(2, "0")}`;
      console.log(
        `[scheduler] added schedule=${entry.id} guild=${guildId} channel=${channel.id} time=${time} task=${taskType} by=${interaction.user.id}`,
      );
      await interaction.reply({
        content: `已新增定時任務！\n📋 ID: \`${entry.id}\`\n📍 頻道: <#${channel.id}>\n🕐 時間: 每天 ${time}\n📝 任務: ${taskLabel}`,
        flags: MessageFlags.Ephemeral,
      });
    } catch (err) {
      await interaction.reply({
        content: `新增失敗：${err.message}`,
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  // ── remove ──
  if (sub === "remove") {
    const id = interaction.options.getString("id");
    const schedule = getScheduleById(id);

    if (!schedule || schedule.guildId !== guildId) {
      await interaction.reply({
        content: `找不到 ID 為 \`${id}\` 的任務（用 \`/schedule list\` 查看）。`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    removeSchedule(id);
    unregisterJob(id);
    const taskLabel = TASK_TYPES[schedule.taskType]?.label ?? schedule.taskType;
    console.log(
      `[scheduler] removed schedule=${id} guild=${guildId} by=${interaction.user.id}`,
    );
    await interaction.reply({
      content: `已刪除定時任務 \`${id}\`（${taskLabel}）。`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

// /memory show: one line per item with its support and when it was last
// confirmed, so a user can see WHY 西寶 thinks something and that it will
// fade if it stops being true.
function formatProfileItemsForShow(items, now = Date.now()) {
  const lines = ["\n📝 **人格摘要**"];
  let any = false;
  for (const f of PROFILE_FIELDS) {
    const live = (items[f.key] || []).filter((it) => !isItemStale(it, now));
    if (live.length === 0) continue;
    any = true;
    lines.push(`**${f.label}**`);
    for (const it of live) {
      const n = new Set((it.evidence || []).map((e) => e?.messageId).filter(Boolean)).size;
      const day = typeof it.lastSeenAt === "number" ? new Date(it.lastSeenAt).toISOString().slice(0, 10) : "?";
      const hedge = it.tentative ? "（或許）" : "";
      lines.push(`• ${hedge}${it.text}（${n} 則佐證，最後確認 ${day}）`);
    }
  }
  return any ? lines : [];
}

// The detail tier: the long tail behind the outline. Newest first, capped so
// the ephemeral reply stays under Discord's 2000-char limit.
const SHOW_DETAILS_MAX = 8;
const SHOW_DETAIL_TEXT_MAX = 50;

function formatDetailsForShow(details) {
  if (!Array.isArray(details) || details.length === 0) return [];
  const newest = [...details].sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  const lines = [`\n📚 **細節庫（${details.length} 條，聊到相關話題或問她記得什麼時才會翻）**`];
  for (const d of newest.slice(0, SHOW_DETAILS_MAX)) {
    const text = d.text.length > SHOW_DETAIL_TEXT_MAX ? `${d.text.slice(0, SHOW_DETAIL_TEXT_MAX)}…` : d.text;
    const n = new Set((d.evidence || []).map((e) => e?.messageId).filter(Boolean)).size;
    lines.push(`- ${text}（${n} 則）`);
  }
  if (details.length > SHOW_DETAILS_MAX) lines.push(`…還有 ${details.length - SHOW_DETAILS_MAX} 條`);
  return lines;
}

// Unconfirmed aliases are shown too (marked), so people can see what 西寶 is
// about to start calling them before it sticks.
function formatAliasesForShow(aliases, now = Date.now()) {
  if (!Array.isArray(aliases) || aliases.length === 0) return [];
  const parts = aliases.map((a) => {
    const n = new Set((a.evidence || []).map((e) => e?.messageId)).size;
    return `${a.alias}（${n} 則${isAliasConfirmed(a, now) ? "" : "，未確認"}）`;
  });
  return [`群友叫你：${parts.join("、")}`];
}

// Names the person told 西寶 not to use. Listed so they can see it stuck
// (and how to lift it).
function formatAliasDenialsForShow(denials) {
  if (!Array.isArray(denials) || denials.length === 0) return [];
  return [`你說過不要叫你：${denials.map((d) => d.alias).join("、")}（跟西寶說「叫我X就好」可以取消）`];
}

async function handleMemoryCommand(interaction) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "這個指令只能在伺服器裡使用。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId;

  if (controls.some(c => c.name === sub)) {
    return handleControl(interaction, sub, namesOf(interaction.user, interaction.member));
  }
  if (sub === "show" && !memoryPrefs.allowed(guildId, interaction.user.id)) {
    return interaction.reply({ content: "個人記憶已停用。", flags: MessageFlags.Ephemeral });
  }
  if (sub === "show") {
    const profile = getUserProfile(guildId, interaction.user.id);
    if (!profile) {
      await interaction.reply({
        content: "西寶目前對你還沒有任何記憶。多跟她聊聊吧！",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const lines = [`**西寶對你的記憶**`];
    lines.push(`暱稱：${profile.name || "未知"}`);
    lines.push(...formatAliasesForShow(profile.aliases));
    lines.push(...formatAliasDenialsForShow(profile.aliasDenials));

    if (profile.items) {
      lines.push(...formatProfileItemsForShow(profile.items));
    } else if (profile.profile) {
      lines.push(`\n📝 **人格摘要**\n${profile.profile}`);
    }

    lines.push(...formatDetailsForShow(detailsOf(profile)));

    const obs = profile.observations || [];
    if (obs.length > 0) {
      lines.push(`\n🔍 **待整理的觀察（${obs.length} 條）**`);
      for (const o of obs.slice(0, 10)) {
        const stability = isStableObservation(o) ? "" : "，未達穩定門檻";
        lines.push(
          `- ${o.text}（信心 ${o.confidence}，${describeObservationEvidence(o)}${stability}）`,
        );
      }
      if (obs.length > 10) lines.push(`…還有 ${obs.length - 10} 條`);
    }

    const pending = profile.pendingInteractions || [];
    if (pending.length > 0) {
      lines.push(`\n⏳ 待萃取互動：${pending.length} 筆`);
    }

    // Outline + detail tier + pending observations can outgrow one message.
    const content = lines.join("\n");
    await interaction.reply({
      content: content.length > 2000 ? `${content.slice(0, 1990)}\n…（截斷）` : content,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (sub === "forget-me") {
    const erased = eraseUserData(guildId, interaction.user.id, namesOf(interaction.user, interaction.member));
    if (erased.any) {
      console.log(`[memory] user=${interaction.user.id} guild=${guildId} self-deleted ${describeErasure(erased)}`);
      await interaction.reply({
        content: "已刪除西寶在這個伺服器對你的記憶、對話紀錄、活躍度統計與重複貼文紀錄。",
        flags: MessageFlags.Ephemeral,
      });
    } else {
      await interaction.reply({
        content: "西寶本來就沒有你的記憶。",
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (sub === "forget-user") {
    const canManageGuild = interaction.member?.permissions?.has?.(
      PermissionsBitField.Flags.ManageGuild,
    );
    if (!canManageGuild) {
      await interaction.reply({
        content: "需要「管理伺服器」權限才能刪除別人的記憶。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const target = interaction.options.getUser("user");
    const erased = eraseUserData(
      guildId,
      target.id,
      namesOf(target, interaction.options.getMember?.("user")),
    );
    if (erased.any) {
      console.log(`[memory] user=${target.id} guild=${guildId} deleted by admin=${interaction.user.id} ${describeErasure(erased)}`);
      await interaction.reply({
        content: `已刪除西寶在這個伺服器對 **${target.username}** 的記憶、對話紀錄、活躍度統計與重複貼文紀錄。`,
        flags: MessageFlags.Ephemeral,
      });
    } else {
      await interaction.reply({
        content: `西寶沒有 **${target.username}** 的記憶。`,
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (sub === "guild") {
    const guildProfile = getGuildProfile(guildId);
    if (!guildProfile) {
      await interaction.reply({
        content: "西寶目前對這個群還沒有印象。多聊聊就會有了！",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const lines = [`**西寶對這個群的印象**`];
    const profileText = guildProfileTextOf(guildProfile);
    if (profileText) {
      lines.push(`\n📝 **群組摘要**\n${profileText}`);
    }

    const obs = guildProfile.observations || [];
    if (obs.length > 0) {
      lines.push(`\n🔍 **待整理的觀察（${obs.length} 條）**`);
      for (const o of obs.slice(0, 10)) {
        lines.push(`- ${o.text}（信心 ${o.confidence}）`);
      }
      if (obs.length > 10) lines.push(`…還有 ${obs.length - 10} 條`);
    }

    const pending = guildProfile.pendingContexts || [];
    if (pending.length > 0) {
      lines.push(`\n⏳ 待萃取上下文：${pending.length} 筆`);
    }

    if (!profileText && obs.length === 0 && pending.length === 0) {
      lines.push("還沒有任何資料，多聊聊就會有了！");
    }

    await interaction.reply({
      content: lines.join("\n"),
      flags: MessageFlags.Ephemeral,
    });
    return;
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

// Apps > 刪除西寶訊息 — menu-flavoured twin of the 🗑️ reaction. Shares
// isAuthorizedToDelete (poster via reply reference / ManageMessages mod /
// BOT_OWNER_IDS) and, like the reaction, never touches a non-西寶 message.
// Unlike the reaction, an interaction MUST be acknowledged — every path
// replies ephemerally so only the clicker sees the outcome.
async function handleDeleteMessageContext(interaction, client) {
  let message = interaction.targetMessage;
  if (message?.partial) {
    try {
      message = await message.fetch();
    } catch (error) {
      await interaction.reply({
        content: `讀不到這則訊息（${error.message}），刪除失敗。`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
  }

  if (!message || message.author?.id !== client.user.id) {
    await interaction.reply({
      content: "這不是西寶的訊息，我只能刪西寶自己發的喔。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!(await isAuthorizedToDelete(message, interaction.user))) {
    await interaction.reply({
      content:
        "你沒有刪這則的權限——要是觸發這則預覽的本人、有「管理訊息」權限的管理員，或 bot owner。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    await message.delete();
    console.log(
      `[delete] removed message id=${message.id} by=${interaction.user.id} via=context-menu`,
    );
    await interaction.reply({
      content: "刪掉了。",
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    console.warn(`[delete] context-menu delete failed: ${error.message}`);
    await interaction.reply({
      content: `刪除失敗：${error.message}`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

async function handleInteraction(interaction, client) {
  if (await require('./translation-preview').handleTranslationInteraction(interaction, client)) return;
  if (
    interaction.isMessageContextMenuCommand?.() &&
    interaction.commandName === DELETE_MESSAGE_COMMAND.name
  ) {
    await handleDeleteMessageContext(interaction, client);
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === HELP_COMMAND.name) {
    await interaction.reply({
      content: buildHelpMessage(),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.commandName === SERVER_COUNT_COMMAND.name) {
    await interaction.reply({
      content: `目前已加入 ${client.guilds.cache.size} 個伺服器。`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.commandName === TIER_COMMAND.name) {
    await handleTierCommand(interaction);
    return;
  }

  if (interaction.commandName === LANGUAGE_COMMAND.name) {
    await handleLanguageCommand(interaction);
    return;
  }

  if (interaction.commandName === AI_CHAT_COMMAND.name) {
    await handleAiChatCommand(interaction);
    return;
  }

  if (interaction.commandName === REPOST_POLICE_COMMAND.name) {
    await handleRepostPoliceCommand(interaction);
    return;
  }

  if (interaction.commandName === SCHEDULE_COMMAND.name) {
    await handleScheduleCommand(interaction, client);
    return;
  }

  if (interaction.commandName === MEMORY_COMMAND.name) {
    await handleMemoryCommand(interaction);
    return;
  }

  if (interaction.commandName === AI_KEY_COMMAND.name) {
    await handleAiKeyCommand(interaction);
    return;
  }

  if (interaction.commandName === VOICE_COMMAND.name) {
    await handleVoiceCommand(interaction, client);
  }
}

module.exports = {
  HELP_COMMAND,
  SERVER_COUNT_COMMAND,
  TIER_COMMAND,
  LANGUAGE_COMMAND,
  AI_CHAT_COMMAND,
  REPOST_POLICE_COMMAND,
  SCHEDULE_COMMAND,
  MEMORY_COMMAND,
  AI_KEY_COMMAND,
  DELETE_MESSAGE_COMMAND,
  handleDeleteMessageContext,
  VOICE_COMMAND,
  ensureApplicationCommands,
  buildHelpMessage,
  handleTierCommand,
  handleLanguageCommand,
  handleRepostPoliceCommand,
  handleScheduleCommand,
  handleMemoryCommand,
  handleAiKeyCommand,
  handleVoiceCommand,
  handleInteraction,
};
