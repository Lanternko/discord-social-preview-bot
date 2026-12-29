const {
  ContainerBuilder, MediaGalleryBuilder, MessageFlags, TextDisplayBuilder,
} = require("discord.js");
const { tryRecoverEmbedFromUrls } = require("./og-fallback");
const { threadsEmbedText } = require("./platforms/threads");
const { escapeDiscordText, trimDescription } = require("./utils");

// Angle brackets prevent a second, independent Discord unfurl. The input is
// a normalized URL from url-routing, never arbitrary post text.
function spoilerLink(url) {
  return {
    content: `||<${url.replaceAll("|", "%7C")}>||`,
    flags: MessageFlags.SuppressEmbeds,
  };
}

// The attachment, the gallery item and the whole container are all hidden.
// Keep buttons inside the same container, never beside it.
function threadsSpoilerContainer(url, rows) {
  const container = new ContainerBuilder().setSpoiler(true)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`<${url}>`))
    .addMediaGalleryComponents(new MediaGalleryBuilder().addItems({
      media: { url: "attachment://SPOILER_threads.png" }, spoiler: true,
    }));
  if (rows?.length) container.addActionRowComponents(...rows);
  return container.toJSON();
}

// Rebuild from an allowlist. Never carry over public fixer retries, native
// checks, translation stubs, attachments or embeds outside the container.
async function buildSpoilerPreview(url, payload, recover = tryRecoverEmbedFromUrls) {
  const card = payload.threadsCard;
  if (card) url = card.canonicalUrl;
  try {
    let embeds = payload.embeds || payload.videoAttachmentEmbeds || payload.embedFallback?.embeds;
    if (!embeds?.length && payload.recoverUrls?.length) {
      const recovered = await recover(payload.recoverUrls, {
        ...payload.recoverStrategy,
        sourceUrl: url,
        embedOptions: payload.recoverEmbedOptions,
      });
      if (recovered) embeds = [recovered.embed];
    }
    const cards = (embeds || []).map(e => e.toJSON?.() ?? e);
    // Rebuild card text from the raw fields just like the public fallback,
    // so bot-authored quote prefixes are never escaped a second time.
    const parts = card
      ? [escapeDiscordText(card.metadata.title), threadsEmbedText(card.metadata),
          ...cards.slice(1).map(e => escapeDiscordText(e.description))]
      : cards.flatMap(e => [
          e.author?.name, e.title, e.description,
          ...(e.fields || []).map(f => `${f.name} ${f.value}`),
        ]);
    const text = parts.filter(Boolean).join("\n");
    const media = [...new Set([
      payload.videoAttachment,
      ...(payload.spoilerImages || []),
      ...cards.map(e => e.image?.url || e.thumbnail?.url),
    ].filter(u => /^https?:\/\//i.test(u)))].slice(0, 10);
    if (!text && !media.length) return spoilerLink(url);

    const container = new ContainerBuilder().setSpoiler(true);
    if (text) container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(trimDescription(text, 1900)),
    );
    if (media.length) container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(...media.map(u => ({ media: { url: u } }))),
    );
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`<${url}>`));
    if (payload.components?.length) container.addActionRowComponents(...payload.components);
    return {
      flags: MessageFlags.IsComponentsV2,
      components: [container.toJSON()],
      sourceUrl: url,
      ...(card ? { threadsCard: { ...card, spoiler: true, rows: payload.components } } : {}),
    };
  } catch (error) {
    console.warn("[spoiler] using hidden link:", error.message);
    return spoilerLink(url);
  }
}

module.exports = { buildSpoilerPreview, spoilerLink, threadsSpoilerContainer };
