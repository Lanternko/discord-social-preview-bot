#!/usr/bin/env node
// 海巡警察：貼文比對、開罰條件、頻道可見範圍、保存期限與刪除。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "repost-"));
process.env.XIBAO_DB_PATH = path.join(dir, "xibao.sqlite");
const { statement, closeDatabase } = require("../src/storage/database");
const { ChannelType, Collection, PermissionsBitField } = require("discord.js");

process.env.DISCORD_TOKEN ||= "smoke-dummy";
const store = require("../src/repost-store");
const prefs = require("../src/memory-preferences");
const { eraseUserData } = require("../src/data-erasure");
const { postKeyOf, policeReposts } = require("../src/repost-police");
const { parseRepostRankingRequest } = require("../src/repost-ranking");
const { handleMention } = require("../src/mention");
const { handleInteraction, REPOST_POLICE_COMMAND } = require("../src/commands");
const { runWithLanguage } = require("../src/system-text");

const { ViewChannel, ReadMessageHistory, ManageGuild } = PermissionsBitField.Flags;
const READ = [ViewChannel, ReadMessageHistory];
const bits = (flags) => new PermissionsBitField(flags);
const NOW = Date.now();
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const URL_A = "https://x.com/a/status/123";

function samePost(...urls) {
  const keys = urls.map(postKeyOf);
  assert.ok(keys[0], urls[0]);
  for (const [i, key] of keys.entries()) assert.equal(key, keys[0], urls[i]);
}

function testKeys() {
  samePost(URL_A, "https://twitter.com/b/status/123/photo/1", "https://mobile.twitter.com/i/web/status/123?lang=en");
  samePost("https://www.threads.com/@a/post/AbC_1", "https://threads.net/@b/post/AbC_1/media?igshid=1");
  samePost("https://www.instagram.com/p/AbC/?img_index=2", "https://instagram.com/reel/AbC/", "https://www.instagram.com/someone/p/AbC/");
  samePost("https://redd.it/abc", "https://old.reddit.com/r/x/comments/abc/title/", "https://www.reddit.com/r/x/comments/abc");
  samePost("https://www.pixiv.net/en/artworks/9", "https://www.pixiv.net/member_illust.php?mode=medium&illust_id=9");
  samePost("https://www.bilibili.com/video/BV1xx/?p=1", "https://bilibili.com/video/BV1xx");
  samePost("https://forum.gamer.com.tw/C.php?bsn=1&snA=2&tnum=3", "https://m.gamer.com.tw/forum/C.php?bsn=1&snA=2");
  samePost("https://www.ptt.cc/bbs/NBA/M.1.A.2.html", "https://ptt.cc/bbs/NBA/M.1.A.2.html");
  samePost("https://www.pinterest.com/pin/77/", "https://tw.pinterest.com/pin/some-title--77/");
  samePost("https://www.facebook.com/a/posts/pfbid0X/", "https://m.facebook.com/a/posts/pfbid0X");
  const different = [
    ["https://www.threads.com/@a/post/AbC", "https://www.threads.com/@a/post/aBc"],
    ["https://www.reddit.com/r/x/comments/abc/t/c1/", "https://www.reddit.com/r/x/comments/abc/t/"],
    ["https://www.bilibili.com/video/BV1xx?p=2", "https://www.bilibili.com/video/BV1xx"],
    ["https://forum.gamer.com.tw/C.php?bsn=1&snA=2", "https://forum.gamer.com.tw/C.php?bsn=1&snA=3"],
    ["https://www.facebook.com/watch/?v=1", "https://www.facebook.com/watch/?v=2"],
  ];
  for (const [a, b] of different) assert.notEqual(postKeyOf(a), postKeyOf(b), a);
  for (const url of [
    "https://x.com/a", "https://www.threads.com/@a", "https://www.instagram.com/a/",
    "https://www.instagram.com/stories/a/", "https://www.reddit.com/r/x/", "https://b23.tv/",
    "https://www.ptt.cc/bbs/NBA/index.html", "https://www.facebook.com/a", "https://forum.gamer.com.tw/B.php?bsn=1",
    "https://www.pinterest.com/a/board/", "https://bsky.app/profile/a", "https://www.pixiv.net/users/1",
  ]) assert.equal(postKeyOf(url), null, url);
}

