const { openReadSource, publicSource } = require("./memory-access");
const store = require("./repost-store");
const { t } = require("./system-text");
const { toTraditional } = require("./traditional");

// This bypasses chat entirely. A nickname (巡迴犬), a concert tour or a
// question about enabling the police is not a request for a leaderboard.
function isRepostRankingRequest(text) {
  if (!/巡|重[複复]?[貼贴]/.test(text) || /被重[複复]?[貼贴]/.test(text)) return false;
  const q = toTraditional(text.normalize("NFKC")).text
    .replace(/[\s,。!?、~…]/g, "")
    .replace(/巡[迴回](?!犬|狗|演|展|賽|場|的?歌手)|被?海巡(?!署)(?:警察)?|重[複复]貼/g, "重貼");
  return /(?:誰|哪[個位]人?|統計).{0,12}最[會常愛能]重貼|最[會常愛能]重貼的?是?誰/.test(q) ||
    /(?:誰|哪[個位]人?|統計).{0,8}重貼.{0,8}最多|重貼.{0,8}最多.{0,6}誰/.test(q) ||
    /重貼的?(?:次數)?(?:排[名行]|榜|統計|top\d|王(?:是?誰|$))/i.test(q) ||
    /統計(?:一下)?(?:大家的?|群友的?)?重貼(?:次數)?$/.test(q);
}

async function buildRepostRanking(message) {
  const { guild, guildId, channelId } = message;
  try {
    const access = await openReadSource(message, channelId, { useEvent: true });
    if (!access) return t("repost.unavailable");
    if (!store.isRepostPoliceOn(guildId)) return t("repost.disabled");

    // Like a public recap, only bring in other channels readable by everyone.
    const channels = [channelId];
    for (const channel of guild.channels.cache.values()) {
      if (channel.id !== channelId && publicSource(channel, guild)) channels.push(channel.id);
    }
    const rows = store.getRepostRanking(guildId, channels);
    if (!rows.length) return t("repost.empty");
    const lines = rows.map(({ rank, userId, n }) => `#${rank} <@${userId}>　${t("repost.count", { n })}`);
    return t("repost.ranking", { lines: lines.join("\n") });
  } catch (err) {
    console.warn(`[repost] ranking failed guild=${guildId}: ${err.message}`);
    return t("repost.unavailable");
  }
}

module.exports = { isRepostRankingRequest, buildRepostRanking };
