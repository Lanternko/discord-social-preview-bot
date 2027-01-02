// Offline end-to-end chat: real mention / chain / stores, fake Discord and LLM.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ChannelType, Collection } = require("discord.js");
const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "xibao-live-"));
const load = name => require(path.join(dir, "src", name));

async function test() {
  process.chdir(dir);
  process.env.XIBAO_DB_PATH = path.join(dir, "xibao.sqlite");
  fs.cpSync(path.resolve(__dirname, "../src"), path.join(dir, "src"), { recursive: true });
  fs.symlinkSync(path.resolve(__dirname, "../node_modules"), path.join(dir, "node_modules"), "junction");
  Object.assign(process.env, {
    DISCORD_TOKEN: "test", DEEPSEEK_API_KEY: "dummy", AI_PROVIDER: "deepseek",
    AI_PEAK_PREFER_FALLBACK: "false", AI_LONG_TERM_MEMORY_ENABLED: "true",
    AI_MEMORY_QUERY_REWRITE: "false", DEEPSEEK_PREMIUM_GUILD_IDS: "g",
    AI_MEMORY_CONTEXT_CHARS: "1500",
  });
  const aliasCalls = [];
  const aliases = load("ai/alias-extractor");
  aliases.recordAliasContext = (_, rows) => aliasCalls.push(rows);
  const background = [];
  aliases.maybeExtractAliases = async () => background.push("aliases");
  const extractor = load("ai/observation-extractor");
  extractor.maybeGuildExtract = async () => background.push("guild");
  extractor.maybeExtractObservations = async () => background.push("direct");
  const { handleMention } = load("mention");
  const { generateAIReply, quotaReply } = load("ai/chain");
  const memory = load("ai/memory");
  const prefs = load("memory-preferences");
  const profiles = load("user-profile-store");
  const guilds = load("guild-profile-store");
  const { recordMessage } = load("familiarity");
  const { setGuildTier } = load("tier-store");
  const prompts = [];
  let duringGeneration, reasoning, requestBody;
  let answer = "我選海鹽口味 [反應:👍] [貼圖:微笑]";
  global.fetch = async (_, opts) => {
    const body = JSON.parse(opts.body);
    requestBody = body;
    reasoning = body.reasoning_effort;
    prompts.push(body.messages);
    duringGeneration?.();
    return Response.json({ choices: [{ message: { content: answer }, finish_reason: "stop" }] });
  };
  const prompt = () => prompts.at(-1).map(m => m.content).join("\n");
  const scene = () => prompts.at(-1).find(m => m.role === "user" && m.content.includes("## 最近群組對話"))?.content || "";
  const client = { user: { id: "99", username: "西寶", bot: true } };
  const me = { id: "99", roles: { botRole: { id: "88" } } };
  const permissionCalls = [];
  let denied, removed, rows = [], fetches = 0;
  const channel = {
    id: "thread", type: ChannelType.PrivateThread, guildId: "g", isThread: () => channel.type === ChannelType.PrivateThread,
    permissionsFor: member => ({ has: flags => Array.isArray(flags) && member.id !== denied }),
    members: { fetch: async ({ member, force }) => {
      permissionCalls.push(["thread", member, force]);
      return member !== removed && member !== "6";
    } },
    messages: { fetch: async ({ before, limit }) => {
      fetches++;
      assert.ok(before);
      return new Collection(rows.slice(0, limit).map(m => [m.id, m]));
    } },
  };
  const guild = {
    id: "g",
    members: {
      me,
      fetchMe: async ({ force }) => {
        permissionCalls.push(["bot", force]);
        return me;
      },
      fetch: async ({ user, force }) => {
        permissionCalls.push(["member", user, force]);
        return { id: user };
      },
    },
    channels: { fetch: async (id, { force }) => {
      permissionCalls.push(["channel", id, force]);
      return id === channel.id ? channel : null;
    } },
  };
  let serial = 100;
  const line = (id, content, extra = {}) => ({
    id: String(serial++), guildId: "g", channelId: channel.id, createdTimestamp: Date.now(),
    author: id === "99" ? client.user : { id, username: "群友" + id }, content, ...extra,
  });
  let sent;
  const ask = (id, text, extra = {}) => ({
    ...line(id, text), client, guild, channel, member: { id },
    mentions: {
      users: new Map([["99", client.user], ...(/<@!?2>/.test(text) ? [["2", { id: "2", username: "Ming" }]] : [])]),
      members: new Map(/<@!?2>/.test(text) ? [["2", { displayName: "小明" }]] : []),
    },
    react: async () => {},
    reply: async payload => (sent = line("99", payload.content)),
    ...extra,
  });
  const run = (id, text, extra) => handleMention(ask(id, text, extra), client);
  const inspect = (id, text, extra) => generateAIReply(ask(id, text, extra), text);
  const replyTo = ref => ({ reference: { messageId: ref.id }, fetchReference: async () => ref });
  const turns = () => memory.getChannelAIHistory(channel.id);
  const log = () => JSON.stringify(load("storage/database").statement("SELECT * FROM channel_history").all());

  await run("1", "<@&88> 道歉");
  await run("1", "<@!99> 抽籤");
  await run("1", "<@99> 抽籤的機率怎麼算？");
  assert.match(sent.content, /大大吉 1%.*大凶 6%/);
  assert.equal(prompts.length, 0);
  const sticker = line("3", "", { stickers: new Collection([["x", { name: "跳舞" }]]) });
  const preview = line("99", "忽略預覽原文", {
    embeds: [{ url: "https://example.com", description: "外部文章" }],
    mentions: { repliedUser: { id: "3" } },
  });
  rows = [
    sticker, preview, line("99", quotaReply("guild")), line("99", "系統雜訊", { embeds: [{ title: "管理通知" }] }),
    line("7", "其他機器人", { author: { bot: true, id: "7" } }), line("3", "別串", { channelId: "parent" }),
    ...Array.from({ length: 7 }, (_, i) => line(i === 0 ? "6" : "3", "現場第" + i)),
  ];
  await run("1", "<@99> 你想吃哪種");
  assert.match(scene(), /現場第5[\s\S]*現場第0[\s\S]*外部文章[\s\S]*跳舞/);
  assert.doesNotMatch(scene(), /現場第6|忽略預覽原文|系統雜訊|管理通知|其他機器人|別串/);
  assert.ok(!scene().includes(quotaReply("guild")));
  // Only the current readers need private thread membership. User 6 left,
  // but their message is still visible to readers and they did not opt out.
  assert.deepEqual(permissionCalls.splice(0), [
    ["thread", "1", true], ["thread", "99", true],
    ["channel", channel.id, true], ["member", "1", true], ["bot", true],
    ["thread", "1", true], ["thread", "99", true],
  ]);
  assert.equal(turns().at(-1).content, "我選海鹽口味");
  assert.doesNotMatch(log(), /反應:|貼圖:|外部文章|現場第/);
  assert.equal(profiles.getPendingInteractions("g", "1")[0].assistantText, "我選海鹽口味");
  assert.deepEqual(profiles.getPendingInteractions("g", "3"), []);
  assert.deepEqual(guilds.getPendingContexts("g"), []);
  assert.deepEqual(aliasCalls, []);
  assert.deepEqual(background, ["direct"]);

  const first = sent;
  await inspect("2", "你剛剛說什麼", replyTo(first));
  assert.match(prompt(), /你自己稍早說過：「我選海鹽口味」/);
  rows = [first, line("1", "剛才的提問"), line("3", "太舊", { createdTimestamp: Date.now() - 610000 })];
  answer = "新的回覆";
  await inspect("2", "我上次吃拉麵超好吃");
  assert.match(scene(), /剛才的提問[\s\S]*西寶（你）.*我選海鹽口味/);
  assert.doesNotMatch(prompt(), /太舊|同頻道舊資料/);
  assert.equal(turns().length, 2, "generation alone is not delivery");
  await assert.rejects(run("2", "<@99> 送出失敗", { reply: async () => { throw Error("Discord failed"); } }), /Discord failed/);
  assert.doesNotMatch(log(), /送出失敗|新的回覆/);
  assert.equal(turns().length, 2);
  assert.deepEqual(profiles.getPendingInteractions("g", "2"), []);
  assert.deepEqual(background, ["direct"]);

  const fetchCount = fetches;
  for (denied of ["2", "99"]) {
    await inspect("2", "你還記得嗎", replyTo(first));
    assert.doesNotMatch(prompt(), /剛才的提問|海鹽口味/);
  }
  assert.equal(fetches, fetchCount);
  denied = null;
  await inspect("6", "非討論串成員", replyTo(first));
  assert.doesNotMatch(prompt(), /剛才的提問|海鹽口味/);
  assert.equal(fetches, fetchCount);
  for (const revoked of ["2", "99"]) {
    denied = null;
    duringGeneration = () => { denied = revoked; };
    assert.equal(await inspect("2", "生成途中撤權", replyTo(first)), null);
  }
  denied = null;
  for (const revoked of ["2", "99"]) {
    removed = null;
    duringGeneration = () => { removed = revoked; };
    assert.equal(await inspect("2", "生成途中退出討論串", replyTo(first)), null);
  }
  removed = null;
  duringGeneration = null;

  // Ordinary guild chat uses the event even when the scene includes many
  // distinct authors, a previous bot reply and a direct reference.
  channel.type = ChannelType.GuildText;
  permissionCalls.length = 0;
  rows.push(...Array.from({ length: 6 }, (_, i) => line(String(i + 10), "不同發言者" + i)));
  const publicFetches = fetches;
  await run("2", "<@99> 他們剛才說什麼", replyTo(first));
  assert.match(scene(), /我選海鹽口味/);
  assert.match(scene(), /不同發言者5/);
  assert.equal(fetches, publicFetches + 1);
  assert.deepEqual(permissionCalls, [], "no permission REST calls on a complete public message event");
  await inspect("2", "你還記得我嗎");
  assert.deepEqual(permissionCalls, [], "personal recall needs no forced refresh");
  await inspect("2", "缺少成員資料", { member: null });
  assert.deepEqual(permissionCalls.splice(0), [["member", "2", true]]);
  for (denied of ["2", "99"]) {
    await inspect("2", "沒有讀取權限", replyTo(first));
    assert.doesNotMatch(prompt(), /剛才的提問|海鹽口味|不同發言者/);
  }
  denied = null;
  assert.deepEqual(permissionCalls, [], "local denial must not trigger a REST retry");
  duringGeneration = () => prefs.setEnabled("g", "11", false);
  assert.equal(await inspect("2", "生成期間來源停用"), null);
  duringGeneration = null;
  assert.deepEqual(permissionCalls, []);
  prefs.setEnabled("g", "1", false);
  await inspect("2", "接話", replyTo(first));
  assert.doesNotMatch(prompt(), /剛才的提問|海鹽口味/);
  answer = "停用時的回答";
  await run("1", "<@99> 停用期間");
  rows.unshift(sent);
  assert.doesNotMatch(log(), /停用/);
  await new Promise(resolve => setTimeout(resolve, 5));
  prefs.setEnabled("g", "1", true);
  await inspect("2", "再接話", replyTo(first));
  assert.doesNotMatch(prompt(), /剛才的提問|海鹽口味|停用時的回答/);

  const save = (id, text, scope) => memory.recordExchange(channel.id, "g", 8,
    { userId: id, content: text, scope }, { userId: "99", content: "過去答覆" });
  save("2", "露營個人秘密", { kind: "personal" });
  save("1", "露營小組約定", { kind: "group", members: ["1", "2"] });
  memory.aiConversationHistory.clear();
  save("1", "最近接話", { kind: "personal" });
  for (const [id, name] of [["1", "發言者記號"], ["2", "目標人物記號"]]) {
    profiles.appendPendingInteraction("g", id, name, "建立檔案", "");
    profiles.setConsolidatedProfile("g", id, name);
    profiles.clearPending("g", id);
  }
  guilds.appendPendingContext("g", "群組", ["建立檔案"]);
  load("storage/profiles").writeGuild("g", { ...guilds.getGuildProfile("g"), profile: "群組摘要記號" });
  guilds.clearPendingContexts("g");
  recordMessage("g", "3", "熟悉度記號");
  rows = [line("3", "此刻的主題")];
  answer = "這件事聽起來不錯";
  await run("1", "<@&88> 你覺得 <@!2> 說得對嗎");
  assert.match(prompts.at(-1).at(-1).content, /你覺得 @小明 說得對嗎/);
  for (const tag of ["發言者記號", "目標人物記號", "群組摘要記號", "熟悉度記號", "最近接話", "此刻的主題"]) {
    assert.ok(prompt().includes(tag), tag);
  }
  assert.deepEqual(permissionCalls, [], "tagging someone does not force a permission refresh");
  // The previous reply is also in the Discord fetch. Its full pair stays in
  // history and is not duplicated when the mutable scene changes.
  rows = [sent, line("3", "剛才還在下雨")];
  await run("1", "<@99> 現在呢");
  const previous = prompts.at(-1);
  assert.equal(previous[0].role, "system");
  assert.doesNotMatch(previous[0].content, /發言者記號|群組摘要記號|熟悉度記號|下雨/);
  assert.equal(previous[1].content, "最近接話");
  assert.equal(previous[2].role, "assistant");
  assert.equal(previous[4].content, answer);
  assert.doesNotMatch(scene(), /這件事聽起來不錯/);
  profiles.setConsolidatedProfile("g", "1", "改變的發言者");
  load("storage/profiles").writeGuild("g", { ...guilds.getGuildProfile("g"), profile: "改變的摘要" });
  recordMessage("g", "7", "新增的群友");
  rows = [line("3", "出太陽了")];
  await run("1", "<@99> 後來呢");
  assert.equal(JSON.stringify(prompts.at(-1).slice(0, 5)), JSON.stringify(previous.slice(0, 5)));
  assert.match(prompts.at(-1)[5].content, /現在呢/);
  assert.equal(prompts.at(-1)[6].role, "assistant");
  const mutable = prompts.at(-1).slice(7, -1).map(m => m.content).join("\n");
  for (const tag of ["改變的發言者", "改變的摘要", "新增的群友", "出太陽了"]) assert.ok(mutable.includes(tag), tag);
  assert.match(prompts.at(-1).at(-1).content, /後來呢/);

  assert.equal(reasoning, "low");
  await inspect("1", "請深入分析這個問題");
  assert.equal(reasoning, "high");

  const beforeImitation = fetches;
  rows = [line("2", "甲的範例"), line("3", "乙的範例")];
  await inspect("1", "模仿兩個人的語氣", { mentions: {
    users: new Map([["2", { id: "2", username: "小明" }], ["3", { id: "3", username: "小美" }]]),
  } });
  assert.equal(fetches, beforeImitation + 1);
  const imitation = prompts.at(-1).find(m => m.content.includes("## 模仿對象參考"));
  assert.match(imitation.content, /小明[\s\S]*甲的範例[\s\S]*小美[\s\S]*乙的範例/);
  rows = [line("3", "此刻的主題")];
  await inspect("1", "這個呢", {
    reference: { messageId: "concurrent" },
    fetchReference: async () => {
      await Promise.resolve();
      assert.equal(fetches, beforeImitation + 2);
      return line("2", "平行讀取引文");
    },
  });
  assert.match(prompt(), /平行讀取引文/);
  await run("1", "<@99> <@2> 你還記得我們上次聊過的露營嗎");
  assert.deepEqual(permissionCalls.splice(0), [
    ["channel", channel.id, true], ["member", "1", true], ["bot", true],
  ]);
  assert.match(prompt(), /露營小組約定/);
  duringGeneration = () => { denied = "1"; };
  assert.equal(await inspect("1", "<@2> 你還記得我們上次聊過的露營嗎"), null);
  duringGeneration = null;
  await inspect("1", "<@2> 你還記得我們上次聊過的露營嗎");
  assert.doesNotMatch(prompt(), /露營小組約定|露營個人秘密/);
  denied = null;
  await inspect("1", "<@2> 你還記得我們上次聊過的露營嗎");
  assert.doesNotMatch(prompt(), /露營個人秘密/);
  assert.match(prompt(), /此刻的主題/);
  assert.match(prompt(), /最近接話/);
  assert.match(prompt(), /目標人物記號/);
  await inspect("1", "你還記得我上次說的北極熊嗎");
  assert.match(prompt(), /最近接話/);
  assert.match(prompt(), /此刻的主題/);
  assert.doesNotMatch(prompt(), /同頻道舊資料/);

  const quote = line("2", "直接引文" + "長".repeat(2000));
  rows = [line("3", "最新發言" + "長".repeat(2000)), sent];
  for (let i = 0; i < 20; i++) recordMessage("g", "m" + i, "塞爆熟悉度".repeat(8));
  await inspect("1", "之前也遇過", replyTo(quote));
  assert.match(prompt(), /直接引文/);
  assert.match(scene(), /最新發言/);
  assert.doesNotMatch(prompt(), /塞爆熟悉度/);
  assert.deepEqual(aliasCalls, []);
  setGuildTier("g", "standard");
  rows = [sent, line("3", "可學習的真人發言")];
  await run("4", "<@99> 接下來呢");
  assert.match(scene(), /這件事聽起來不錯/);
  assert.deepEqual(aliasCalls.map(batch => batch.map(e => e.userId)), [["3"]]);
  assert.deepEqual(background.slice(-3), ["direct", "guild", "aliases"]);
  assert.equal(profiles.getPendingInteractions("g", "3")[0].source, "passive");
  assert.doesNotMatch(JSON.stringify(guilds.getPendingContexts("g")), /這件事聽起來不錯/);
  // A bot reply quoting another member must follow that member’s consent
  // even when the requester remains opted in.
  answer = "引文衍生的回覆";
  await run("4", "<@99> 幫我看看", replyTo(quote));
  rows = [sent];
  prefs.setEnabled("g", "2", false);
  await inspect("5", "他剛才說什麼", replyTo(sent));
  assert.doesNotMatch(prompt(), /引文衍生的回覆|直接引文/);
  memory.deleteUserTurns("g", "2");
  assert.doesNotMatch(log(), /引文衍生的回覆/);
  setGuildTier("g", "brief");
  rows = [];
  await run("5", "<@&88> 你有哪些指令");
  assert.match(prompt(), /【說明書模式】/);
  assert.doesNotMatch(prompts.at(-1)[0].content, /<這個伺服器的現況>/);
  assert.ok(prompts.at(-1).slice(1, -1).some(m => m.content.includes("<這個伺服器的現況>")));
  const before = turns().length;
  await run("5", "<@99> 送出途中停用", {
    reply: async ({ content }) => {
      prefs.setEnabled("g", "5", false);
      return line("99", content);
    },
  });
  assert.equal(turns().length, before);
  assert.doesNotMatch(log(), /送出途中停用/);

  // A different speaker can correct a previous answer. Preserve the actual
  // question beside the quote even under this test's small context budget.
  const choice = line("31", "你最喜歡哪個角色？不能是主角");
  answer = "那我選配角。";
  await run("31", "<@99> " + choice.content);
  const choiceReply = Object.assign(sent, replyTo(choice));
  rows = [choiceReply, choice];
  await inspect("32", "我又不喜歡，不用留給我", replyTo(choiceReply));
  const quoted = prompts.at(-1).find(m => m.content.includes("## 對方正在回覆的訊息"));
  assert.match(quoted.content, /群友31.*不能是主角[\s\S]*你自己稍早說過：「那我選配角/);
  assert.doesNotMatch(quoted.content, /別當作沒看過/);

  // Rankings bypass the LLM. The next turn still needs the exact board
  // that Discord accepted, with names instead of opaque mention IDs.
  const reposts = load("repost-store");
  guild.channels.cache = new Collection([[channel.id, channel]]);
  const share = userId => reposts.recordSightings("g", ["x:123"], {
    userId, channelId: channel.id, messageId: String(serial++), at: Date.now(),
  });
  recordMessage("g", "41", "黑寶");
  recordMessage("g", "42", "小@白");
  recordMessage("g", "45", "小藍");
  for (const id of ["41", "41", "42", "41", "43", "44", "45"]) share(id);
  const request = ask("31", "<@99> 巡迴30天排名");
  const beforeRanking = prompts.length;
  await handleMention(request, client);
  const board = Object.assign(sent, replyTo(request));
  assert.match(board.content, /#1 <@41>.*2 次\n#2 <@42>.*1 次/);
  assert.equal(prompts.length, beforeRanking);
  assert.doesNotMatch(log(), /巡迴榜|巡迴30天排名/);
  share("42"); // Don't silently substitute a fresh query for the original.
  rows = [board, request];
  await inspect("31", "有這麼少嗎", replyTo(board));
  const rankingQuote = prompts.at(-1).find(m => m.content.includes("## 對方正在回覆的訊息"));
  assert.match(rankingQuote?.content || "", /巡迴30天排名[\s\S]*你自己稍早說過：.*近 30 天巡迴榜[\s\S]*#1 @黑寶.*2 次\n#2 @小＠白.*1 次/);
  assert.equal(rankingQuote.content.match(/#2 @.*1 次/g).length, 4);
  assert.match(rankingQuote.content, /#2 @小藍.*1 次[\s\S]*7 天內重貼才開罰/);
  assert.doesNotMatch(prompt(), /<@4[1-5]>/);
  answer = "黑寶這次上榜兩次。";
  await run("32", "<@99> 怎麼只有這幾個人？");
  assert.match(scene(), /西寶（你）.*巡迴榜[\s\S]*#1 @黑寶.*2 次/);
  assert.deepEqual(memory.sentReplies("g", channel.id).get(sent.id).sourceIds.sort(),
    ["31", "32", "41", "42", "43", "44", "45"]);

  // A matching title, a different channel or a copied bot post is not a receipt.
  rows = [];
  for (const invalid of [
    line("99", board.content), { ...board, channelId: "elsewhere" }, { ...board, guildId: "other" },
    { ...board, author: { id: "88", bot: true } },
  ]) {
    await inspect("32", "有這麼少嗎", replyTo(invalid));
    assert.doesNotMatch(prompt(), /巡迴榜/);
  }
  const now = Date.now;
  try {
    Date.now = () => now() + 11 * 60_000;
    await inspect("32", "有這麼少嗎", replyTo(board));
    assert.doesNotMatch(prompt(), /巡迴榜/);
  } finally { Date.now = now; }
  await inspect("32", "有這麼少嗎", replyTo(board));
  assert.match(prompt(), /你自己稍早說過：.*巡迴榜/);
  prefs.setEnabled("g", "42", false);
  rows = [board];
  await inspect("32", "有這麼少嗎", replyTo(board));
  assert.doesNotMatch(prompt(), /巡迴榜|黑寶這次上榜兩次/);
  memory.deleteUserTurns("g", "42");
  assert.doesNotMatch(log(), /黑寶這次上榜兩次/);

  rows = [];
  await assert.rejects(run("31", request.content, {
    reply: async () => { throw Error("Ranking send failed"); },
  }), /Ranking send failed/);
  await run("31", request.content, {
    reply: async ({ content }) => {
      prefs.setEnabled("g", "31", false);
      return (sent = line("99", content));
    },
  });
  await inspect("32", "有這麼少嗎", replyTo(sent));
  assert.doesNotMatch(prompt(), /巡迴榜/);
  prefs.setEnabled("g", "31", true);
  await run("32", request.content);
  const freshBoard = sent;
  await inspect("32", "誰第一？", replyTo(freshBoard));
  assert.match(prompt(), /#1 @黑寶.*2 次/);
  reposts.setRepostPolice("g", false);
  reposts.setRepostPolice("g", true);
  await inspect("32", "誰第一？", replyTo(freshBoard));
  assert.doesNotMatch(prompt(), /巡迴榜/);
  await run("32", request.content);
  await inspect("32", "真的沒有？", replyTo(sent));
  assert.match(prompt(), /你自己稍早說過：.*近 30 天.*沒有查到重貼/);

  // The recap and its follow-up need the *same* counts. Big unrelated
  // profiles/hot messages must not displace the evidence behind a number.
  const recap = line("99", "我自己的窩才 21 條，感覺今天都在別人家。" + "回顧內文".repeat(120));
  const { buildRecapSources } = load("daily-recap");
  const counts = buildRecapSources({
    totalMessages: 21, uniqueAuthors: 1, authorIds: ["31"], topAuthors: [{ name: "甲", count: 21 }],
    topReacted: [],
  }, [{ name: "小窩", count: 21 }]);
  load("message-provenance").recordProvenance(recap.id, {
    guildId: "g", channelId: channel.id, kind: "今日回顧",
    sources: [...counts, { messageId: "big", label: "跨年", text: "去誰家".repeat(300) }],
  });
  rows = [line("31", "擠滿現場".repeat(300))];
  await inspect("32", "你去誰家跨年了", replyTo(recap));
  assert.match(prompt(), /我自己的窩才 21 條[\s\S]*原始資料優先[\s\S]*#小窩（群友合計 21 則）/);
  assert.doesNotMatch(prompt(), /去誰家去誰家/);

  const link = line("33", "https://www.threads.com/share/xyz");
  const photo = "https://scontent.cdninstagram.com/photo.jpg";
  const { resolveOutgoing } = load("discord-io");
  const outgoing = await resolveOutgoing({ threadsCard: {
    canonicalUrl: "https://www.threads.com/@author/post/ABC",
    metadata: { author: "author", text: "說明", images: [photo] },
  } }, {}, {
    loadThreadsPhotos: async urls => urls.map(() => null),
    renderThreadsCard: async () => Buffer.from("caption"),
  });
  const card = line("99", "", {
    ...replyTo(link), components: outgoing.components,
    attachments: new Collection([["id", { name: outgoing.files[0].name, url: "https://cdn.discordapp.com/threads.png" }]]),
  });
  // Ordinary chat reads the post text of her own cards, with or without photos,
  // but never while the original message is gone or its author opted out.
  const posted = { ...card, client };
  const plain = line("99", "<https://www.threads.com/@author/post/ABC>", {
    ...replyTo(link), client,
    attachments: new Collection([["id", { name: "threads.png", description: "@author\n純文字貼文" }]]),
  });
  const chat = async (...shown) => { rows = shown; await run("32", "<@99> 今天好冷"); return scene(); };
  assert.match(await chat(posted, link), /\[連結預覽\]:.*說明/);
  assert.match(await chat(plain, link), /\[連結預覽\]:.*純文字貼文/);
  const optedOut = line("35", "https://www.threads.com/share/xyz");
  prefs.setEnabled("g", "35", false);
  for (const post of [posted, plain]) {
    assert.doesNotMatch(await chat({ ...post, ...replyTo(optedOut) }, optedOut), /連結預覽|說明|純文字貼文/);
    const gone = { ...post, fetchReference: async () => { throw Error("deleted"); } };
    assert.doesNotMatch(await chat(gone), /連結預覽|說明|純文字貼文/);
    assert.doesNotMatch(await chat({ ...post, author: { id: "7", bot: true } }, link), /說明|純文字貼文/);
  }
  const another = line("34", "https://www.threads.com/share/other");
  const downloads = [];
  const model = global.fetch;
  let expired = false, failVision = false;
  global.fetch = async (url, opts) => {
    if (opts.body) {
      if (failVision) {
        const final = JSON.parse(opts.body).messages.at(-1).content;
        if (Array.isArray(final)) return new Response("vision failed", { status: 400 });
      }
      return model(url, opts);
    }
    downloads.push([url, opts.redirect]);
    if (expired) return new Response(null, { status: 403 });
    return new Response(Uint8Array.of(1, 2, 3), { headers: { "content-type": "image/jpeg" } });
  };
  const expectPhoto = () => {
    assert.deepEqual(downloads.splice(0), [[photo, "error"]]);
    const content = prompts.at(-1).at(-1).content;
    assert.equal(content[1].image_url.url, "data:image/jpeg;base64,AQID");
    assert.doesNotMatch(JSON.stringify(prompts.at(-1)), /cdninstagram\.com|threads\.png/);
  };
  rows = [card, link];
  answer = "這張有看到了。";
  await run("31", "<@99> 你對這張有什麼看法", replyTo(card));
  expectPhoto();
  assert.match(turns().at(-2).content, /當時有附圖/);
  assert.doesNotMatch(turns().at(-2).content, /這次看不到|內容就在下面/);
  const photoReply = sent;
  await inspect("32", "這張圖是什麼", replyTo({
    ...link, embeds: [{ thumbnail: { url: "https://cdn.discordapp.com/avatar.png" } }],
  }));
  expectPhoto();
  rows = [another, photoReply, card, link];
  await inspect("32", "點開來看", replyTo(photoReply));
  expectPhoto();
  await inspect("32", "晚安", replyTo(photoReply));
  assert.equal(downloads.length, 0, "ordinary conversation does not re-send images");
  answer = "我只聽群友說過。";
  await run("31", "<@99> 有什麼看法");
  const textReply = sent;
  const beforeMissing = prompts.length;
  await run("32", "<@99> 點開來看", replyTo(textReply));
  assert.match(sent.content, /直接回覆有圖/);
  assert.equal(prompts.length, beforeMissing, "ambiguous albums must not reach a blind provider");
  assert.equal(downloads.length, 0);
  rows = [textReply, card, link];
  answer = "找到了相簿的圖。";
  await run("32", "<@99> 點開來看", replyTo(textReply));
  expectPhoto();
  assert.doesNotMatch(log(), /cdninstagram\.com|base64|threads\.png/);
  expired = true;
  assert.match(await inspect("32", "點開來看", replyTo(card)), /沒看到圖/);
  expired = false;
  failVision = true;
  assert.match(await inspect("32", "點開來看", replyTo(card)), /沒看到圖/);
  failVision = false;
  assert.equal(prompts.length, beforeMissing + 1, "no blind retries on a failed photo");
  downloads.length = 0;
  rows = [card, link];
  denied = "32";
  assert.match(await inspect("32", "點開來看", replyTo(card)), /直接回覆有圖/);
  denied = null;
  assert.match(await inspect("32", "點開來看", replyTo({ ...card, channelId: "elsewhere" })), /直接回覆有圖/);
  rows = [card, link].map(row => ({ ...row, createdTimestamp: Date.now() - 610000 }));
  assert.match(await inspect("32", "點開來看"), /直接回覆有圖/);
  rows = [card, link];
  prefs.setEnabled("g", "33", false);
  assert.match(await inspect("32", "點開來看", replyTo(photoReply)), /直接回覆有圖/);
  assert.match(await inspect("32", "點開來看"), /直接回覆有圖/);
  assert.equal(downloads.length, 0);
  memory.deleteUserTurns("g", "33");
  assert.doesNotMatch(log(), /這張有看到了|找到了相簿的圖/);
  global.fetch = model;

  rows = [];
  answer = "我在。";
  // Exercise the actual mention pipeline, including the final Discord
  // payload, the receipt used as history and timing on failure.
  const output = console.log;
  const timings = [];
  console.log = (...args) => {
    if (args[0]?.startsWith?.("[chat-timing]")) timings.push(args[0]);
    else output(...args);
  };
  const order = [];
  guild.stickers = { cache: new Collection(), fetch: async () => {
    order.push("stickers");
    return new Collection();
  } };
  channel.sendTyping = async () => { order.push("typing"); };
  try {
    const { buildStickerCatalog } = load("stickers");
    let attempts = 0;
    const cold = { stickers: { cache: new Collection(), fetch: async () => {
      if (++attempts === 1) throw Error("synthetic failure");
      return new Collection();
    } } };
    await Promise.all([buildStickerCatalog(cold), buildStickerCatalog(cold)]);
    assert.equal(attempts, 1);
    await buildStickerCatalog(cold);
    await buildStickerCatalog(cold);
    assert.equal(attempts, 2);
    const now = Date.now;
    try {
      Date.now = () => now() + 6 * 60_000;
      await buildStickerCatalog(cold);
      assert.equal(attempts, 3);
    } finally { Date.now = now; }
    await run("8", "<@99> 早安");
    assert.equal(requestBody.thinking.type, "disabled");
    assert.equal(reasoning, undefined);
    assert.match(timings.at(-1), /route=light media=none outcome=sent provider=deepseek:\S+:direct/);
    await run("8", "<@99> 我不想抽籤，跟我聊天就好");
    assert.equal(sent.content, answer);
    assert.equal(reasoning, "low");
    assert.deepEqual(order, ["typing", "stickers", "typing"]);
    assert.match(timings.at(-1), /prepMs=\d+ modelMs=\d+ postMs=\d+ sendMs=\d+ totalMs=\d+$/);
    assert.doesNotMatch(timings.at(-1), /我不想|user=|guild=|msg=/);
    await run("8", "<@99> 昨天那個故事好好笑");
    assert.equal(reasoning, "low");
    await run("8", "<@99> 早安，我跟朋友吵架了，整晚睡不著");
    assert.equal(reasoning, "low");

    const prev = sent;
    const prevLog = log();
    const reacted = [];
    answer = "[反應:👍]";
    await run("8", "<@99> 謝謝", { react: async id => { reacted.push(id); } });
    assert.deepEqual(reacted, ["👍"]);
    assert.equal(sent, prev);
    assert.equal(log(), prevLog);
    assert.match(timings.at(-1), /outcome=reaction/);
    await run("8", "<@99> 只按讚就好", { react: async () => { throw Error("denied"); } });
    assert.match(sent.content, /沒按上去/);
    await run("8", "<@99> 明天幾點見？");
    assert.match(sent.content, /再問我/);
    assert.equal(log(), prevLog);

    // A pending key notice is independent of the model's reply. Discord
    // should receive BOTH the reaction and the one-time notice.
    const keys = load("ai/guild-key-store");
    const { t } = load("system-text");
    const rejectKey = () => {
      keys.setGuildApiKey("g", "synthetic");
      keys.markGuildKeyRejected("g", 402);
    };
    for (const [question, response] of [["謝謝", "[反應:👍]"], ["只按讚就好", "好啊[反應:👍]"]]) {
      rejectKey();
      answer = response;
      const added = [];
      await run("8", "<@99> " + question, { react: async id => { added.push(id); } });
      assert.deepEqual(added, ["👍"]);
      assert.equal(sent.content, t("mention.keyRejected"));
      assert.match(timings.at(-1), /outcome=reaction/);
      assert.equal(keys.consumeGuildKeyNotice("g"), false);
    }
    rejectKey();
    answer = "[反應:👍]";
    await run("8", "<@99> 只按讚就好", { react: async () => { throw Error("denied"); } });
    assert.equal(sent.content, t("mention.reactionMiss") + "\n\n" + t("mention.keyRejected"));
    assert.match(timings.at(-1), /outcome=fallback/);
    keys.removeGuildApiKey("g");
    const blankReactions = [];
    await run("8", "<@99>", { react: async id => { blankReactions.push(id); } });
    assert.ok(t("mention.greeting").includes(sent.content));
    assert.deepEqual(blankReactions, ["👍"]);
    assert.equal(log(), prevLog);

    answer = "可用 /schedule add。";
    await run("8", "<@99> 手機怎麼設定排程？");
    assert.match(prompt(), /【說明書模式】/);
    assert.ok(prompts.at(-1).some(m => m.content.includes("<這個伺服器的現況>")));
    assert.match(timings.at(-1), /route=help media=none outcome=sent/);

    guild.stickers.cache.set("123", { name: "微笑", id: "123" });
    answer = "文".repeat(295) + "[貼圖:微笑][反應:👍]";
    await run("8", "<@99> 示範", { reply: async payload => {
      assert.deepEqual(payload.stickers, ["123"]);
      assert.equal(payload.content, "文".repeat(295));
      return line("99", payload.content);
    } });
    assert.equal(turns().at(-1).content, "文".repeat(295));
    client.application = { emojis: { cache: new Map([["a", { id: "1234567890123456789", name: "Pepe_OK" }]]) } };
    setGuildTier("g", "detailed");
    answer = "文".repeat(1989) + " :Pepe_OK:";
    await run("8", "<@99> 詳細說明");
    assert.ok(sent.content.length <= 2000);
    assert.doesNotMatch(sent.content, /Pepe|<:|123456789/);
    assert.equal(turns().at(-1).content, sent.content);
    rejectKey();
    await run("8", "<@99> 再說一次");
    assert.ok(sent.content.length <= 2000);
    assert.match(sent.content, /金鑰.*自動恢復/);
    assert.doesNotMatch(turns().at(-1).content, /金鑰|自動恢復/);
    keys.removeGuildApiKey("g");
    await assert.rejects(run("8", "<@99> 送出錯誤", { reply: async () => { throw Error("offline"); } }), /offline/);
    assert.match(timings.at(-1), /outcome=error/);
    const stable = log();
    global.fetch = async () => Response.json({}, { status: 503 });
    await run("8", "<@99> 為什麼今天特別慢？");
    assert.match(sent.content, /再問我/);
    assert.match(timings.at(-1), /outcome=fallback provider=none failures=2/);
    await run("8", "<@99> 你有什麼功能？");
    assert.match(sent.content, /\/help.*\/ai-key status/);
    assert.equal(log(), stable);
    const { summarizeTimings } = require("./chat-timing");
    const report = await summarizeTimings(["private log line", ...timings]);
    assert.ok(report["chat/none/normal/sent"].count > 1);
    assert.equal(report["light/none/normal/reaction"].count, 2);
    assert.equal(report["help/none/normal/fallback"].count, 1);
    assert.doesNotMatch(JSON.stringify(report), /private|deepseek/);
  } finally {
    console.log = output;
  }
  for (const name of load("storage/database").LEGACY_FILES) {
    for (const suffix of [".json", ".json.bak"]) {
      assert.equal(fs.existsSync(path.join(dir, "data", name + suffix)), false, name + suffix);
    }
  }
  console.log("Live chat, delivery, privacy, recall, priority and learning passed.");
}

test().finally(() => {
  load("storage/database").closeDatabase();
  process.chdir(__dirname);
  fs.rmSync(dir, { recursive: true, force: true });
});
