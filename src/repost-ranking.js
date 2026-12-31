const { openReadSource, publicSource } = require("./memory-access");
const memoryPrefs = require("./memory-preferences");
const { mentionName } = require("./ai/chat/mentions");
const { rememberRankingReply } = require("./ai/chat/live-context");
const store = require("./repost-store");
const { t } = require("./system-text");
const { toTraditional } = require("./traditional");

// Pull out the period wherever it occurs, including between 巡迴 and 榜.
// Weekly, monthly and quarterly boards all use rolling days.
const PERIOD = /(?:最近|過去|近)?((?:\d+|七|三十|九十)[天日]|[一1這本]個?(?:禮拜|[週周月季])|[三3]個?月|[週周月季](?=榜|排))內?的?/;

function rankingDays(period = "") {
  if (/^\d+[天日]$/.test(period)) return Number.parseInt(period, 10);
  if (/^九十|^[三3]個?月$|季$/.test(period)) return 90;
  if (/^七|[週周]$|禮拜$/.test(period)) return 7;
  return store.DEFAULT_RANKING_DAYS;
}

// This bypasses chat entirely. A nickname (巡迴犬), a concert tour or a
// question about enabling the police is not a request for a leaderboard.
function parseRepostRankingRequest(text) {
  if (!/巡|重[複复]?[貼贴]/.test(text) || /被重[複复]?[貼贴]/.test(text)) return null;
  const normalized = toTraditional(text.normalize("NFKC")).text
    .replace(/[\s,。!?、~…]/g, "")
    .replace(/巡[迴回](?!犬|狗|演|展|賽|場|的?歌手)|被?海巡(?!署)(?:警察)?|重[複复]貼/g, "重貼");
  const period = normalized.match(PERIOD);
  const q = period ? normalized.replace(period[0], "") : normalized;
  const matches = /(?:誰|哪[個位]人?|統計).{0,12}最[會常愛能]重貼|最[會常愛能]重貼的?是?誰/.test(q) ||
    /(?:誰|哪[個位]人?|統計).{0,8}重貼.{0,8}最多|重貼.{0,8}最多.{0,6}誰/.test(q) ||
    /重貼的?(?:次數)?(?:排[名行]|榜|統計|top\d|王(?:是?誰|$))/i.test(q) ||
    /統計(?:一下)?(?:大家的?|群友的?)?重貼(?:次數)?$/.test(q);
  return matches ? { days: rankingDays(period?.[1]) } : null;
}

async function buildRepostRanking(message, { days = store.DEFAULT_RANKING_DAYS, onReplyReady } = {}) {
  const { guild, guildId, channelId } = message;
  if (days < 1 || days > store.REPOST_RETENTION_DAYS) {
    return t("repost.range", { limit: store.REPOST_RETENTION_DAYS });
  }
  try {
    const access = await openReadSource(message, channelId, { useEvent: true });
    if (!access) return t("repost.unavailable");
    if (!store.isRepostPoliceOn(guildId)) return t("repost.disabled");

    // Like a public recap, only bring in other channels readable by everyone.
    const channels = [channelId];
    for (const channel of guild.channels.cache.values()) {
      if (channel.id !== channelId && publicSource(channel, guild)) channels.push(channel.id);
    }
    const rows = store.getRepostRanking(guildId, channels, Date.now(), days);
    const lines = rows.map(({ rank, userId, n }) => `#${rank} <@${userId}>　${t("repost.count", { n })}`);
    const content = rows.length ? t("repost.ranking", { days, lines: lines.join("\n") }) : t("repost.empty", { days });
    const revision = memoryPrefs.revision(guildId);
    onReplyReady?.(sent => rememberRanking(message, sent, rows, content, revision));
    return content;
  } catch (err) {
    console.warn(`[repost] ranking failed guild=${guildId}: ${err.message}`);
    return t("repost.unavailable");
  }
}

function rememberRanking(message, sent, rows, content, revision) {
  const { guildId, channelId } = message;
  if (!sent?.id || revision !== memoryPrefs.revision(guildId) || !memoryPrefs.canUseMessage(message)) return;

  // Suppressed pings may leave Discord's mentions empty. Resolve names
  // locally, using the same sanitized labels as regular chat.
  const sourceIds = new Set([message.author.id]);
  for (const { userId, name } of rows) {
    sourceIds.add(userId);
    const fallback = message.guild.members.cache?.get(userId)?.displayName || name || "群友";
    content = content.replace(`<@${userId}>`, () => `@${mentionName(sent, userId, fallback)}`);
  }
  rememberRankingReply(sent.id, {
    guildId, channelId, revision, content, sourceIds: [...sourceIds],
  });
}

module.exports = { parseRepostRankingRequest, buildRepostRanking };