// A guild where @everyone reads #pub and #pub2, and only the mod role #priv.
function makeGuild(id) {
  const everyone = { id };
  const mod = { id: "mod" };
  const roles = new Map([[id, everyone], ["mod", mod]]);
  roles.every = (fn) => [...roles.values()].every(fn);
  const guild = { id, roles: { everyone, cache: roles }, sent: [], modIds: new Set() };
  const channels = new Map();
  guild.members = {
    me: { id: "bot" },
    fetch: async (userId) => ({ id: userId, displayName: `名_${userId}` }),
  };
  guild.channels = {
    cache: channels,
    fetch: async (cid) => {
      if (!channels.has(cid)) throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
      return channels.get(cid);
    },
  };
  guild.addChannel = (cid, { modOnly = false, overwrites = [], type = ChannelType.GuildText, parent } = {}) => {
    const channel = {
      id: cid, guildId: id, type, parent, store: new Map(), isThread: () => Boolean(parent),
      permissionOverwrites: { cache: new Collection(overwrites.map((o) => [o.id, { id: o.id, allow: bits(o.allow ?? []), deny: bits(o.deny ?? []) }])) },
      permissionsFor: (who) => bits(!modOnly || who.id === "mod" || guild.modIds.has(who.id) ? READ : []),
    };
    channel.messages = {
      fetch: async ({ message }) => {
        if (channel.error) throw channel.error;
        const found = channel.store.get(message);
        if (!found) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        return found;
      },
    };
    channels.set(cid, channel);
    return channel;
  };
  guild.channelMap = channels;
  guild.addChannel("pub");
  guild.addChannel("pub2");
  guild.addChannel("priv", { modOnly: true });
  return guild;
}

let nextId = 1;
function post(guild, userId, channelId, ageMs = 0) {
  const channel = guild.channelMap.get(channelId);
  const id = `m${nextId++}`;
  const message = {
    id, guildId: guild.id, guild, channelId, channel,
    author: { id: userId, username: userId }, member: { id: userId, displayName: `名_${userId}` },
    createdTimestamp: NOW - ageMs, url: `https://discord.com/channels/${guild.id}/${channelId}/${id}`,
    reply: async (payload) => { guild.sent.push(payload); },
  };
  channel.store.set(id, message);
  return message;
}

let guildNo = 0;
function freshGuild() {
  const guild = makeGuild(`repost-g${++guildNo}`);
  store.setRepostPolice(guild.id, true);
  return guild;
}

