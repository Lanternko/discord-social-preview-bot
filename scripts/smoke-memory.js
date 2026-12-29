// Use a clean copy of src so no tests can change a real opt-out or chat log.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { MessageFlags, ChannelType, PermissionsBitField } = require("discord.js");
const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "xibao-memory-"));
process.chdir(dir);
process.env.XIBAO_DB_PATH = path.join(dir, "xibao.sqlite");
Object.assign(process.env, {
  DISCORD_TOKEN: "test", DEEPSEEK_API_KEY: "dummy", AI_PROVIDER: "deepseek",
  AI_PEAK_PREFER_FALLBACK: "false", AI_SEMANTIC_SEARCH: "true",
});
process.env.AI_LONG_TERM_MEMORY_ENABLED = "true";

async function test() {
  fs.cpSync(path.resolve(__dirname, "../src"), path.join(dir, "src"), { recursive: true });
  fs.symlinkSync(path.resolve(__dirname, "../node_modules"), path.join(dir, "node_modules"), "junction");
  const load = name => require(path.join(dir, "src", name));
  const calls = [];
  global.fetch = async (_, opts) => {
    calls.push(JSON.parse(opts.body).messages);
    return { ok: true, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: "知道了" }, finish_reason: "stop" }] }) };
  };
  const prefs = load("memory-preferences");
  const memory = load("ai/memory");
  const { handleMemoryCommand, MEMORY_COMMAND } = load("commands");
  const { eraseGuildData } = load("data-erasure");
  const { publicSource } = load("memory-access");
  const { fetchGroupContext } = load("ai/group-context");
  const profiles = load("user-profile-store");
  const familiarity = load("familiarity");
  const { ViewChannel, ReadMessageHistory } = PermissionsBitField.Flags;
  const read = new PermissionsBitField([ViewChannel, ReadMessageHistory]);
  const none = new PermissionsBitField();
  const guild = {
    id: "g", roles: { everyone: { id: "everyone" } },
    members: { me: { id: "bot" }, fetch: async ({ user }) => ({ id: user }), fetchMe: async () => ({ id: "bot" }) },
  };
  let denied, checks = 0;
  const channel = {
    id: "a", guildId: "g", type: ChannelType.GuildText,
    permissionsFor: m => m.id === denied ? none : read,
    permissionOverwrites: { cache: new (require("discord.js").Collection)() },
  };
  guild.channels = { fetch: async id => { checks++; return id === "a" ? channel : null; } };
  assert.ok(publicSource(channel, guild));
  channel.permissionOverwrites.cache.set("a", { deny: read });
  assert.ok(!publicSource(channel, guild));
  const run = async (id, sub, text = "", source = null, events = false) => {
    let out, deferred;
    assert.ok(MEMORY_COMMAND.options.some(o => o.name === sub));
    await handleMemoryCommand({
      guild, guildId: "g", channelId: source ? "b" : "a", inGuild: () => true, user: { id },
      options: { getSubcommand: () => sub, getString: () => text,
        getChannel: () => source && { id: source }, getBoolean: () => events },
      reply: arg => { assert.equal(arg.flags, MessageFlags.Ephemeral); out = arg.content; },
      deferReply: arg => { assert.equal(arg.flags, MessageFlags.Ephemeral); deferred = true; },
      editReply: arg => { assert.ok(deferred); out = arg.content; },
    });
    return out;
  };
  const save = (id, text) => memory.recordExchange("a", "g", 8, { userId: id, content: text }, { userId: "bot", content: "收到" });
  save("1", "上次約在東京車站");
  save("2", "東京車站的秘密");
  assert.match(await run("1", "search", "東京車站", "a"), /上次約在/);
  assert.doesNotMatch(await run("1", "search", "東京車站", "a"), /秘密/);
  for (denied of ["1", "bot"]) assert.match(await run("1", "search", "東京車站", "a"), /權限/);
  denied = null;
  assert.match(await run("1", "search", "東京車站", "unknown"), /權限/);
  channel.guildId = "other";
  assert.match(await run("1", "search", "東京車站", "a"), /權限/);
  channel.guildId = "g";
  const fetch = guild.channels.fetch;
  checks = 0;
  guild.channels.fetch = id => { if (checks) denied = "1"; return fetch(id); };
  assert.match(await run("1", "search", "東京車站", "a"), /權限/);
  guild.channels.fetch = fetch;
  denied = null;
  assert.match(await run("1", "event", "週五晚上一起去海邊"), /已記下/);
  assert.match(await run("2", "search", "海邊", "a", true), /週五晚上/);
  const ask = (id, content) => load("ai/chain").generateAIReply({
    channelId: "a", guildId: "g", channel, guild, member: { id }, author: { id, username: "甲" },
    content, client: { user: { id: "bot" } }, id: "123",
  }, content);
  assert.equal(calls.length, 0, "slash operations must not call a chat provider");
  await ask("2", "之前的共同事件有哪些？");
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(calls[0]), /週五晚上/);
  assert.doesNotMatch(JSON.stringify(calls[0]), /東京車站/);
  denied = "2";
  await ask("2", "之前的共同事件有哪些？");
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /週五晚上/);
  denied = null;
  const opts = { guildId: "g", channelId: "a", scope: { kind: "channel" }, userId: "2",
    recall: true, query: "共同事件有哪些", maxChars: 600, maxTurns: 3, maxHits: 2, eventsOnly: true };
  assert.match((await memory.lookupConversation(opts)).block, /週五晚上/);
  for (const override of [{ guildId: "x" }, { channelId: "b" }, { scope: { kind: "personal" } }]) {
    assert.equal((await memory.lookupConversation({ ...opts, ...override })).hits, 0);
  }
  const near = await memory.lookupConversation({ ...opts, query: "沙灘聚會" }, async (_, rows) => {
    assert.equal(rows.length, 1);
    assert.doesNotMatch(rows.join(""), /車站/);
    return [0.8];
  });
  assert.match(near.block, /語意近似/);
  assert.equal((await memory.lookupConversation({ ...opts, query: "打電動" }, () => [0.1])).hits, 0);
  if (process.env.TEST_MEMORY_MODEL === "true") {
    const scores = await load("ai/semantic-search").semanticScores("出國度假", ["我打算去海外旅遊", "今天只吃水餃"]);
    assert.ok(scores[0] > 0.52 && scores[1] < 0.52, String(scores));
  }
  profiles.appendPendingInteraction("g", "1", "甲", "會被刪除", "好");
  familiarity.recordMessage("g", "1", "甲");
  assert.match(await run("1", "off"), /持續停用/);
  assert.match(await run("1", "status"), /已停用/);
  assert.equal(prefs.allowed("other", "1"), true);
  execFileSync(process.execPath, ["-e", "if(require('./src/memory-preferences').allowed('g','1'))process.exit(1)"], { cwd: dir });
  assert.equal((await memory.lookupConversation(opts)).hits, 0);
  assert.match(await run("1", "event", "不留紀錄"), /已停用/);
  await ask("1", "不留紀錄");
  assert.equal(calls.length, 3);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /東京車站|週五晚上/);
  save("1", "不留紀錄");
  const log = JSON.stringify(load("storage/database").statement("SELECT * FROM channel_history").all());
  assert.doesNotMatch(log, /不留紀錄|上次約在|週五晚上/);
  assert.match(log, /車站的秘密/);
  assert.equal(profiles.appendPendingInteraction("g", "1", "甲", "拒絕", "好"), false);
  familiarity.recordMessage("g", "1", "甲");
  assert.equal(familiarity.getFamiliarityRoster("g").length, 0);
  const prior = { guildId: "g", author: { id: "1" }, content: "不留紀錄", createdTimestamp: Date.now() - 100 };
  channel.messages = { fetch: async () => new Map([["1", prior]]) };
  assert.deepEqual(await fetchGroupContext(channel, 3), []);
  await run("1", "on");
  assert.deepEqual(await fetchGroupContext(channel, 3), []);
  assert.equal(profiles.getUserProfile("g", "1"), null);
  save("1", "重新開始");
  assert.match(await run("1", "search", "重新開始"), /重新開始/);
  await run("1", "event", "週末種花");
  const raced = await memory.lookupConversation({ ...opts, query: "園藝課" }, async () => {
    await run("1", "off");
    return [0.9];
  });
  assert.equal(raced.hits, 0, "erasure invalidates in-flight retrieval");
  eraseGuildData("g");
  assert.deepEqual(prefs.listGuildIds(), []);
  console.log("Memory controls, search, permission revocation, events and opt-out passed.");
}
test().finally(() => {
  process.chdir(__dirname);
  fs.rmSync(dir, { recursive: true, force: true });
});
