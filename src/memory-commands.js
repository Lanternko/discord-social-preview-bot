const { MessageFlags, ChannelType } = require("discord.js");
const prefs = require("./memory-preferences");
const { canReadSource } = require("./memory-access");
const { lookupConversation, recordDistillTurn } = require("./ai/memory");
const { eraseUserData } = require("./data-erasure");
const { AI_MEMORY_RECALL_LIMIT, AI_MEMORY_CONTEXT_CHARS, AI_LONG_TERM_MEMORY_ENABLED } = require("./config");

const controls = [
  { name: "off", type: 1, description: "刪除個人記憶，在這個伺服器持續停用，直到你重新開啟" },
  { name: "on", type: 1, description: "從現在起重新啟用個人記憶" },
  { name: "status", type: 1, description: "查看本伺服器的記憶設定" },
  { name: "event", type: 1, description: "記下此頻道或討論串所有讀者皆可回想的共同事件", options: [
    { name: "text", type: 3, required: true, maxLength: 240, description: "共用事件內容，請勿填入私密資料" },
  ] },
  { name: "search", type: 1, description: "私下搜尋自己的問答或指定頻道的共同事件", options: [
    { name: "query", type: 3, required: true, maxLength: 100, description: "關鍵字或想找的主題" },
    { name: "channel", type: 7, description: "來源頻道，預設為目前頻道或討論串",
      channelTypes: [ChannelType.GuildText, ChannelType.GuildAnnouncement] },
    { name: "events", type: 5, description: "只搜尋共同事件" },
  ] },
];

async function handleControl(interaction, sub, names) {
  const { guildId, user, options } = interaction;
  const reply = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
  const id = user.id;
  if (sub === "off") {
    const oldName = require("./user-profile-store").getUserProfile(guildId, id)?.name;
    prefs.setEnabled(guildId, id, false);
    eraseUserData(guildId, id, [...names, oldName]);
    return reply("已清除你在這個伺服器的個人記憶、問答、參與的小組問答、你建立的事件與活躍度。持續停用至 /memory on。");
  }
  if (sub === "on") prefs.setEnabled(guildId, id, true);
  if (!prefs.allowed(guildId, id)) return reply("你的記憶已停用。可用 /memory on 重新開啟。");
  if (!AI_LONG_TERM_MEMORY_ENABLED) return reply("你的個人設定為開啟，目前主機未啟用長期記憶查詢。");
  if (sub === "on" || sub === "status") return reply("此伺服器的個人記憶已開啟。/memory off 會清除並持續停用。");

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const finish = content => interaction.editReply({ content, allowedMentions: { parse: [] } });
  const source = sub === "search" ? options.getChannel("channel")?.id ?? interaction.channelId : interaction.channelId;
  const version = prefs.revision(guildId);
  const valid = () => version === prefs.revision(guildId) && prefs.allowed(guildId, id);
  const denied = "無法確認來源頻道的查看及歷史訊息權限，或記憶設定已變動。";
  if (!await canReadSource(interaction, source) || !valid()) return finish(denied);
  if (sub === "event") {
    const text = options.getString("text", true).trim();
    if (!text || text.length > 240 || /<@|@everyone|@here/.test(text)) return finish("請輸入 1～240 字的事件，不要標註成員或身分組。");
    recordDistillTurn(source, "event", text, { guildId, userId: id, scope: { kind: "channel" } });
    return finish("已記下，這裡的成員可以問「西寶，之前的共同事件有哪些？」或用 /memory search 的 events 選項查詢。");
  }
  const eventsOnly = Boolean(options.getBoolean("events"));
  const query = options.getString("query", true).trim();
  if (!query) return finish("請輸入搜尋主題。");
  const result = await lookupConversation({
    guildId, channelId: source, userId: id, query, recall: true, searchOnly: true, eventsOnly,
    scope: { kind: eventsOnly ? "channel" : "personal" },
    maxTurns: 3, maxHits: Math.min(3, AI_MEMORY_RECALL_LIMIT), maxChars: Math.min(1800, AI_MEMORY_CONTEXT_CHARS),
  });
  if (!await canReadSource(interaction, source) || !valid()) return finish(denied);
  return finish(result.block || "找不到符合主題的紀錄。");
}

module.exports = { controls, handleControl };