async function testTickets() {
  let g = makeGuild("repost-default");
  await policeReposts(post(g, "a", "pub", HOUR), [URL_A]);
  assert.equal(await policeReposts(post(g, "b", "pub"), [URL_A]), true, "on by default");
  assert.ok(store.listGuildIds().includes(g.id), "recorded by default");

  g = freshGuild();
  const first = post(g, "a", "pub", 3 * 24 * HOUR);
  assert.equal(await policeReposts(first, [URL_A]), false);
  assert.equal(await policeReposts(first, [URL_A]), false, "same event twice");
  const again = post(g, "b", "pub2");
  assert.equal(await policeReposts(again, ["https://twitter.com/z/status/123", URL_A]), true);
  assert.equal(await policeReposts(again, [URL_A]), false, "redelivered repost is ticketed once");
  assert.equal(g.sent.length, 1);
  assert.equal(
    g.sent[0].content,
    `🚨 海巡警察！這篇 @名\\_a <t:${Math.floor(first.createdTimestamp / 1000)}:R> 就貼過了 → ${first.url}`,
  );
  assert.deepEqual(g.sent[0].allowedMentions, { parse: [], repliedUser: false });
  assert.equal(await policeReposts(post(g, "a", "pub"), [URL_A]), true, "own post again");
  await runWithLanguage("en", () => policeReposts(post(g, "c", "pub"), [URL_A]));
  assert.match(g.sent[2].content, /^🚨 Repost police!/);
  assert.equal(await policeReposts(post(freshGuild(), "b", "pub"), [URL_A]), false, "other guild");

  g = freshGuild();
  await policeReposts(post(g, "a", "pub", 7 * DAY + 1), [URL_A]);
  assert.equal(await policeReposts(post(g, "b", "pub"), [URL_A]), false, "older than 7 days");
  assert.equal(store.getRepostRanking(g.id, ["pub"], NOW)[0].userId, "b", "still counts on the monthly board");
  assert.deepEqual(store.getRepostRanking(g.id, ["pub"], NOW, 7), []);
  g = freshGuild();
  await policeReposts(post(g, "a", "pub", 7 * DAY), [URL_A]);
  assert.equal(await policeReposts(post(g, "b", "pub"), [URL_A]), true, "exactly 7 days");

  // Deleted original: no ticket, and the next poster becomes the original.
  g = freshGuild();
  const deleted = post(g, "a", "pub", 2 * HOUR);
  await policeReposts(deleted, [URL_A]);
  g.channelMap.get("pub").store.delete(deleted.id);
  assert.equal(await policeReposts(post(g, "b", "pub", HOUR), [URL_A]), false);
  assert.equal(await policeReposts(post(g, "c", "pub"), [URL_A]), true);
  assert.match(g.sent[0].content, /名\\_b/);

  // An outage is not a deletion: stay quiet, keep the record.
  g = freshGuild();
  await policeReposts(post(g, "a", "pub", HOUR), [URL_A]);
  g.channelMap.get("pub").error = new Error("503");
  assert.equal(await policeReposts(post(g, "b", "pub2"), [URL_A]), false);
  g.channelMap.get("pub").error = null;
  assert.equal(await policeReposts(post(g, "c", "pub2"), [URL_A]), true);
  assert.match(g.sent[0].content, /名\\_a/);

  // Threads share links are resolved before comparing.
  g = freshGuild();
  await policeReposts(post(g, "a", "pub", HOUR), ["https://www.threads.com/@a/post/XyZ"]);
  assert.equal(await policeReposts(post(g, "b", "pub"), ["https://www.threads.com/share/qq"], {
    resolveThreads: async (url) => (url.includes("/share/") ? "https://www.threads.com/@a/post/XyZ" : url),
  }), true);

  // A failed send must not escape into the preview flow.
  const broken = post(g, "c", "pub");
  broken.reply = async () => { throw new Error("Missing Permissions"); };
  assert.equal(await policeReposts(broken, ["https://www.threads.com/@a/post/XyZ"]), false);
}

async function testVisibility() {
  const attempt = async (setup, from, to, userId = "b") => {
    const g = freshGuild();
    setup?.(g);
    await policeReposts(post(g, "a", from, HOUR), [URL_A]);
    return policeReposts(post(g, userId, to), [URL_A]);
  };
  assert.equal(await attempt(null, "priv", "pub"), false, "reposter can't see it");
  assert.equal(await attempt((g) => g.modIds.add("b"), "priv", "pub"), false, "bystanders can't see it");
  assert.equal(await attempt((g) => g.modIds.add("b"), "priv", "priv"), true, "same private channel");
  assert.equal(await attempt((g) => {
    g.modIds.add("b");
    g.addChannel("priv2", { modOnly: true });
  }, "priv", "priv2"), true, "same audience");
  assert.equal(await attempt((g) => {
    g.addChannel("muted", { overwrites: [{ id: "mod", deny: [ViewChannel] }] });
  }, "muted", "pub"), false, "a role is shut out of the source");
  assert.equal(await attempt((g) => {
    g.modIds.add("b");
    g.addChannel("guest", { modOnly: true, overwrites: [{ id: "visitor", allow: [ViewChannel] }] });
  }, "priv", "guest"), false, "a named guest can't see the source");
  assert.equal(await attempt((g) => {
    g.addChannel("pt", { type: ChannelType.PrivateThread, parent: g.channelMap.get("pub") });
  }, "pt", "pub"), false, "private thread");
  assert.equal(await attempt((g) => {
    g.addChannel("th", { type: ChannelType.PublicThread, parent: g.channelMap.get("pub") });
  }, "th", "pub"), true, "public thread of the same channel");

  // A private original must not mask a later public one.
  const g = freshGuild();
  await policeReposts(post(g, "a", "priv", 2 * HOUR), [URL_A]);
  await policeReposts(post(g, "c", "pub", HOUR), [URL_A]);
  assert.equal(await policeReposts(post(g, "b", "pub"), [URL_A]), true);
  assert.match(g.sent[0].content, /名\\_c/);
}

