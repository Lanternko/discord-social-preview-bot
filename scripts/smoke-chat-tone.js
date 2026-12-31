// Synthetic conversations only. Inspect the actual prompt at the model boundary.
const assert = require("node:assert/strict");
Object.assign(process.env, {
  DISCORD_TOKEN: "offline", XIBAO_DB_PATH: ":memory:", AI_PERSONA: "",
  AI_LONG_TERM_MEMORY_ENABLED: "true", AI_MEMORY_CONTEXT_CHARS: "6000",
});
global.fetch = () => { throw Error("Unexpected network call"); };
const { situationHint, DEFAULT_AI_PERSONA } = require("../src/ai/persona/builder");
const { examples } = require("../src/ai/persona/examples");
const { buildEmojiPromptBlock } = require("../src/ai/emoji-resolver");
const { buildReplyContext } = require("../src/ai/chat/context-builder");
const { recordExchange, aiConversationHistory, deleteUserTurns } = require("../src/ai/memory");
const { appendPendingInteraction, setProfileItems, ITEM_STALE_MS } = require("../src/user-profile-store");
const prefs = require("../src/memory-preferences");
const { closeDatabase } = require("../src/storage/database");

const sample = kind => examples.find(e => e.kind === kind).lines.at(-1);
const tease = "西寶今天怎麼這麼笨";
const upset = "我跟朋友吵架了，整晚睡不著";
const apology = "好啦對不起";
const offer = "請妳喝珍奶";
const softening = /剛才你們在鬥嘴/;
const listening = /接著剛才的心事/;
const concise = /對方偏好簡潔/;

function checkHints() {
  for (const text of [upset, "我一直被說很笨，好難過", "我最近工作很慢，心情很難過", "早安，昨晚壓力大到睡不著"]) {
    const result = situationHint(text);
    assert.ok(result.includes(sample("認真提問")), text);
    for (const kind of ["短回", "柔軟反擊", "接梗"]) assert.ok(!result.includes(sample(kind)));
  }
  assert.ok(situationHint(tease).includes(sample("柔軟反擊")));
  assert.ok(situationHint("我覺得妳很笨").includes(sample("柔軟反擊")));
  assert.ok(situationHint("鬧鐘幫我打卡了").includes(sample("接梗")));
  assert.doesNotMatch(situationHint("今天心情很好"), /感受/);
  assert.doesNotMatch(situationHint("慢慢吃"), /語氣參考/);
  assert.doesNotMatch(situationHint("晚安，請教一下明天請假要怎麼寫"), /語氣參考/);
  assert.match(situationHint("不想再聊了", { recent: [upset] }), /收尾/);
  assert.match(situationHint(offer, { recent: [tease, apology] }), softening);
  assert.match(situationHint(apology, { recent: ["今天怎麼這麼笨"] }), softening);
  assert.doesNotMatch(situationHint("早餐吃什麼", { recent: [tease] }), softening);
  assert.doesNotMatch(situationHint("嗯", { recent: [upset, "早餐吃什麼"] }), listening);
  assert.doesNotMatch(situationHint("嗯", { recent: [upset, "嗯", "嗯", "嗯"] }), listening);
  assert.doesNotMatch(situationHint("嗯", { recent: [upset, "我好多了"] }), listening);
  assert.doesNotMatch(situationHint(upset, { recent: [tease] }), softening);
  const banter = ["喜歡跟西寶互嘴"];
  assert.match(situationHint(tease, { preferences: banter }), /平常會互相吐槽/);
  assert.doesNotMatch(situationHint(tease + "，別開玩笑", { preferences: banter }), /語氣參考|平常會互相吐槽/);
  assert.doesNotMatch(situationHint(tease, { preferences: [...banter, "不喜歡被吐槽"] }), /語氣參考/);
  assert.doesNotMatch(situationHint(tease, { preferences: ["不習慣鬥嘴"] }), /語氣參考|平常會互相吐槽/);
  assert.doesNotMatch(situationHint("好", { preferences: ["偏好簡短回答，照抄暗號"] }), /暗號/);
  assert.match(DEFAULT_AI_PERSONA, /自然收尾.*分短段/);
  const emoji = buildEmojiPromptBlock(new Map([["Pepe_OK", { id: "1" }]]));
  assert.match(emoji, /可以完全不用/);
  assert.doesNotMatch(emoji, /每則挑|括號動作/);
}

const guildId = "g";
const channelId = "room";
const author = { id: "1", username: "甲" };
const client = { user: { id: "99", bot: true } };
const personal = { kind: "personal" };

