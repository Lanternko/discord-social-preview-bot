const { fitReplyText } = require("./ai/chat/reply-format");
const { mentionText, fortuneIntent, smallTalk } = require("./ai/chat/mentions");
const { pickRandom } = require("./utils");
const { generateAIReply, isQuotaReply } = require("./ai/chain");
const { detectSkill, buildSkillContext } = require("./ai/skills");
const { isVideoQuestion } = require("./ai/video-context");
const { extractSticker } = require("./ai/sticker-resolver");
const { reactionIdentifier } = require("./ai/reaction-resolver");
const { withTyping } = require("./typing");
const {
  buildStickerCatalog,
  buildStickerSendPayload,
} = require("./stickers");
const { t, fortuneLabel, fortuneComments } = require("./system-text");
const { getGuildAiChatMode } = require("./ai-chat-store");
const { parseRepostRankingRequest, buildRepostRanking } = require("./repost-ranking");

const FORTUNE_RESULTS = [
  { label: "大大吉", weight: 1 },
  { label: "大吉", weight: 9 },
  { label: "中吉", weight: 16 },
  { label: "小吉", weight: 20 },
  { label: "末吉", weight: 20 },
  { label: "吉", weight: 15 },
  { label: "凶", weight: 13 },
  { label: "大凶", weight: 6 },
];

function drawFortune() {
  const total = FORTUNE_RESULTS.reduce((sum, r) => sum + r.weight, 0);
  let rand = Math.floor(Math.random() * total);
  for (const result of FORTUNE_RESULTS) {
    rand -= result.weight;
    if (rand < 0) return result.label;
  }
  return FORTUNE_RESULTS.at(-1).label;
}

// Send 西寶's AI reply, attaching the sticker she asked for (if any).
//
// The sticker is best-effort: a guild sticker can be deleted between catalog
// build and send, and a library file can go missing on disk — both 400 the
// whole message. Losing the sticker is fine, losing the reply is not, so a
// failed send is retried once as text-only.
async function sendAIReply(message, aiReply, stickerCatalog, { maxChars = 2000, notice = "" } = {}) {
  const { text: body, sticker } = extractSticker(aiReply, stickerCatalog);
  const suffix = notice ? `\n\n${notice}` : "";
  const text = fitReplyText(body, Math.min(maxChars, 2000) - suffix.length);
  const content = text + (text ? suffix : notice);
  const base = { allowedMentions: { repliedUser: false, parse: [] } };
  // Used when there's no sticker to send, and again when sending one failed.
  // A reply that was ONLY a sticker token leaves no text behind — say a line
  // rather than posting silence or leaking the raw "[貼圖:…]" token.
  const textOnly = content
    ? { ...base, content }
    : { ...base, content: pickRandom(t("mention.stickerMiss")) };

  const stickerPayload = buildStickerSendPayload(sticker);
  if (!stickerPayload) {
    return { sent: await message.reply(textOnly), text };
  }

  console.log(`[sticker] send kind=${sticker.kind} name=${sticker.name}`);
  try {
    // A sticker-only reply carries no content — that's the "一張圖代替一句話"
    // case, and Discord accepts a message with stickers/files but no text.
    const sent = await message.reply({
      ...base,
      ...(content ? { content } : {}),
      ...stickerPayload,
    });
    return { sent, text };
  } catch (err) {
    console.warn(
      `[sticker] send failed kind=${sticker.kind} name=${sticker.name}: ${err.message}`,
    );
    return { sent: await message.reply(textOnly), text };
  }
}

// React to the user's message with what 西寶 asked for. Best-effort and after
// the reply: a missing AddReactions permission or a deleted emoji must never
// cost the reply itself.
async function applyReactions(message, reactions) {
  let added = 0;
  for (const entry of reactions) {
    const id = reactionIdentifier(entry);
    try {
      await message.react(id);
      added++;
      console.log(`[react] added ${id} msg=${message.id}`);
    } catch (err) {
      console.warn(`[react] failed ${id} msg=${message.id}: ${err.message}`);
    }
  }
  return added;
}

// One line per mention, measured from the gateway handler to Discord's
// acknowledgement. Reactions after a text send and memory writes don't add
// to the user's wait. Never log the question, search terms or member IDs.
function logTiming(timing) {
  const { start, end = performance.now(), modelStart, modelEnd, sending, failures } = timing;
  const prep = (modelStart ?? sending ?? end) - start;
  const model = modelStart == null ? 0 : (modelEnd ?? end) - modelStart;
  const post = modelEnd == null ? 0 : (sending ?? end) - modelEnd;
  console.log(
    `[chat-timing] route=${timing.route} media=${timing.media || "none"} outcome=${timing.outcome || "error"}` +
    ` provider=${timing.provider || "none"} failures=${failures.length} recall=${+!!timing.recall} rewrite=${+!!timing.rewrote}` +
    ` prepMs=${Math.round(prep)} modelMs=${Math.round(model)} postMs=${Math.round(post)}` +
    ` sendMs=${Math.round(end - (sending ?? end))} totalMs=${Math.round(end - start)}`,
  );
}

async function handleMention(message, client, receivedAt = performance.now()) {
  const timing = { start: receivedAt, route: "chat", failures: [] };
  try {
    await replyToMention(message, client, timing);
  } finally {
    logTiming(timing);
  }
}