async function testData() {
  const onDisk = () => {
    const data = {};
    for (const row of statement("SELECT * FROM repost_settings").all()) data[row.guild_id] = row.enabled ? {} : false;
    for (const { guild_id, post_key, ...item } of statement(`SELECT guild_id,post_key,message_id m,
      channel_id c,user_id u,at t FROM repost_sightings ORDER BY at`).all()) {
      (data[guild_id][post_key] ??= []).push(item);
    }
    return data;
  };
  const g = freshGuild();
  await policeReposts(post(g, "a", "pub", HOUR), [URL_A]);
  await policeReposts(post(g, "b", "pub"), [URL_A]);
  assert.deepEqual(Object.keys(onDisk()[g.id]), ["x:123"]);
  assert.deepEqual(Object.keys(onDisk()[g.id]["x:123"][0]).sort(), ["c", "m", "t", "u"]);

  assert.equal(eraseUserData(g.id, "a").reposts, 1);
  assert.deepEqual(onDisk()[g.id]["x:123"].map((s) => s.u), ["b"]);

  prefs.setEnabled(g.id, "quiet", false);
  await policeReposts(post(g, "quiet", "pub"), ["https://x.com/a/status/456"]);
  assert.equal(onDisk()[g.id]["x:456"], undefined, "/memory off is not recorded");
  prefs.deleteGuild(g.id);

  store.pruneExpiredSightings(NOW + 90 * DAY);
  assert.equal(onDisk()[g.id]["x:123"].length, 1, "keep through the 90-day boundary");
  assert.ok(store.pruneExpiredSightings(NOW + 90 * DAY + 1) >= 1);
  assert.deepEqual(onDisk()[g.id], {}, "expired records go, the setting stays");

  for (let i = 0; i < 8; i++) {
    store.recordSightings(g.id, ["x:9"], { messageId: `s${i}`, channelId: "pub", userId: "same", at: NOW + i });
  }
  const candidates = store.findSightings(g.id, "x:9", { at: NOW + 8 });
  assert.equal(candidates.length, store.MAX_TICKET_CANDIDATES);
  assert.deepEqual(candidates.map(s => s.m), ["s0", "s4", "s5", "s6", "s7"]);
  assert.equal(store.getRepostRanking(g.id, ["pub"], NOW + 8)[0].n, 7, "all seven self-reposts count");
}

function testRetention() {
  const g = freshGuild();
  const record = (key, age) => store.recordSightings(g.id, [key], {
    messageId: `s${nextId++}`, userId: "one", channelId: "pub", at: NOW - age,
  });
  const share = "short:threads/share/old";
  record("x:expired", 90 * DAY + 1);
  record(share, 89 * DAY);
  record("threads:post", 60 * DAY);
  record("short:threads/share/new", DAY);
  record("threads:post", 0);
  const rows = () => statement("SELECT post_key FROM repost_sightings WHERE guild_id=?").all(g.id);
  assert.equal(rows().length, 4, "a new message prunes only sightings older than 90 days");
  assert.deepEqual(store.pendingThreadsShares(g.id, NOW), ["short:threads/share/new"]);
  assert.ok(store.mergeThreadsShare(g.id, share, "threads:post"));
  assert.equal(store.getRepostRanking(g.id, ["pub"], NOW, 90)[0].n, 2, "merging keeps old sightings");
  assert.deepEqual(store.getRepostRanking(g.id, ["pub"], NOW), []);
  assert.throws(() => store.getRepostRanking(g.id, ["pub"], NOW, 91), RangeError);
  assert.equal(eraseUserData(g.id, "one").reposts, 4);
  assert.deepEqual(rows(), []);
}

