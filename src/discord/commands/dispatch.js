const { MessageFlags } = require("discord.js");
const { handleVoiceCommand } = require("../../voice-reply");
const { VOICE_ENABLED } = require("../../config");
const {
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
} = require("./registry");
const { handleTierCommand, handleAiKeyCommand } = require("./ai-tier");
const {
  handleLanguageCommand,
  handleAiChatCommand,
  handleRepostPoliceCommand,
  handleDeleteMessageContext,
} = require("./admin");
const { handleScheduleCommand } = require("./schedule");
const { handleMemoryCommand } = require("./memory");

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

async function handleInteraction(interaction, client) {
  if (await require("../../translation-preview").handleTranslationInteraction(interaction, client)) return;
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

module.exports = { buildHelpMessage, handleInteraction };
