const { MessageFlags, PermissionsBitField } = require("discord.js");
const { isAuthorizedToDelete } = require("../../reaction-delete");
const { getGuildLanguage, setGuildLanguage } = require("../../language-store");
const { getGuildAiChatMode, setGuildAiChatMode, isValidAiChatMode } = require("../../ai-chat-store");
const { isRepostPoliceOn, setRepostPolice } = require("../../repost-store");
const { LANGUAGES, VALID_LANGUAGES, isValidLanguage } = require("../../reply-language");
const { AI_CHAT_MODE_LABELS } = require("./registry");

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
      "海巡紀錄包含貼文代號、貼文者、頻道、訊息 ID 和時間，保留 90 天供查榜，關閉時立即刪除。",
      "問「誰最會巡迴」預設查近 30 天。也可以指定巡迴週榜（7 天）、月榜（30 天）或季榜（90 天）。",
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

module.exports = {
  handleLanguageCommand,
  handleAiChatCommand,
  handleRepostPoliceCommand,
  handleDeleteMessageContext,
};
