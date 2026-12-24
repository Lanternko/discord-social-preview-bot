// 海巡警察：同一伺服器 7 天內貼過的貼文再次出現，回一張固定台詞的罰單。
// 預設開啟（/repost-police）。不呼叫 AI、不 ping 人，開罰後不發預覽。

const { PermissionsBitField: { Flags }, ChannelType } = require("discord.js");
const memoryPrefs = require("./memory-preferences");
const store = require("./repost-store");
const { resolveRepostUrl } = require("./threads-url");
const {
  isThreadsUrl,
  isInstagramUrl,
  isTwitterUrl,
  isRedditUrl,
  isPixivUrl,
  isBlueskyUrl,
  isFacebookUrl,
  isBilibiliUrl,
  isBahamutUrl,
  isPttUrl,
  isPinterestUrl,
  isPinterestShortHost,
} = require("./url-routing");
const { sanitizeName } = require("./utils");
const { t } = require("./system-text");

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;

// An unexpanded share link still identifies itself: the same one pasted twice
// is the same post. Case is kept — these ids are case-sensitive.
const shortKey = (host, path) => `short:${host}${path.replace(/\/$/, "")}`;

// Identity of the post a URL points at, whatever host spelling, username or
// query it came with. null = not a single post (profile, home page, board),
// which must never be ticketed.
function postKeyOf(rawUrl) {
  const url = new URL(rawUrl);
  const { hostname: host, pathname: path, searchParams: query } = url;
  const id = (re) => path.match(re)?.[1];
  const key = (platform, value) => (value ? `${platform}:${value}` : null);

  if (isThreadsUrl(rawUrl)) {
    if (/^\/share\/[^/]+/.test(path)) return shortKey("threads", path);
    return key("threads", id(/^\/(?:@[^/]+\/post|t)\/([\w-]+)/));
  }
  if (isTwitterUrl(rawUrl)) return key("x", id(/\/status(?:es)?\/(\d+)/));
  if (isInstagramUrl(rawUrl)) {
    if (/^\/share\/./.test(path)) return shortKey("instagram", path);
    const story = path.match(/^\/stories\/[^/]+\/(\d+)/)?.[1];
    if (story) return key("ig-story", story);
    return key("ig", id(/^\/(?:[\w.]+\/)?(?:p|reels?|tv)\/([\w-]+)/));
  }
  if (isRedditUrl(rawUrl)) {
    if (host === "redd.it") return key("reddit", id(/^\/(\w+)/));
    if (/\/s\/\w+/.test(path)) return shortKey("reddit", path);
    // A link to one comment is not the same thing as a link to the post.
    const m = path.match(/\/comments\/(\w+)(?:\/[^/]*\/(\w+))?/);
    return m ? key("reddit", m[2] ? `${m[1]}/${m[2]}` : m[1]) : null;
  }
  if (isPixivUrl(rawUrl)) {
    return key("pixiv", id(/\/artworks\/(\d+)/) ?? query.get("illust_id"));
  }
  if (isBlueskyUrl(rawUrl)) {
    return key("bsky", id(/^\/profile\/([^/]+\/post\/\w+)/));
  }
  if (isBilibiliUrl(rawUrl)) {
    if (host === "b23.tv") return path.length > 1 ? shortKey(host, path) : null;
    const video = id(/\/video\/(BV\w+|av\d+)/i);
    const page = Number(query.get("p"));
    return key("bilibili", video && page > 1 ? `${video}/p${page}` : video);
  }
  if (isBahamutUrl(rawUrl)) {
    const post = query.get("snA") ?? (query.get("sn") && `sn${query.get("sn")}`);
    return key("bahamut", query.get("bsn") && post && `${query.get("bsn")}/${post}`);
  }
  if (isPttUrl(rawUrl)) return key("ptt", id(/^\/bbs\/([^/]+\/[MG]\.[^/]+)\.html$/));
  if (isPinterestUrl(rawUrl)) {
    if (isPinterestShortHost(host)) return path.length > 1 ? shortKey(host, path) : null;
    return key("pinterest", id(/^\/pin\/(?:[^/]*--)?(\d+)/));
  }
  if (isFacebookUrl(rawUrl)) {
    if (host === "fb.watch") return path.length > 1 ? shortKey(host, path) : null;
    if (/^\/share\/./.test(path)) return shortKey("facebook", path);
    return key(
      "facebook",
      id(/\/(?:posts|videos|reel|permalink)\/(?:[^/]+\/)?([\w-]+)\/?$/) ??
        query.get("story_fbid") ?? query.get("fbid") ??
        (/^\/watch\/?$/.test(path) ? query.get("v") : null),
    );
  }
  return null;
}

async function resolvePostKey(url, resolveThreads = resolveRepostUrl) {
  return postKeyOf(isThreadsUrl(url) ? await resolveThreads(url) : url);
}

async function reconcileThreadsShares(client) {
  let merged = 0, pending = 0;
  for (const guildId of store.listGuildIds()) {
    if (!client.guilds.cache.has(guildId)) continue;
    for (const key of store.pendingThreadsShares(guildId)) {
      const url = "https://www.threads.com" + key.slice("short:threads".length);
      const resolved = await resolvePostKey(url);
      if (store.mergeThreadsShare(guildId, key, resolved)) merged++;
      else pending++;
    }
  }
  console.log(`[repost] Threads history merged=${merged} unresolved=${pending}`);
}

