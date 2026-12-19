const assert = require("node:assert/strict");
const { MessageFlags, ComponentType, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const { extractPreviewLinks } = require("../src/url-routing");
const { buildPreviewPayloads } = require("../src/preview");
const { buildSpoilerPreview } = require("../src/spoiler-preview");
const { sendPreviews } = require("../src/discord-io");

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
  console.log("Spoiler preview checks passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
