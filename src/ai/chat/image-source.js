const { LIVE_WINDOW_MS } = require("./live-context");
const { collectVisionImages, threadsGallery } = require("../vision");

// Only explicit requests may bring a photo from an earlier message into a
// text exchange. "有什麼看法" on its own is not a request to open a picture.
function asksToSeeImage(text) {
  const t = (text || "").trim();
  if (/(?:不要|不用|別|不必).{0,6}(?:點開|打開|看|描述)/.test(t)) return false;
  return /^(?:你|妳|請|幫我|給我|再|快|西寶|\s)*(?:點開|打開|放大)(?:來)?看(?:看|一下)?[呀啊啦嘛吧嗎！!？?\s]*$/.test(t) ||
    /^(?:請|幫我|再|仔細|你|妳|\s)*(?:看(?:看|一?下|得到)?|描述|解釋|分析)(?:這張|那張)?(?:原圖|圖(?:片|中|裡|$)|照片|截圖)/.test(t) ||
    /[這那]張(?:是什麼|在幹嘛|呢)|(?:[這那]張(?:圖|照片|相片|截圖)|第[一二三四五六七八九十\d]+張|(?<!地)圖[中裡]|照片[裡上]).{0,28}(?:什麼|幹嘛|誰|哪|如何|怎麼|看法|看得|看清|有沒有|嗎|呢|[?？])/.test(t) ||
    /\b(?:look at|describe|open) (?:the |this |that )?(?:photo|image|picture)\b/i.test(t);
}

function recentGallery(message, messages, sourceId) {
  const cutoff = Date.now() - LIVE_WINDOW_MS;
  const rows = [...(messages?.values() || [])].filter(m =>
    m.channelId === message.channelId && m.guildId === message.guildId &&
    m.createdTimestamp >= cutoff && m.id !== message.id);
  const cards = rows.filter(m => threadsGallery(m, message.client?.user?.id) &&
    (!sourceId || m.reference?.messageId === sourceId));
  if (cards.length !== 1) return null;
  const card = cards[0];
  if (sourceId) return card;
  // A second post (including one that only got a repost ticket) or another
  // picture makes "點開來看" ambiguous. Never pick one by recency alone.
  const original = rows.find(m => m.id === card.reference?.messageId);
  if (!original || original.attachments?.size || original.content?.includes("||") ||
      (original.content?.match(/https?:\/\//gi) || []).length !== 1) return null;
  if (rows.some(m => m !== card && m !== original &&
      (m.attachments?.size || m.embeds?.some(e => e.image || e.thumbnail) ||
       /https?:\/\//i.test(m.content || "")))) return null;
  return card;
}

async function findImageSource(message, text, scene) {
  const { referenced, refInfo, messages, read } = scene;
  const own = collectVisionImages(message);
  const requested = asksToSeeImage(text);
  if (own.length) return { candidates: own, id: message.id, own: true, required: requested };
  const direct = collectVisionImages(message, referenced);
  if (threadsGallery(referenced, message.client?.user?.id)) {
    return { candidates: direct, id: referenced.id, required: true };
  }

  const previous = refInfo?.imageSourceId;
  const followUp = previous && /^(?:再看|仔細看|確定|真的嗎)|什麼看法|怎麼看|第[一二三四五六七八九十\d]+張|[左右旁]邊那[個隻位]/.test(text);
  const missing = { candidates: [], required: Boolean(requested || followUp) };
  let target;
  // A native link thumbnail may be an avatar. Prefer the album that was
  // actually posted in reply to this link, preserving real attachments.
  if (refInfo?.kind === "human" && !referenced.attachments?.size &&
      /https?:\/\/(?:www\.)?threads\.(?:com|net)\//i.test(referenced.content)) {
    target = recentGallery(message, messages, referenced.id);
  }
  if (!target) {
    if (direct.length) return { candidates: direct, id: referenced.id, required: requested };
    if (!missing.required || message.attachments?.size ||
        (message.reference?.messageId && refInfo?.kind !== "chat") ||
        /https?:\/\//i.test(message.content || "")) return missing;
    if (previous) {
      // A receipt stores a Discord ID only. Recheck consent for the image
      // source and never substitute another post for a deleted one.
      try {
        target = messages?.get(previous) ||
          await message.channel.messages.fetch({ message: previous, force: true });
      } catch {
        return missing;
      }
      if (target?.id !== previous) return missing;
    } else {
      target = recentGallery(message, messages);
    }
  }
  if (!target || target.channelId !== message.channelId || target.guildId !== message.guildId) return missing;
  const info = await read(target, { direct: true, messages });
  if (!info || !["human", "preview"].includes(info.kind)) return missing;
  return {
    candidates: collectVisionImages(message, target), id: target.id,
    sourceIds: info.sourceIds, required: true,
  };
}

module.exports = { asksToSeeImage, findImageSource };