// A thread is read by whoever can read its parent; its overwrites live there.
const permissionChannel = (channel) => (channel.isThread?.() ? channel.parent : channel);

// The ticket is public, so it may only point at a channel everyone reading it
// can open — checking the reposter alone would expose a private channel's
// link to the bystanders. Any doubt counts as "no".
function canCite(source, message, member) {
  if (!member || !source.permissionsFor(member)?.has([Flags.ViewChannel, Flags.ReadMessageHistory])) {
    return false;
  }
  if (source.id === message.channelId) return true;
  if (source.type === ChannelType.PrivateThread) return false;
  const from = permissionChannel(source);
  const here = permissionChannel(message.channel);
  if (!from || !here) return false;
  if (from.id === here.id) return true;

  const view = Flags.ViewChannel;
  const { guild } = message;
  // A role / member singled out from the source could still be reading here.
  for (const o of from.permissionOverwrites.cache.values()) {
    if (o.id !== guild.roles.everyone.id && o.deny.has(view)) return false;
  }
  // Members let in here by name aren't covered by the role comparison below.
  for (const o of here.permissionOverwrites.cache.values()) {
    const isMember = !guild.roles.cache.has(o.id);
    if (isMember && o.id !== guild.members.me?.id && o.allow.has(view) &&
        !from.permissionOverwrites.cache.get(o.id)?.allow.has(view)) return false;
  }
  return guild.roles.cache.every(
    (role) => !here.permissionsFor(role)?.has(view) || from.permissionsFor(role)?.has(view),
  );
}

// → { channel, message } | "gone" (deleted) | null (can't tell right now)
async function fetchOriginal(guild, sighting) {
  try {
    const channel = await guild.channels.fetch(sighting.c);
    if (!channel) return "gone";
    const message = await channel.messages.fetch({ message: sighting.m, force: true });
    return { channel, message };
  } catch (err) {
    if (err?.code === UNKNOWN_CHANNEL || err?.code === UNKNOWN_MESSAGE) return "gone";
    console.warn(`[repost] cannot check original message=${sighting.m}: ${err.message}`);
    return null;
  }
}

// Cite the oldest visible original, including the same author.
async function findCitable(message, sightings) {
  let member = null;
  for (const sighting of sightings) {
    const original = await fetchOriginal(message.guild, sighting);
    if (original === "gone") {
      store.forgetMessage(message.guildId, sighting.m);
      continue;
    }
    if (!original) continue;
    member ??= message.member ??
      await message.guild.members.fetch(message.author.id).catch(() => null);
    if (canCite(original.channel, message, member)) return { ...original, sighting };
  }
  return null;
}

async function originalPosterName(guild, original) {
  const author = original.message.author;
  const member = original.message.member ??
    await guild.members.fetch(author.id).catch(() => null);
  // Plain text, so escape what Discord would render inside someone's name.
  return sanitizeName(member?.displayName ?? author.globalName ?? author.username)
    .replace(/[\\*_~`|[\]]/g, "\\$&");
}

// Records the message's posts and tickets it when one is a repost. Never
// throws. Returns true when a ticket went out.
async function policeReposts(message, urls, { resolveThreads = resolveRepostUrl } = {}) {
  const { guildId } = message;
  try {
    if (!store.isRepostPoliceOn(guildId)) return false;
    const resolved = await Promise.all(urls.map((url) => resolvePostKey(url, resolveThreads)));
    const keys = [...new Set(resolved.filter(Boolean))];
    // Re-check: an admin may have turned it off while a share link resolved.
    if (keys.length === 0 || !store.isRepostPoliceOn(guildId)) return false;

    resolved.forEach((key, i) => {
      if (key?.startsWith("threads:") && isThreadsUrl(urls[i])) {
        store.mergeThreadsShare(guildId, postKeyOf(urls[i]), key);
      }
    });
    const at = message.createdTimestamp;
    // Discord can deliver one message twice; the second must not ticket again.
    if (alreadyHandled(message.id)) return false;
    const earlier = keys.map((key) => store.findSightings(guildId, key, { messageId: message.id, at }));
    // /memory off means "collect nothing about me", so only look, don't store.
    if (memoryPrefs.allowed(guildId, message.author.id, at)) {
      store.recordSightings(guildId, keys, {
        messageId: message.id,
        channelId: message.channelId,
        userId: message.author.id,
        at,
      });
    }

    // One line per message, however many of its links are reposts.
    for (const sightings of earlier) {
      const original = await findCitable(message, sightings);
      if (!original) continue;
      await message.reply({
        content: t("repost.ticket", {
          name: await originalPosterName(message.guild, original),
          when: `<t:${Math.floor(original.sighting.t / 1000)}:R>`,
          link: original.message.url,
        }),
        allowedMentions: { parse: [], repliedUser: false },
      });
      console.log(`[repost] ticket guild=${guildId} message=${message.id} original=${original.sighting.m}`);
      return true;
    }
  } catch (err) {
    console.warn(`[repost] check failed guild=${guildId} message=${message.id}: ${err?.message || err}`);
  }
  return false;
}

const HANDLED_MAX = 500;
const handled = new Set();
function alreadyHandled(messageId) {
  if (handled.has(messageId)) return true;
  handled.add(messageId);
  if (handled.size > HANDLED_MAX) handled.delete(handled.values().next().value);
  return false;
}

module.exports = { reconcileThreadsShares, resolvePostKey, postKeyOf, canCite, policeReposts };