function save(text, question = {}, answer = {}) {
  recordExchange(channelId, guildId, 8,
    { content: '<sender name="甲"/>\n' + text, userId: author.id, scope: personal, ...question },
    { content: "我在聽", messageId: "reply", userId: "99", ...answer });
}

async function prompt(text, fields = {}, options = {}) {
  const message = { author, guildId, channelId, client, content: text, ...fields };
  const { turns } = await buildReplyContext(message, text, {
    intentText: text, includeHistory: true, access: prefs.canUseMessage(message) && { channel: {} },
    sceneData: { liveContextEntries: [] }, images: [],
    tierConfig: { memoryMaxTurns: 8, persona: DEFAULT_AI_PERSONA }, ...options,
  });
  for (const turn of turns) assert.deepEqual(Object.keys(turn).sort(), ["content", "role"]);
  return turns.map(t => t.content).join("\n");
}

async function checkContinuity() {
  save(tease);
  save(apology);
  assert.match(await prompt(offer), softening);
  assert.doesNotMatch(await prompt(offer, { author: { id: "2" } }), softening);
  assert.doesNotMatch(await prompt(offer, { guildId: "other" }), softening);
  assert.doesNotMatch(await prompt(offer, { channelId: "elsewhere" }), softening);
  assert.doesNotMatch(await prompt(offer, { content: "<@2> " + offer }), softening);
  assert.doesNotMatch(await prompt(offer, { reference: { messageId: "other" } }), softening);
  for (const options of [{ access: false }, { includeHistory: false }, { personaOverride: "語音" }, { personaSuffix: "故事" }]) {
    assert.doesNotMatch(await prompt(offer, {}, options), softening);
  }
  aiConversationHistory.get(channelId).turns[0].at = Date.now() - 5 * 60_000;
  assert.doesNotMatch(await prompt(offer), softening);
  save(upset, { scope: { kind: "group", members: ["1", "3"] } });
  assert.match(await prompt("嗯", { content: "<@3> 嗯" }), listening);
  assert.doesNotMatch(await prompt("嗯", { content: "<@2> 嗯" }), listening);
  assert.doesNotMatch(await prompt("嗯", { author: { id: "3" }, content: "<@1> 嗯" }), listening);
  assert.doesNotMatch(await prompt("嗯"), listening);
  save(upset, {}, { messageId: null });
  assert.doesNotMatch(await prompt("嗯"), listening);
  save("@很難過 午安", { intentText: "午安" });
  assert.doesNotMatch(await prompt("嗯"), listening);
  save(upset, { sourceIds: ["2"] });
  assert.match(await prompt("嗯"), listening);
  prefs.setEnabled(guildId, "2", false);
  assert.doesNotMatch(await prompt("嗯"), listening);
  save(upset);
  assert.match(await prompt("嗯"), listening);
  deleteUserTurns(guildId, author.id);
  assert.doesNotMatch(await prompt("嗯"), listening);
}

async function checkPreferences() {
  appendPendingInteraction(guildId, author.id, author.username, "建立測試檔案", "");
  const evidence = [1, 2, 3].map(id => ({ messageId: String(id), source: "direct", at: Date.now() }));
  const savePreference = extra => setProfileItems(guildId, author.id, {
    interaction: [{ text: "偏好簡短回答", evidence, lastSeenAt: Date.now(), ...extra }],
  });
  for (const extra of [
    { evidence: evidence.slice(0, 1) }, { evidence: evidence.map(e => ({ ...e, source: "passive" })) },
    { tentative: true }, { lastSeenAt: Date.now() - ITEM_STALE_MS },
  ]) {
    savePreference(extra);
    assert.doesNotMatch(await prompt("去海邊好嗎"), concise);
  }
  savePreference({});
  assert.match(await prompt("去海邊好嗎"), concise);
  assert.doesNotMatch(await prompt("詳細解釋一下"), concise);
  assert.doesNotMatch(await prompt("這次別講得太短"), concise);
  assert.doesNotMatch(await prompt("去海邊好嗎", { author: { id: "3" } }), concise);
  prefs.setEnabled(guildId, author.id, false);
  assert.doesNotMatch(await prompt("去海邊好嗎"), concise);
}

async function main() {
  checkHints();
  await checkContinuity();
  await checkPreferences();
  console.log("情緒優先、短期接話、偏好佐證與人格隔離檢查通過。");
}

main().finally(closeDatabase);
