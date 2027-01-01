const { ComponentType, ContainerBuilder, TextDisplayBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } = require('discord.js');
const { createHash } = require('node:crypto');
const { fetchTweetMeta } = require('./platforms/twitter');
const { fetchThreadsMetadata } = require('./probe');
const { threadsCardText, threadsEmbedText } = require('./platforms/threads');
const { requestTranslationWithRetry, PROMPT_VERSION } = require('./ai/translation');
const { translationAvailable, reserveTranslation } = require('./ai/translation-policy');
const { escapeDiscordText, publicComponents, trimDescription } = require('./utils');

// Both caches live a day: a big server keeps clicking an old post long after
// the first translation, and every repeat within the day should cost nothing.
// Entries are small (≤12k chars of text), so 500 each stays a few MB; a hit
// moves to the back, so the cap evicts the least recently clicked post.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 500;
const cache = new Map();
const metaCache = new Map();
const cooldowns = new Map();
const translatingMessages = new Set();
const noMentions = { parse: [], repliedUser: false };
let active = 0;

// Each platform the button works on. `id` is what rides in the button's
// custom_id (≤100 chars): X needs only the status id; a Threads post needs the
// author too, since the post URL is /@user/post/<code>. `cardMark` is what the
// bot's own card URL must contain, `cardLimit` the description length the card
// was built with, and `fetch` gets the post's full card text back by id.
const SOURCES = {
  x: {
    prefix: 'xtranslate:',
    id: /^\d{5,25}$/,
    footer: 'X (Twitter)',
    cardMark: id => id,
    cardLimit: 1024,
    async fetch(id, deps) {
      const meta = await (deps.fetchTweetMeta || fetchTweetMeta)(`https://x.com/i/status/${id}`);
      return meta?.text ? { text: meta.text } : null;
    },
  },
  threads: {
    prefix: 'ttranslate:',
    id: /^[A-Za-z0-9._]{1,64}\/[A-Za-z0-9_-]{5,40}$/,
    footer: 'Threads',
    cardMark: id => `/post/${id.split('/')[1]}`,
    cardLimit: 4000,
    async fetch(id, deps, plain) {
      const [user, code] = id.split('/');
      const meta = await (deps.fetchThreadsMetadata || fetchThreadsMetadata)(`https://www.threads.com/@${user}/post/${code}`);
      const text = threadsCardText(meta, plain);
      return text ? { text, embedText: plain ? null : threadsEmbedText(meta) } : null;
    },
  },
};

// Callers hand in either a post ref ({ source, id, text, language }) or, for
// X, the tweet meta itself.
function toPost(meta) {
  if (meta?.source) return meta;
  return { source: 'x', id: meta?.statusId, text: meta?.text, language: meta?.language };
}

function parseCustomId(customId) {
  for (const [source, spec] of Object.entries(SOURCES)) {
    if (!customId?.startsWith(spec.prefix)) continue;
    const match = /^(translate|original):(.+)$/.exec(customId.slice(spec.prefix.length));
    if (!match || !validButtonId(source, match[2])) return { known: true };
    return { known: true, action: match[1], post: { source, id: match[2] } };
  }
  return { known: false };
}

// A translate button on a one-line caption is noise: the reader gets the gist
// without it. Kana/Hangul pack more meaning per letter, so they clear a lower
// floor than Latin/Cyrillic text, and English is counted in words.
const MIN_DENSE_LETTERS = 15;
const MIN_LETTERS = 30;
const SHORT_ENGLISH_WORDS = 8;

