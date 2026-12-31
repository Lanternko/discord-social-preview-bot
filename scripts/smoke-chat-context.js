// Synthetic Discord scene + real, in-memory search. No model or network.
const assert = require("node:assert/strict");
process.env.XIBAO_DB_PATH = ":memory:";
process.env.DISCORD_TOKEN = "offline";
process.env.AI_LONG_TERM_MEMORY_ENABLED = "true";
process.env.AI_MEMORY_CONTEXT_CHARS = "3000";
global.fetch = () => { throw Error("Unexpected network call"); };
const { readScene, buildReplyContext } = require("../src/ai/chat/context-builder");
const { buildGroupContextBlock } = require("../src/ai/group-context");
const { fitLiveContext, LIVE_WINDOW_MS } = require("../src/ai/chat/live-context");
const { wantsRecall } = require("../src/ai/chat/intent");
const { getTierConfig } = require("../src/tier-config");
const { closeDatabase } = require("../src/storage/database");
const memory = require("../src/ai/memory");
const prefs = require("../src/memory-preferences");

const guildId = "guild";
const channelId = "room";
const line = (id, name, content, extra = {}) => ({
  id, author: { id: name, username: name }, createdTimestamp: Date.now(),
  guildId, channelId, content, ...extra,
});
let rows = [];
let reads = 0;
const channel = {
  id: channelId, guildId,
  messages: { fetch: async () => {
    reads++;
    return new Map(rows.toReversed().map(row => [row.id, row]));
  } },
};

async function ask(text, count = 8) {
  const message = line("current", "小白", text, { client: { user: { id: "bot" } } });
  const tierConfig = { ...getTierConfig(guildId), groupContextCount: count, learnGroupContext: true };
  const access = { channel };
  const before = reads;
  const sceneData = await readScene(message, text, access, tierConfig);
  const context = await buildReplyContext(message, text, {
    sceneData, access, tierConfig, includeHistory: true, intentText: text, images: [],
  });
  assert.equal(reads, before + 1);
  return {
    ...context, entries: sceneData.liveContextEntries,
    prompt: context.turns.map(turn => turn.content).join("\n"),
  };
}

async function test() {
  const pizza = line("pizza-id", "小明", "晚餐吃披薩？");
  const movie = line("movie-id", "小花", "九點看電影嗎？");
  // No reply ping. The two cases differ only in the reference's message ID.
  const yes = (target, ref = {}) => line("reply-id", "小林", "好啊", {
    reference: { type: 0, messageId: target.id, channelId, guildId, ...ref },
    fetchReference: async () => assert.fail("Do not fetch another member's reply"),
  });
  const question = "小林答應了什麼？";
  rows = [pizza, movie, yes(pizza)];
  const dinner = await ask(question);
  assert.match(dinner.prompt, /#1 \[小明\]: 晚餐吃披薩？[\s\S]*#3（回覆 #1） \[小林\]: 好啊/);
  assert.doesNotMatch(dinner.prompt, /pizza-id|movie-id|reply-id/);
  assert.equal(dinner.learningEntries.at(-1).line, "[小林]: 好啊");
  assert.equal(dinner.learningEntries.at(-1).content, "好啊");
  assert.equal(dinner.learningEntries.at(-1).replyToUserId, null);
  rows = [pizza, movie, yes(movie)];
  assert.match((await ask(question)).prompt, /#3（回覆 #2） \[小林\]/);
  rows = [pizza, { ...movie, author: pizza.author }, yes(movie)];
  assert.match((await ask(question)).prompt, /#2 \[小明\]: 九點看電影嗎？[\s\S]*#3（回覆 #2）/);

  // Neither a hidden parent nor a stale pointer may reappear after fitting
  // the budget or after removing a bot answer already in the history.
  const plain = buildGroupContextBlock(dinner.entries.map(e => e.line));
  const limited = fitLiveContext(dinner.entries, plain.length, buildGroupContextBlock);
  assert.ok(limited.block.length <= plain.length);
  assert.match(limited.block, /小林/);
  assert.doesNotMatch(limited.block, /披薩|回覆 #/);
  for (const ref of [{ type: 1 }, { channelId: "other" }, { guildId: "other" }]) {
    rows = [pizza, movie, yes(pizza, ref)];
    assert.doesNotMatch((await ask(question)).prompt, /回覆 #/);
  }
  rows = [pizza, movie, yes(pizza)];
  assert.doesNotMatch((await ask(question, 2)).prompt, /小明|披薩|回覆 #/);
  rows = [{ ...pizza, createdTimestamp: Date.now() - LIVE_WINDOW_MS - 100 }, movie, yes(pizza)];
  assert.doesNotMatch((await ask(question)).prompt, /小明|披薩|回覆 #/);
  prefs.setEnabled(guildId, "小明", false);
  rows = [pizza, movie, yes(pizza)];
  assert.doesNotMatch((await ask(question)).prompt, /小明|披薩|回覆 #/);

  const save = (content, id = "小白", room = channelId) => memory.recordExchange(room, guildId, 8,
    { userId: id, content, scope: { kind: "personal" } },
    { userId: "bot", messageId: "bot-answer", content: "我會帶相機" });
  save("週五晚上七點在海邊集合");
  const own = line("bot-answer", "bot", "西寶的原始文字");
  rows = [own, movie, yes(own)];
  const dedup = await ask(question);
  assert.match(dedup.prompt, /我會帶相機/);
  assert.doesNotMatch(dedup.prompt, /西寶的原始文字|回覆 #/);

  rows = [];
  save("推薦北門的秋葉拉麵店");
  save("在禁區集合，順便推薦禁區拉麵店", "其他人");
  save("在禁區集合，順便推薦禁區拉麵店", "小白", "elsewhere");
  for (let i = 0; i < 12; i++) save("干擾項目" + i);
  memory.aiConversationHistory.clear();
  for (const [query, expected] of [
    ["我們上次約幾點集合？", /七點在海邊/], ["上次我們約幾點", /七點在海邊/],
    ["上次約在哪裡？", /七點在海邊/], ["上次哪裡集合？", /七點在海邊/],
    ["上次那家拉麵店叫什麼？", /秋葉拉麵店/], ["我之前推薦的那家店在哪裡？", /北門/],
  ]) {
    const context = await ask(query);
    assert.equal(context.recalling, true, query);
    assert.match(context.prompt, expected, query);
    assert.doesNotMatch(context.prompt, /禁區|干擾項目/);
  }
  for (const text of [
    "我上次吃拉麵超好吃", "他之前也遇過", "上次集合遲到了", "你記得帶傘喔",
    "明天約幾點集合？", "昨天大約幾點下雨？", "上次那間店地址是新店路三十號",
    "我上次約好了，明天要去哪裡？", "上次那家店超好吃，下次約幾點？",
  ]) assert.equal(wantsRecall(text), false, text);
  console.log("現場回覆關係、記憶範圍與口語追問檢查通過。");
}

test().finally(closeDatabase);
