const memoryPrefs = require("../../memory-preferences");
const { getProvenance } = require("../../message-provenance");
const { trimDescription } = require("../../utils");
const { sentReplies } = require("../memory");
const { ownCardText, threadsGalleries } = require("../vision");

const LIVE_WINDOW_MS = 10 * 60_000;
const MAX_RANKING_REPLIES = 256;
const rankingReplies = new Map();

// A board is a live Discord reply, not a conversation to save or recall.
// Keep its original numbers only for the same window as nearby messages.
function rememberRankingReply(messageId, receipt) {
  if (rankingReplies.size >= MAX_RANKING_REPLIES) rankingReplies.delete(rankingReplies.keys().next().value);
  rankingReplies.set(messageId, { ...receipt, at: Date.now(), isRanking: true });
  setTimeout(() => rankingReplies.delete(messageId), LIVE_WINDOW_MS).unref();
}

function rankingReply(messageId, guildId, channelId) {
  const receipt = rankingReplies.get(messageId);
  if (!receipt || receipt.guildId !== guildId || receipt.channelId !== channelId ||
      receipt.revision !== memoryPrefs.revision(guildId) || Date.now() - receipt.at > LIVE_WINDOW_MS) return null;
  return receipt;
}

// The Discord message supplies ordering and visibility. For our own replies,
// the receipt supplies clean text and the identities behind it (reply pings
// are normally disabled). Unknown bot text must never become a fallback.
function createLiveReader({ guildId, channelId, botId }) {
  const receipts = sentReplies(guildId, channelId);
  return async (m, { direct = false, messages } = {}) => {
    if (!m?.author?.id || m.system || m.webhookId ||
        (m.guildId && guildId && m.guildId !== guildId) ||
        (m.channelId && channelId && m.channelId !== channelId) ||
        !memoryPrefs.canUseMessage(m, guildId ?? m.guildId)) return null;
    if (m.author.id !== botId) {
      if (m.author.bot) return null;
      return { kind: "human", sourceIds: [m.author.id] };
    }

    const receipt = receipts.get(m.id) || rankingReply(m.id, guildId, channelId);
    if (receipt) {
      if (receipt.sourceIds.some(id => !memoryPrefs.allowed(guildId, id, receipt.at))) return null;
      return { kind: "chat", ...receipt };
    }
    if (direct) {
      const post = getProvenance(m.id);
      if (post && post.guildId === guildId && post.channelId === channelId) {
        return { kind: "scheduled", sourceIds: [] };
      }
    }
    // Other bot posts can only contribute external preview data, never
    // their free text. A failed/deleted reference is not proof of consent.
    // A Threads card counts when its post text is readable. Replying to one
    // also works without that text, since the photos can be looked at.
    const card = ownCardText(m, botId) || (direct && threadsGalleries(m, botId));
    if (!m.embeds?.length && !(direct && m.attachments?.size) && !card) return null;
    const refId = m.reference?.messageId;
    if (m.reference?.channelId && m.reference.channelId !== channelId) return null;
    let source = messages?.get?.(refId) || m.channel?.messages?.cache?.get?.(refId);
    if (refId && !source && m.fetchReference) {
      try {
        source = await m.fetchReference();
      } catch {
        return null;
      }
    }
    if (card && (!source || source.id !== refId || !source.author?.id)) return null;
    if (source && (source.author?.bot || source.system || source.webhookId ||
        (source.guildId && source.guildId !== guildId) || source.channelId !== channelId ||
        !memoryPrefs.canUseMessage(source, guildId))) return null;
    const hasLink = m.embeds?.some(e => /^https?:\/\//i.test(e.url || e.author?.url || "")) ||
      /https?:\/\//i.test(source?.content || "");
    if (!hasLink && !(direct && m.attachments?.size)) return null;
    const id = source?.author?.id || m.mentions?.repliedUser?.id || m.interactionMetadata?.user?.id;
    if (!id || !memoryPrefs.allowed(guildId, id, source?.createdTimestamp ?? m.createdTimestamp)) return null;
    return { kind: "preview", sourceIds: [id] };
  };
}

// Keep the instructions intact, trimming the newest line if even it would
// overflow. Return the entries actually shown so history can avoid repeats.
function fitLiveContext(entries, budget, render) {
  const visible = [];
  let left = budget - render([""]).length;
  for (const entry of entries.toReversed()) {
    if (visible.length) left--;
    if (left <= 0) break;
    if (entry.line.length > left && visible.length) break;
    const line = trimDescription(entry.line, left).toWellFormed();
    visible.unshift({ ...entry, line });
    left -= line.length;
  }
  // Reply labels depend on which earlier messages survived. Charge them to
  // this same budget and renumber whenever a parent drops out of the window.
  let block = render(visible);
  while (visible.length && block.length > budget) {
    visible.shift();
    block = render(visible);
  }
  return { visible, block };
}

module.exports = { LIVE_WINDOW_MS, createLiveReader, fitLiveContext, rememberRankingReply };