function isForeignPost(meta) {
  // Handles keep their dots (Threads: ovo_x.m) and survive a stray space
  // after the @ ("Cos. X @ zzamo0"), or a credit line reads as English prose.
  const text = (meta?.text || '').replace(/https?:\/\/\S+|@ ?[A-Za-z0-9_.]+|#[\p{L}\p{N}_]+/gu, '');
  const letters = text.match(/\p{L}/gu) || [];
  // Japanese/Korean need no API language metadata once they are a real
  // sentence; short captions (アロナ, お渡しするよー！) stay below the floor.
  if (letters.length >= MIN_DENSE_LETTERS && /[\u3040-\u30ff\uac00-\ud7af]/u.test(text)) return true;
  if (/^(ja|ko)\b/i.test(meta?.language || '') && letters.length >= MIN_DENSE_LETTERS) return true;
  // A meaningful English clause can need translation even when Chinese prose
  // dominates or X labels the whole mixed post zh. Short borrowed terms do not.
  const clauses = text.match(/[A-Za-z]+(?:[’'-][A-Za-z]+)*(?:[ \t]+[A-Za-z]+(?:[’'-][A-Za-z]+)*){3,}/g) || [];
  if (clauses.some(clause => (clause.match(/[A-Za-z]/g) || []).length >= MIN_LETTERS)) return true;
  if (letters.length < MIN_LETTERS) return false;
  if (/^zh\b/i.test(meta?.language || '')) return false;
  const foreign = letters.filter(c => !/\p{Script=Han}/u.test(c));
  if (foreign.length / letters.length < .6) return false;
  // A few English words ("No refunds.", "Happy birthday!") read fine as-is.
  // Any other script or a declared non-English language keeps the floor above.
  const english = /^(en|und)?$/i.test(meta?.language || '') && foreign.every(c => /[A-Za-z]/.test(c));
  return !english || (text.match(/[A-Za-z]+(?:[’'-][A-Za-z]+)*/g) || []).length >= SHORT_ENGLISH_WORDS;
}

function enabled() {
  return translationAvailable();
}

const LABELS = { translate: '翻譯成繁體中文', original: '查看原文', busy: '⏳ 翻譯中…' };

function validButtonId(source, id) {
  const spec = SOURCES[source];
  // 'translate' is the longest action. Also reserve its space on restore.
  return Boolean(spec && spec.id.test(id) && `${spec.prefix}translate:${id}`.length <= 100);
}

// `busy` is the locked placeholder shown while the model runs; disabled, so
// its id never reaches the handler.
function buttons(post, action = 'translate') {
  if (!validButtonId(post.source, post.id)) return [];
  return [new ActionRowBuilder().addComponents(new ButtonBuilder()
    .setCustomId(`${SOURCES[post.source].prefix}${action}:${post.id}`)
    .setStyle(ButtonStyle.Secondary)
    .setLabel(LABELS[action])
    .setDisabled(action === 'busy'))];
}

// The native-embed check stays on: when Discord's own card shows up, the bot
// posts no preview (a second copy of the image whenever it can't suppress the
// original), only a button-only stub — see buildTranslationStub. A foreign
// post also carries `selfCard`, the bot's own card — see preferSelfCards.
function addTranslationButton(payload, meta, selfCard = null) {
  const post = toPost(meta);
  if (!enabled() || !post.id || !isForeignPost(post)) return payload;
  const components = buttons(post);
  if (!components.length) return payload;
  const deferred = payload.nativeEmbedCheck ? {
    translationStub: { statusId: post.id },
    ...(selfCard ? { selfCard: { ...selfCard, components } } : {}),
  } : {};
  return { ...payload, components, ...deferred };
}

// Whenever the bot posts the preview itself, a foreign post goes out as the
// bot's own card, never the fixer link: Discord owns a fixer unfurl, so the
// translation could only be quoted under the link instead of edited into the
// card. With ManageMessages that happens up front (the native card gets
// suppressed); without it only once the native card failed to show — if it
// does show, the stub carries the button instead.
function preferSelfCards(payloads, swap) {
  if (!swap) return payloads;
  return payloads.map((payload) => payload?.selfCard || payload);
}

// Reply that carries the translate button under Discord's own card. No link
// and no embed, so it can't duplicate the post; the reply reference already
// points at the post and the button says what it does, so the text is only
// the minimum a non-V2 message needs. Clicking quotes the translation into it
// through the same renderInPlace link path.
function buildTranslationStub({ statusId }) {
  return { content: '-# 🌐', components: buttons({ source: 'x', id: statusId }), allowedMentions: noMentions };
}

async function sendTranslationStubs(message, payloads) {
  for (const payload of payloads) {
    if (!payload?.translationStub) continue;
    try {
      await message.reply(buildTranslationStub(payload.translationStub));
      console.log(`[translate] native card kept, stub sent status=${payload.translationStub.statusId}`);
    } catch (error) {
      console.warn(`[translate] stub send failed status=${payload.translationStub.statusId}: ${error.message}`);
    }
  }
}

// The translation goes INTO the public preview — no extra message, private or
// not. A bot-built card (X gallery / spoilered, any Threads card) gets its post
// text swapped; a
// fixer link card can't be rewritten (Discord owns the unfurl), so the
// translation rides below the link as a quote. Both are reversible by the
// 查看原文 button, which restores the post text without another model call.
const LINK_MARK = '\n-# 繁體中文翻譯\n';
const CARD_MARK = ' · 繁體中文翻譯';
const CONTENT_LIMIT = 2000;

function isBotCard(message, post) {
  const spec = SOURCES[post.source];
  const lead = message.embeds?.[0];
  return !/https?:\/\//.test(message.content || '')
    && Boolean(lead?.footer?.text?.startsWith(spec.footer))
    && Boolean(lead.url?.includes(spec.cardMark(post.id)));
}

const graphemes = new Intl.Segmenter('zh-Hant', { granularity: 'grapheme' });

function quote(text, budget) {
  const tail = '\n> …（太長了，完整內容請開原文）';
  if (budget < 3) return '';
  // Disable autolinks before measuring and account for escapes and line
  // prefixes as part of each indivisible grapheme, including ZWJ sequences.
  const plain = text.trim().replace(/\r\n?/g, '\n').replace(/https?:(?=\/\/)/gi, '$&\u200b')
    .replace(/@/g, '@\u200b');
  let out = '> ';
  let cut = 0;
  for (const { segment } of graphemes.segment(plain)) {
    const token = segment === '\n' ? '\n> ' : segment.replace(/[\\`*_~|<>\[\]()#]/g, '\\$&');
    if (out.length + token.length > budget) {
      return cut ? out.slice(0, cut) + tail : '> …';
    }
    out += token;
    if (out.length + tail.length <= budget) cut = out.length;
  }
  return out;
}

function threadsEmbedTranslation(text, originalEmbedText) {
  // Preserve only quote prefixes that the original renderer put on the
  // same line. Never give the model control over links or author markup.
  const original = originalEmbedText?.split('\n') || [];
  return text.split('\n').map((line, i) => {
    if (!original[i]?.startsWith('> ') || !line.startsWith('> ')) return escapeDiscordText(line);
    if (line === original[i]) return original[i];
    // The translator receives raw handles while the embed escapes underscores.
    const header = line.match(/^> \*\*(@[A-Za-z0-9._]{1,64})\*\*$/);
    if (header && original[i] === `> **${escapeDiscordText(header[1])}**`) return original[i];
    return '> ' + escapeDiscordText(line.slice(2));
  }).join('\n');
}

// V2 edits replace the entire component tree. Keep both galleries and the
// optional photo count even for the busy and error states.
function buttonEdit(message, post, action, content) {
  const rows = buttons(post, action);
  if (!hasFlag(message, MessageFlags.IsComponentsV2)) {
    return { components: rows, allowedMentions: noMentions };
  }
  const children = publicComponents(message.components);
  const components = children.slice(0, -1);
  if (content !== undefined) {
    const lead = components[0];
    components[0] = { ...(lead.toJSON?.() ?? lead), content };
  }
  const edited = [...components, ...rows];
  if (children === message.components) return { components: edited, allowedMentions: noMentions };
  const [container] = message.components;
  return {
    components: [{
      ...(container.toJSON?.() ?? container), components: edited.map(c => c.toJSON?.() ?? c),
    }],
    allowedMentions: noMentions,
  };
}

function renderInPlace(message, meta, text, translated, originalEmbedText) {
  const post = toPost(meta);
  const action = translated ? 'original' : 'translate';
  if (isBotCard(message, post)) {
    const [lead, ...rest] = message.embeds;
    const footer = lead.footer.text.split(CARD_MARK)[0];
    const description = post.source === 'threads'
      ? (!translated && originalEmbedText) || threadsEmbedTranslation(text, originalEmbedText)
      : text;
    const embed = EmbedBuilder.from(lead)
      .setDescription(trimDescription(description, translated ? 4000 : SOURCES[post.source].cardLimit))
      .setFooter({ text: translated ? footer + CARD_MARK : footer, iconURL: lead.footer.iconURL || undefined });
    return { embeds: [embed, ...rest], ...buttonEdit(message, post, action) };
  }
  const v2 = hasFlag(message, MessageFlags.IsComponentsV2);
  const children = v2 ? publicComponents(message.components) : [];
  const link = v2 ? children[0].content : message.content;
  const base = (link || '').split(LINK_MARK)[0];
  const hintLength = v2 ? children.slice(1).reduce((sum, c) =>
    sum + (c.type === ComponentType.TextDisplay ? c.content.length : 0), 0) : 0;
  const budget = CONTENT_LIMIT - hintLength - base.length - LINK_MARK.length;
  const content = translated && budget >= 3 ? base + LINK_MARK + quote(text, budget) : base;
  if (v2) return buttonEdit(message, post, action, content);
  return { content, ...buttonEdit(message, post, action) };
}

function recall(map, key, now) {
  const hit = map.get(key);
  if (!hit) return null;
  map.delete(key);
  if (hit.expires <= now) return null;
  map.set(key, hit);
  return hit;
}

function remember(map, key, entry, now) {
  map.delete(key);
  if (map.size >= CACHE_MAX) map.delete(map.keys().next().value);
  map.set(key, { ...entry, expires: now + CACHE_TTL_MS });
}

// The message alone can't give the original back: a translated card shows the
// translation, an X card's own text is cut at 1024 chars, and a stub has none.
// So the post is fetched by id once and reused for every later toggle.
async function originalPost(post, deps, plain) {
  const key = `${post.source}:${post.id}:${plain ? 'plain' : 'embed'}`;
  const now = Date.now();
  const hit = recall(metaCache, key, now);
  if (hit) return hit.original;
  const original = await SOURCES[post.source].fetch(post.id, deps, plain);
  if (original?.text) remember(metaCache, key, { original }, now);
  return original;
}

async function translateCached(text, deps, userId, guildId) {
  const policy = [process.env.TRANSLATION_PROVIDER || 'auto', process.env.TRANSLATION_MODEL || '', process.env.TRANSLATION_DEEPSEEK_OFFPEAK_ENABLED || 'false'].join('|');
  // Keep caches within a guild: an exhausted guild cannot borrow a premium
  // call from another guild. Reusing its own completed result is free, even if
  // its quota or the peak window changed after the original API call.
  const key = createHash('sha256').update(`${guildId}|${policy}|${PROMPT_VERSION}|${text}`).digest('hex');
  const now = Date.now();
  const hit = recall(cache, key, now);
  if (hit) return hit.promise;
  if (now - (cooldowns.get(userId) || 0) < 5000) throw new Error('Translation cooldown');
  if (active >= 4) throw new Error('Translation busy');
  if (cooldowns.size >= 1000) cooldowns.delete(cooldowns.keys().next().value);
  const route = (deps.reserveTranslation || reserveTranslation)(guildId);
  cooldowns.set(userId, now);
  active++;
  const promise = Promise.resolve().then(() => (deps.requestTranslation || requestTranslationWithRetry)(text, route));
  remember(cache, key, { promise }, now);
  try { return await promise; }
  catch (error) { cache.delete(key); throw error; }
  finally { active--; }
}

function hasFlag(message, flag) {
  return message?.flags?.has?.(flag) ?? ((message?.flags & flag) !== 0);
}

function hiddenTranslation(text) {
  const container = new ContainerBuilder().setSpoiler(true)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(quote(text, CONTENT_LIMIT)));
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container.toJSON()],
    allowedMentions: noMentions,
  };
}

async function handleTranslationInteraction(interaction, client, deps = {}) {
  if (!interaction.isButton?.()) return false;
  const { known, action, post } = parseCustomId(interaction.customId);
  if (!known) return false;
  const message = interaction.message;
  if (!post || !enabled() || message?.author?.id !== client.user.id || hasFlag(message, MessageFlags.Ephemeral)) {
    await interaction.reply({ content: '這個翻譯按鈕目前無法使用。', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (translatingMessages.has(message.id)) {
    await interaction.reply({ content: '這則訊息正在處理，請稍後再試。', flags: MessageFlags.Ephemeral });
    return true;
  }
  translatingMessages.add(message.id);
  try {
    return await updateTranslation(interaction, post, action, deps);
  } finally {
    translatingMessages.delete(message.id);
  }
}

async function updateTranslation(interaction, post, action, deps) {
  const translated = action === 'translate';
  // A translation takes seconds and deferUpdate shows nothing, so the button
  // itself turns into a locked 翻譯中… right away (also stops double clicks).
  // 查看原文 needs no model call and stays a plain ack.
  // A spoiler is revealed per viewer. Never edit its public container.
  const { message } = interaction;
  const v2 = hasFlag(message, MessageFlags.IsComponentsV2);
  const spoiler = v2 && message.components?.some(c => c.type === ComponentType.Container && c.spoiler === true);
  const children = publicComponents(message.components);
  if (v2 && !spoiler && (children[0]?.type !== ComponentType.TextDisplay ||
      children.at(-1)?.type !== ComponentType.ActionRow)) {
    // Never replace an unrecognized V2 layout with just a button.
    await interaction.reply({ content: '這個翻譯按鈕目前無法使用。', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (spoiler) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  else if (translated) await interaction.update(buttonEdit(message, post, 'busy'));
  else await interaction.deferUpdate();
  try {
    // An attachment/link edit must omit both files and attachments entirely.
    // Restoring the link needs neither a refetch nor a second upload.
    const botCard = isBotCard(interaction.message, post);
    if (!translated && !spoiler && !botCard) {
      await interaction.editReply(renderInPlace(interaction.message, post, '', false));
      return true;
    }
    const original = await originalPost(post, deps, post.source === 'threads' && !botCard);
    if (!original?.text || original.text.length > 12000) throw new Error('Post unavailable');
    const result = translated ? await translateCached(original.text, deps, interaction.user.id, interaction.guildId) : { text: original.text };
    if (spoiler) {
      await interaction.editReply(hiddenTranslation(result.text));
      return true;
    }
    await interaction.editReply(renderInPlace(interaction.message, post, result.text, translated, original.embedText));
  } catch {
    if (spoiler) {
      await interaction.editReply(hiddenTranslation('目前無法翻譯，請稍後再試或開啟原文。'));
      return true;
    }
    // Only the failure is private: the public preview goes back to how it was.
    if (translated) await interaction.editReply(buttonEdit(message, post, 'translate')).catch(() => {});
    await interaction.followUp({ content: '目前無法翻譯，請稍後再試或開啟原文。', flags: MessageFlags.Ephemeral, allowedMentions: noMentions });
  }
  return true;
}

module.exports = { isForeignPost, addTranslationButton, preferSelfCards, buildTranslationStub, sendTranslationStubs, renderInPlace, handleTranslationInteraction };