function testRankingIntent() {
  for (const text of [
    "統計一下 誰是最會巡迴的", "誰最常海巡？", "這禮拜誰巡迴最多次",
    "誰被海巡警察抓最多次？", "誰最愛重複貼連結", "幫我統計一下大家的巡迴次數",
    "海巡排行榜", "重貼次數排名", "最會巡迴的是誰？", "谁最会巡回", "誰最常被海巡？",
  ]) assert.ok(parseRepostRankingRequest(text), text);
  for (const [text, days] of [
    ["這禮拜誰巡迴最多次", 7], ["巡迴週榜", 7], ["海巡周榜", 7], ["最近七天誰最會巡迴", 7],
    ["巡迴月榜", 30], ["海巡排行榜", 30], ["近三個月誰重貼最多", 90], ["巡迴季榜", 90],
    ["重貼近 ９０ 天排行榜", 90], ["近 14 天誰最會巡迴", 14], ["巡迴一週排行榜", 7],
    ["巡迴近一個月排行", 30], ["統計一下近三個月的巡迴次數", 90],
  ]) assert.equal(parseRepostRankingRequest(text)?.days, days, text);
  for (const text of [
    "誰是最會唱歌的？", "誰最愛巡迴犬", "誰的巡迴演唱會場次最多？", "世界巡迴賽排名",
    "統計一下誰最常去露營", "怎麼開海巡警察", "剛剛又重貼了", "巡迴犬最會做什麼", "誰的文被重貼最多？",
    "月榜", "本季誰唱最多", "誰的世界巡迴演唱會近 30 天場次最多",
  ]) assert.equal(parseRepostRankingRequest(text), null, text);
}

function rankingQuery(g) {
  return async (text = "統計一下 誰是最會巡迴的", channel = "pub") => {
    const message = post(g, "reader", channel);
    message.content = `<@!99>  ${text}`;
    const before = g.sent.length;
    await handleMention(message, { user: { id: "99" } });
    assert.equal(g.sent.length, before + 1);
    assert.deepEqual(g.sent.at(-1).allowedMentions, { parse: [], repliedUser: false });
    return g.sent.at(-1).content;
  };
}

