const { ChannelType } = require("discord.js");
const { LANGUAGES, VALID_LANGUAGES } = require("../../reply-language");
const { TASK_TYPES, VALID_TASK_TYPES } = require("../../scheduler");
const { TIERS, TIER_UI_LABELS, TIER_REQUIRES_KEY } = require("../../tier-config");
const { controls } = require("../../memory-commands");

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
      choices: Object.entries(TIERS).map(([value, tier]) => ({
        name: `${TIER_UI_LABELS[value]} — 最多 ${tier.sentenceMax} 句${TIER_REQUIRES_KEY[value] ? "（需 API 金鑰）" : ""}`,
        value,
      })),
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
      description: "設定自費 DeepSeek API 金鑰，可用 /ai-tier 切換方案",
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

module.exports = {
  AI_CHAT_MODE_LABELS,
  SERVER_COUNT_COMMAND,
  HELP_COMMAND,
  TIER_COMMAND,
  LANGUAGE_COMMAND,
  AI_CHAT_COMMAND,
  REPOST_POLICE_COMMAND,
  SCHEDULE_COMMAND,
  MEMORY_COMMAND,
  AI_KEY_COMMAND,
  DELETE_MESSAGE_COMMAND,
  VOICE_COMMAND,
  ensureApplicationCommands,
};