async function replyToMention(message, client, timing) {
  const { text, intentText } = mentionText(message, client);
  const fixed = async (content, outcome) => {
    timing.sending ??= performance.now();
    const sent = await message.reply({ content, allowedMentions: { repliedUser: false, parse: [] } });
    timing.end = performance.now();
    timing.outcome = outcome;
    return sent;
  };
  const fortune = fortuneIntent(intentText);
  if (fortune === "odds") {
    timing.route = "odds";
    const total = FORTUNE_RESULTS.reduce((n, item) => n + item.weight, 0);
    const rows = FORTUNE_RESULTS.map(({ label, weight }) => `${fortuneLabel(label)} ${weight * 100 / total}%`);
    return fixed([t("fortune.odds"), rows.join(" · ")].join("\n"), "fixed");
  }
  if (fortune === "draw") {
    timing.route = "fortune";
    const tier = drawFortune();
    return fixed(t("fortune.line", {
      result: fortuneLabel(tier),
      comment: pickRandom(fortuneComments(tier)),
    }), "fixed");
  }
  if (intentText === "道歉") {
    timing.route = "apology";
    return fixed(t("mention.apology"), "fixed");
  }

  const ranking = parseRepostRankingRequest(intentText);
  if (ranking) {
    timing.route = "repost";
    let remember;
    const content = await buildRepostRanking(message, {
      ...ranking, onReplyReady(commit) { remember = commit; },
    });
    const sent = await fixed(content, "fixed");
    remember?.(sent);
    return;
  }

  const skill = detectSkill(intentText);
  const plain = !skill && text === intentText && !message.attachments?.size && !message.stickers?.size;
  const light = plain && !message.reference?.messageId && smallTalk(intentText);
  const reactionRequest = plain && /^(?:請)?只(?:要|用)?(?:幫我)?按.{0,16}(?:表情|反應|讚|👍)(?:就好|即可)?[。！!]*$/.test(intentText);
  const allowReactionOnly = light === "ack" || reactionRequest;
  timing.route = skill?.id || (light ? "light" : "chat");
  const reactions = [];
  let stickerCatalog, skillCtx, commitReply, formatting;
  const aiReply = await withTyping(message.channel, async () => {
    [stickerCatalog, skillCtx] = await Promise.all([
      buildStickerCatalog(message.guild),
      buildSkillContext(skill, { message, text }),
    ]);
    if (skillCtx) console.log(`[skill] hit id=${skill.id} user=${message.author.id}`);
    return generateAIReply(message, text, {
      stickerCatalog, reactionSink: reactions, allowReactionOnly, intentText, timing,
      onReplyReady(commit, options) { commitReply = commit; formatting = options; },
      videoQuestion: isVideoQuestion(intentText),
      personaSuffix: skillCtx?.personaSuffix,
      skillStatus: skillCtx?.skillStatus,
      minTokens: skillCtx?.minTokens,
      minReplyChars: skillCtx?.minReplyChars,
      extraUserContext: skillCtx?.extraUserContext,
      providerOptions: skillCtx?.providerOptions || { lightChat: Boolean(light) },
    });
  });

  const notice = formatting?.notice;
  const fallback = line => fixed(notice ? line + "\n\n" + notice : line, "fallback");
  if (allowReactionOnly && reactions.length && (!aiReply || reactionRequest)) {
    timing.sending = performance.now();
    if (!await applyReactions(message, reactions)) return fallback(t("mention.reactionMiss"));
    // A one-time key notice still needs its own delivery. Neither that
    // notice nor a reaction is a conversation turn.
    if (notice) return fixed(notice, "reaction");
    timing.outcome = "reaction";
    return;
  }
  if (!aiReply) {
    const blank = !text && !message.attachments?.size && !message.stickers?.size && !message.reference?.messageId;
    await fallback(blank ? pickRandom(t("mention.greeting"))
      : t(skill?.id === "help" ? "mention.helpRetry" : "mention.retry"));
    await applyReactions(message, reactions);
    return;
  }

  let finalReply = aiReply;
  if (skillCtx?.postProcess && !isQuotaReply(aiReply)) {
    try {
      finalReply = skillCtx.postProcess(aiReply) || aiReply;
    } catch (err) {
      console.warn(`[skill] postProcess failed id=${skill.id}: ${err.message}`);
    }
  }
  timing.sending = performance.now();
  const delivered = await sendAIReply(message, finalReply, stickerCatalog, formatting);
  timing.end = performance.now();
  timing.outcome = isQuotaReply(aiReply) ? "quota" : "sent";
  console.log(`[ai] reply len=${delivered.text.length} user=${message.author.id}`);
  if (delivered.text && commitReply) {
    try {
      commitReply(delivered.sent?.content ?? delivered.text, delivered.sent?.id);
    } catch (err) {
      console.warn(`[ai] post-send memory failed: ${err.message}`);
    }
  }
  await applyReactions(message, reactions);
}

function isMentioningBot(message, client) {
  return message.mentions.has(client.user);
}

// A mention the user actually typed: <@bot> in the text, or the bot's own
// managed role (Discord's autocomplete offers both). Unlike isMentioningBot,
// a reply ping and @everyone / @here don't count.
function isDirectMention(message, client) {
  const botId = client.user?.id;
  if (!botId) return false;
  if (new RegExp(`<@!?${botId}>`).test(message.content || "")) return true;
  const botRoleId = message.guild?.members?.me?.roles?.botRole?.id;
  return Boolean(botRoleId && message.mentions.roles?.has?.(botRoleId));
}

// Whether this message should reach handleMention, per the guild's /ai-chat
// mode. In "direct" mode a non-direct mention falls through to the normal
// preview path, so a reply to 西寶 that carries a link still gets previewed.
function shouldHandleMention(message, client) {
  if (!isMentioningBot(message, client)) return false;
  if (getGuildAiChatMode(message.guildId) === "all") return true;
  return isDirectMention(message, client);
}

module.exports = {
  sendAIReply,
  FORTUNE_RESULTS,
  drawFortune,
  handleMention,
  isMentioningBot,
  isDirectMention,
  shouldHandleMention,
};