async function testRankingPeriods() {
  const g = freshGuild();
  const ask = rankingQuery(g);
  for (const age of [89, 60, 20, 8, 2, 0]) {
    await policeReposts(post(g, "123", "pub", age * DAY), [URL_A]);
  }
  assert.equal(g.sent.length, 2, "only the last two gaps are within the ticket window");
  assert.match(await ask(), /近 30 天.*\n#1 <@123>.*3 次/);
  assert.match(await ask("巡迴週榜"), /近 7 天.*\n#1 <@123>.*1 次/);
  assert.match(await ask("海巡月榜"), /近 30 天.*\n#1 <@123>.*3 次/);
  assert.match(await ask("巡迴季榜"), /近 90 天.*\n#1 <@123>.*5 次/);
  assert.match(await ask("最近 14 天誰重貼最多？"), /近 14 天.*\n#1 <@123>.*2 次/);
  assert.match(await ask("近 1 天誰最會巡迴"), /近 1 天.*沒有/);
  assert.match(await ask("近 91 天誰最會巡迴"), /1 到 90 天/);
  assert.match(await runWithLanguage("en", () => ask("巡迴季榜")), /last 90 days/);
  store.setRepostPolice(g.id, false);
  assert.deepEqual(store.getRepostRanking(g.id, ["pub"], NOW, 90), []);
}

async function testRanking() {
  const g = freshGuild();
  const ask = rankingQuery(g);
  assert.match(await ask(), /近 30 天.*沒有.*重貼/);
  const b = "https://x.com/b/status/456";
  await policeReposts(post(g, "101", "pub2", 4 * HOUR), [URL_A, b]);
  await policeReposts(post(g, "102", "pub", 3 * HOUR), [URL_A, b]);
  await policeReposts(post(g, "101", "pub2", 2 * HOUR), [b]);
  await policeReposts(post(g, "102", "pub", HOUR), ["https://twitter.com/z/status/123"]);
  await policeReposts(post(g, "103", "pub"), [URL_A]);
  const ranking = await ask();
  assert.match(ranking, /近 30 天.*重貼/);
  assert.match(ranking, /#1 <@102>.*2 次\n#2 <@101>.*1 次\n#2 <@103>.*1 次/);
  assert.match(await runWithLanguage("en", () => ask("海巡排行榜")), /Reposts/);
  eraseUserData(g.id, "102");
  assert.doesNotMatch(await ask("誰重貼最多？"), /<@102>/);

  // A hidden original must not change anyone's rank, even when the asker
  // personally has access to it. A hidden repeat must not appear either.
  g.modIds.add("reader");
  g.modIds.add("bot");
  g.addChannel("restricted", { overwrites: [{ id: "mod", deny: [ReadMessageHistory] }] });
  const record = (key, userId, channelId, age = HOUR) => store.recordSightings(g.id, [key], {
    messageId: `s${nextId++}`, userId, channelId, at: NOW - age,
  });
  const baseline = await ask();
  record("x:private", "201", "priv", 2 * HOUR);
  record("x:private", "202", "pub");
  record("x:123", "203", "restricted");
  record("x:123", "204", "priv");
  record("x:123", "205", "deleted-channel");
  assert.equal(await ask(), baseline);
  assert.match(await ask("巡迴排行榜", "priv"), /<@204>/);
  g.modIds.delete("reader");
  assert.match(await ask("巡迴排行榜", "priv"), /查不到/);

  record("x:expired", "301", "pub", 90 * DAY + HOUR);
  record("x:expired", "302", "pub", 90 * DAY + HOUR);
  record("x:expired", "303", "pub");
  record("x:consent", "304", "pub", 2 * HOUR);
  record("x:consent", "305", "pub");
  prefs.setEnabled(g.id, "304", false);
  assert.equal(await ask(), baseline);
  prefs.setEnabled(g.id, "304", true);
  assert.equal(await ask(), baseline, "re-enabling memory does not revive old sightings");

  store.setRepostPolice(g.id, false);
  assert.match(await ask(), /海巡警察.*關閉/);
}

async function testCommand() {
  const guildId = "repost-cmd";
  const run = async (mode, perms = []) => {
    let content;
    await handleInteraction({
      commandName: REPOST_POLICE_COMMAND.name, guildId, user: { id: "admin" },
      member: { permissions: bits(perms) }, inGuild: () => true,
      isChatInputCommand: () => true, isButton: () => false, isStringSelectMenu: () => false,
      isMessageContextMenuCommand: () => false, isContextMenuCommand: () => false,
      isAutocomplete: () => false, isModalSubmit: () => false,
      options: { getString: () => mode },
      reply: async (p) => { content = p.content; },
    }, {});
    return content;
  };
  assert.match(await run(null), /海巡警察：開啟[\s\S]*7 天內重貼[\s\S]*保留 90 天[\s\S]*預設查近 30 天/);
  assert.match(await run("off"), /需要「管理伺服器」/);
  assert.equal(store.isRepostPoliceOn(guildId), true);
  await run("on", [ManageGuild]);
  closeDatabase();
  assert.equal(store.isRepostPoliceOn(guildId), true, "survives a restart");
  assert.match(await run(null), /海巡警察：開啟/);
  store.recordSightings(guildId, ["x:1"], { messageId: "m", channelId: "c", userId: "u", at: NOW });
  await run("off", [ManageGuild]);
  assert.equal(store.isRepostPoliceOn(guildId), false);
  assert.equal(statement("SELECT count(*) n FROM repost_sightings WHERE guild_id=?").get(guildId).n, 0);
}

async function main() {
  try {
    testKeys();
    await testTickets();
    await testVisibility();
    await testData();
    testRetention();
    testRankingIntent();
    await testRankingPeriods();
    await testRanking();
    await testCommand();
    console.log("Repost police checks passed");
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
