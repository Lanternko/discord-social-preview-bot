process.env.XIBAO_DB_PATH = ":memory:";
const assert = require("node:assert/strict");
const { MessageFlags, ComponentType, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const { extractPreviewLinks } = require("../src/url-routing");
const threadsProbes = [];
require("../src/probe").fetchThreadsMetadata = async url => {
  threadsProbes.push(url);
  return {
    title: "**title**", description: "[a](https://example.org) || @everyone",
    ancestors: [{ author: "op", text: "**secret**" }],
  };
};
const { buildPreviewPayloads } = require("../src/preview");
const { buildSpoilerPreview } = require("../src/spoiler-preview");
const { sendPreviews, resolveOutgoing } = require("../src/discord-io");

async function main() {
  const url = "https://x.com/a/status/123456";
  const other = "https://x.com/b/status/234567";
  const hidden = { url, spoiler: true };
  const plain = { url: other, spoiler: false };
  assert.deepEqual(extractPreviewLinks(`||${url}?s=20|| ${other}`), [hidden, plain]);
  assert.deepEqual(extractPreviewLinks(`${url} ||雷\n${url} ${other} ||`),
    [hidden, { ...plain, spoiler: true }]);
  assert.deepEqual(extractPreviewLinks(`||${url}||${other}||${url}||`), [hidden, plain]);
  assert.deepEqual(extractPreviewLinks("`||` ||" + url + "||"), [hidden]);
  assert.deepEqual(extractPreviewLinks(`\\||${other}||`), [plain]);

  const photo = "https://example.org/secret.jpg";
  const video = "https://example.org/secret.mp4";
  const originalFetch = global.fetch;
  global.fetch = async () => Response.json({ tweet: {
    text: "劇情", media: { all: [{ type: "photo", url: photo }, { type: "video", url: video }] },
  } });
  let card, normal;
  try {
    [card, normal] = await buildPreviewPayloads([hidden, plain]);
  } finally {
    global.fetch = originalFetch;
  }
  assert.ok(normal.content.startsWith("https://"));
  assert.equal(card.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(Object.keys(card).sort(), ["components", "flags", "sourceUrl"]);
  const [container] = card.components;
  assert.equal(container.type, ComponentType.Container);
  assert.equal(container.spoiler, true);
  assert.equal(container.components[0].content, "劇情");
  assert.deepEqual(container.components[1].items.map(i => i.media.url), [video, photo + "?name=large"]);

  const row = new ActionRowBuilder().addComponents(new ButtonBuilder()
    .setLabel("翻譯").setCustomId("translate").setStyle(ButtonStyle.Secondary));
  const recovered = await buildSpoilerPreview(url, {
    content: other, recoverUrls: [other], components: [row], fallbackContents: [other],
  }, async () => ({ embed: { title: "結局", thumbnail: { url: photo } } }));
  assert.equal(recovered.components[0].components.at(-1).type, ComponentType.ActionRow);
  assert.equal(recovered.components[0].spoiler, true);
  assert.equal(recovered.content, undefined);
  assert.equal(recovered.fallbackContents, undefined);
  const fallback = await buildSpoilerPreview(url, { recoverUrls: [other] }, async () => null);
  assert.deepEqual(fallback, { content: `||<${url}>||`, flags: MessageFlags.SuppressEmbeds });

  const attempts = [];
  async function send(body) {
    attempts.push(body);
    if (attempts.length === 1) throw Object.assign(new Error("invalid"), { code: 50035 });
    return { id: "1" };
  }
  const [sent] = await sendPreviews({ inGuild: () => false, reply: send, channel: { send } }, [card]);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].content, fallback.content);
  assert.equal(attempts[1].components, undefined);
  assert.equal(sent.isUrlOnly, false);
  const canonicalUrl = "https://www.threads.com/@owner/post/SomePost";
  const shareUrl = "https://www.threads.com/share/TestAlias";
  const shareRequests = [];
  global.fetch = async (requested, options) => {
    shareRequests.push([requested, options.redirect]);
    return Response.redirect(canonicalUrl + "/media?xmt=test");
  };
  try {
    const fragmentMix = await buildPreviewPayloads(extractPreviewLinks(
      `||${shareUrl}#comments|| ${shareUrl}`,
    ));
    assert.deepEqual(shareRequests, [[shareUrl, "manual"]]);
    assert.deepEqual(threadsProbes, [canonicalUrl]);
    assert.equal(fragmentMix.length, 1);
    assert.equal(fragmentMix[0].threadsCard.spoiler, true);
    for (const alias of [
      canonicalUrl + "/media", canonicalUrl + "/media/",
      "https://threads.com/@owner/post/SomePost/",
      "https://www.threads.net/@owner/post/SomePost",
      "https://threads.net/@alias/post/SomePost/media",
      "http://threads.net/@owner/post/SomePost",
      canonicalUrl + "?extra=1#comments",
      shareUrl, shareUrl + "#comments",
    ]) {
      for (const content of [`||${canonicalUrl}|| ${alias}`, `${canonicalUrl} ||${alias}||`, `${alias} ||${canonicalUrl}||`]) {
        threadsProbes.length = 0;
        const payloads = await buildPreviewPayloads(extractPreviewLinks(content));
        assert.equal(threadsProbes.length, 1, content);
        assert.equal(payloads.length, 1, content);
        assert.equal(payloads[0].threadsCard.spoiler, true);
        const outgoing = await resolveOutgoing(payloads[0], {}, { renderThreadsCard: async () => Buffer.from("png") });
        assert.equal(outgoing.files[0].name, "SPOILER_threads.png");
        assert.equal(outgoing.components[0].spoiler, true);
        const fallback = await resolveOutgoing(payloads[0], {}, { renderThreadsCard: async () => null });
        assert.equal(fallback.components[0].spoiler, true);
        assert.equal(fallback.components[0].components[0].content,
          "\\*\\*title\\*\\*\n> **@op**\n> \\*\\*secret\\*\\*\n\n↳ \\[a\\]\\(https:\u200b//example.org\\) \\|\\| @\u200beveryone");
      }
    }
    const distinct = await buildPreviewPayloads(extractPreviewLinks(
      `${canonicalUrl} ${canonicalUrl.toLowerCase()} ||${shareUrl}||`,
    ));
    assert.equal(distinct.length, 2);
    assert.equal(distinct[0].threadsCard.spoiler, true);
    assert.ok(!distinct[1].threadsCard.spoiler, "shortcodes are case-sensitive");
    assert.deepEqual(shareRequests, [[shareUrl, "manual"]]);

    const unavailable = "https://www.threads.com/share/Unavailable";
    const bluesky = "https://bsky.app/profile/test.bsky.social/post/3test";
    global.fetch = async (requested, options) => {
      shareRequests.push([requested, options.redirect]);
      return new Response(null, { status: 503 });
    };
    threadsProbes.length = 0;
    const mixed = await buildPreviewPayloads(extractPreviewLinks(
      `${canonicalUrl} ||${unavailable}|| https://threads.net/share/Unavailable/#comments ${bluesky}`,
    ));
    assert.deepEqual(shareRequests, [[shareUrl, "manual"], [unavailable, "manual"]]);
    assert.deepEqual(threadsProbes, [canonicalUrl, unavailable]);
    assert.equal(mixed.length, 3);
    assert.equal(mixed[0].threadsCard.spoiler, true);
    assert.equal(mixed[0].components[0].spoiler, true);
    assert.equal(mixed[1].components[0].spoiler, true);
    assert.equal(mixed[2].sourceUrl, bluesky);
    assert.ok(mixed[2].content.startsWith("https://"));
    const publicMix = await buildPreviewPayloads(extractPreviewLinks(`${unavailable} ${canonicalUrl}`));
    assert.ok(!publicMix[1].threadsCard.spoiler, "visibility is local to the message");
  } finally {
    global.fetch = originalFetch;
  }
  const hiddenVideo = await buildSpoilerPreview(canonicalUrl, {
    threadsCard: { canonicalUrl, video: true, metadata: { text: "secret" } }, videoAttachment: "https://cdn.example/v.mp4",
    videoAttachmentEmbeds: [{ description: "secret" }],
  });
  assert.equal(hiddenVideo.threadsCard, undefined);
  assert.equal(hiddenVideo.components[0].spoiler ?? hiddenVideo.components[0].data?.spoiler, true);
  const images = Array.from({ length: 12 }, (_, i) => `https://fbcdn.net/${i}.jpg`);
  const metadata = { author: "owner", text: "secret || @everyone\n**spoiler**", images };
  const threads = await buildSpoilerPreview("https://www.threads.com/share/post", {
    threadsCard: { canonicalUrl, metadata },
    embeds: [{ description: metadata.text, image: { url: images[0] } }, { image: { url: images[1] } }],
    components: [row], content: other, fallbackContents: [other],
  });
  assert.equal(threads.threadsCard.spoiler, true);
  assert.equal(threads.threadsCard.metadata, metadata);
  threads.flags |= MessageFlags.SuppressEmbeds;
  const message = { inGuild: () => false };
  const missed = await resolveOutgoing(threads, message, { renderThreadsCard: async () => null });
  assert.equal(missed.components[0].spoiler, true);
  assert.equal(missed.components[0].components[0].content, "secret \\|\\| @\u200beveryone\n\\*\\*spoiler\\*\\*");
  const missedGallery = missed.components[0].components.find(c => c.type === ComponentType.MediaGallery);
  assert.ok(missedGallery && missedGallery.items.length === 2);
  assert.ok(missedGallery.items.every(i => i.spoiler === true), "fallback spoiler gallery marks every image");
  assert.ok(!("threadsCard" in missed || "content" in missed || "embeds" in missed || "files" in missed));
  for (const failure of [{ code: 50035 }, { code: 40005 }, { status: 413 }]) {
    const sent = [];
    let renders = 0;
    const post = async body => { sent.push(body); if (sent.length === 1) throw failure; return {}; };
    await sendPreviews({ ...message, channel: { send: post }, reply: post }, [threads], {
      loadThreadsAlbum: async urls => urls.map((_, i) => i ? null : Buffer.from("photo")),
      renderThreadsCard: async () => { renders++; return Buffer.from("png"); },
    });
    assert.equal(renders, 1);
    assert.equal(sent.length, 2);
    const [upload, retry] = sent;
    assert.equal(upload.files[0].name, "SPOILER_threads.png");
    assert.equal(upload.components.length, 1);
    assert.ok(upload.flags & MessageFlags.IsComponentsV2);
    const [container] = upload.components;
    assert.equal(container.spoiler, true);
    assert.equal(container.components[0].content, `<${canonicalUrl}>`);
    const [, png, album, hint, buttons] = container.components;
    assert.equal(png.type, ComponentType.MediaGallery);
    assert.equal(png.items.length, 1);
    const [item] = png.items;
    assert.equal(item.media.url, "attachment://SPOILER_threads.png");
    assert.equal(item.description, undefined, "hidden words must not become searchable");
    assert.equal(upload.files[0].description ?? undefined, undefined);
    assert.equal(item.spoiler, true);
    assert.equal(album.type, ComponentType.MediaGallery);
    assert.deepEqual(upload.files.map(f => f.name), ["SPOILER_threads.png", "SPOILER_photo1.webp"]);
    assert.deepEqual(album.items.map(i => i.media.url), [
      "attachment://SPOILER_photo1.webp", ...images.slice(1, require("../src/config").MULTI_IMAGE_PREVIEW_COUNT),
    ]);
    assert.ok(album.items.every(i => i.spoiler === true));
    assert.equal(hint.content, `-# ... 還有 ${images.length - album.items.length} 張`);
    assert.equal(buttons.type, ComponentType.ActionRow);
    assert.equal(container.components.length, 5);
    assert.ok(!("content" in upload));
    assert.equal(retry.content, `||<${canonicalUrl}>||`);
    assert.equal(retry.flags, MessageFlags.SuppressEmbeds);
    assert.ok(!("files" in retry || "components" in retry));
    for (const body of sent) {
      assert.deepEqual(body.allowedMentions, { repliedUser: false, parse: [] });
      assert.ok(!("threadsCard" in body || "embeds" in body || "fallbackContents" in body));
      assert.doesNotMatch(JSON.stringify(body), /secret|everyone|x\.com/);
    }
  }
  console.log("Spoiler preview checks passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
