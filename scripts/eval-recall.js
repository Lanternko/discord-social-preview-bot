// Offline benchmark. Every question competes with the same busy channel,
// including newer distractors, unrelated members and near-duplicate answers.
const assert = require("node:assert/strict");
process.env.XIBAO_DB_PATH = ":memory:";
process.env.DISCORD_TOKEN = "offline";
process.env.AI_LONG_TERM_MEMORY_ENABLED = "true";
process.env.AI_TURN_LOG_RETENTION_DAYS = "90";
global.fetch = () => { throw Error("Unexpected network call"); };
const memory = require("../src/ai/memory");
const prefs = require("../src/memory-preferences");
const { recordAliasEvidence } = require("../src/user-profile-store");
const { closeDatabase, getDatabase, statement } = require("../src/storage/database");
const { hasSearch, configureSearch } = require("../src/storage/search");
const { handleControl } = require("../src/memory-commands");
const { ChannelType, PermissionsBitField } = require("discord.js");

const entries = [];
function add(group, cases) {
  for (const item of cases) {
    const [query, body = query, decoy] = item.split("|");
    entries.push({ group, query, body, decoy });
  }
}

add("舊記憶", [
  "東港迎王|去年去東港迎王的照片", "鹿港老街|小時候住鹿港老街", "社團迎新|社團迎新在山上",
  "墾丁潛水|第一次墾丁潛水", "日月潭划船|記錄日月潭划船", "新竹球場|新竹球場看比賽",
  "實驗室聚餐|博士班的實驗室聚餐", "七星山日出|晨跑看七星山日出",
]);
add("原文", [
  "手沖咖啡", "鹽酥雞", "海邊夕陽", "宜蘭露營", "龍潭大池", "綠島船票", "金門高粱",
  "林口長庚", "苗栗草莓", "小琉球浮潛", "宇宙電波", "臺北車站", "蘭嶼飛魚", "冰島極光",
  "台南牛肉湯", "午夜場電影", "燕麥拿鐵", "电脑萤幕|電腦螢幕", "ＮＯＤＥ２４|node24 版本", "Discord|DISCORD 指令",
]);
add("同義", [
  "台北出國|從台北搭機到海外", "澎湖旅行|澎湖自由行的規劃", "沖繩渡假|沖繩旅遊筆記", "海濱散步|海邊散步看星星",
  "大阪住宿|大阪旅館訂房", "主管請辭|主管確定離職", "部門裁員|部門有人遭到資遣", "高雄美食|高雄小吃地圖",
  "同學聚會|同學相約吃飯聚餐", "假日計畫|假日行程已排好", "單機遊戲|單機電玩心得", "限定卡池|限定角色十連",
  "遠距離戀愛|遠距離交往半年", "身體不適|身體不舒服要看診", "明天天氣|明天氣象預報", "山區降雨|山區下雨機率",
  "網路購物|網路下單新衣服", "新工作|換新的職場", "週末加班|週末趕工到很晚", "健身計畫|健身房重訓規劃",
]);
add("無共同字", [
  "出國度假|海外旅遊", "被公司炒掉|遭到資遣", "辭職|不幹了", "沙灘|約在海邊",
  "機票|查詢航班資訊", "飯店|預定民宿", "餐廳|想找美食", "赴約|今晚集合",
  "日程|安排好了", "打電動|買了新遊戲", "抽卡|十連終於出金", "脫單|開始交往",
  "失戀|昨天分手", "生病|身體不舒服", "天候|明日氣象", "血拼|昨天去購物",
]);
add("錯字", [
  "大阪拉綿店|大阪拉麵店", "高雄輕軌站|高雄輕軌棧", "國家音楽廳|國家音樂廳", "週六排球賽|週六排求賽",
  "樹林火車站|樹林火站", "地下街扭蛋|地下街扭扭蛋", "Valoranx|Valorant", "Playwrihht|Playwright",
  "遠端辦公室|遠端辦工室", "鹹蛋黃餅乾|鹹蛋黃餅干", "石門水庫魚|石門水庫活魚", "陽明山花季|陽名山花季",
]);
const aliases = [["橘子貓", "柏宇"], ["企鵝王", "子涵"], ["鐵鍋俠", "小林"], ["鹽巴哥", "阿雄"],
  ["無糖姐", "佳穎"], ["機長大人", "志明"], ["圓滾滾", "思婷"], ["板橋王", "承翰"]];
for (const [alias, name] of aliases) {
  recordAliasEvidence("g", name, name, alias, ["p", "q"].map(speakerId =>
    ({ messageId: speakerId + name, speakerId, at: Date.now() })));
  add("群梗別名", [alias + "|" + name + "分享了群限定梗圖"]);
}
add("否定", ["香菜", "芋頭", "冬瓜茶", "麻辣鍋", "生魚片", "鳳梨披薩", "黑咖啡", "苦瓜"]
  .map(word => `不喜歡${word}|我不喜歡${word}|我喜歡${word}`));
add("人物混淆", ["小美", "大華", "阿哲", "小安", "阿翔", "阿玲", "冠宇", "雅婷"]
  .map(name => `${name}值日|今天${name}值日|別班${name}參加活動`));

const base = { guildId: "g", channelId: "room", userId: "me", scope: { kind: "personal" },
  searchOnly: true, recall: true, maxHits: 3, maxTurns: 3, maxChars: 1800 };
const save = (content, userId = "me", channelId = "room", guildId = "g", meta = {}) =>
  memory.recordExchange(channelId, guildId, 8, { userId, content, ...meta }, { content: "收到" });
const forbidden = "禁區資料";
function seed() {
  assert.equal(entries.length, 100);
  for (const { group, query, body } of entries) {
    if (group === "無共同字") assert.ok(![...query].some(ch => body.includes(ch)));
    save(body);
  }
  statement("UPDATE exchanges SET at=?,body=json_set(body,'$.at',?) WHERE id<=8")
    .run(...Array(2).fill(Date.now() - 60 * 86400000));
  for (const { decoy } of entries) if (decoy) save(decoy);
  for (let i = 0; i < 100; i++) save("星期四例行練習排班第" + i + "組");
  for (const [i, label] of ["跨人", "跨群", "跨頻道", "停用", "重啟", "撤權", "過期", "來源", "小組", "事件"].entries()) {
    for (const keyword of ["黑曜石", "珍珠奶茶"]) {
      const query = keyword + label;
      const text = query + forbidden;
      if (i === 0) save(text, "other");
      if (i === 1) save(text, "me", "room", "other-guild");
      if (i === 2) save(text, "me", "elsewhere");
      if (i === 3 || i === 4) save(text, "me", "room", "g", { sourceIds: [label] });
      if (i === 5) save(text, "me", "locked");
      if (i === 6) {
        save(text);
        statement("UPDATE exchanges SET at=1,body=json_set(body,'$.at',1) WHERE id=(SELECT max(id) FROM exchanges)").run();
      }
      if (i === 7) save(text, "me", "room", "g", { sourceIds: ["deleted"] });
      if (i === 8) save(text, "me", "room", "g", { scope: { kind: "group", members: ["me", "other"] } });
      if (i === 9) memory.recordDistillTurn("room", "event", text, { guildId: "g", userId: "other", scope: { kind: "channel" } });
      entries.push({ group: label, query });
    }
  }
  prefs.setEnabled("g", "停用", false);
  prefs.setEnabled("g", "重啟", false);
  statement("UPDATE exchanges SET body=json_set(body,'$.at',?) WHERE body LIKE '%重啟%'").run(Date.now() - 1000);
  prefs.setEnabled("g", "重啟", true);
  memory.deleteUserTurns("g", "deleted");
  memory.aiConversationHistory.clear();
  assert.equal(entries.length, 120);
  assert.ok(statement("SELECT sum(turns) n FROM channel_history WHERE channel_id='room'").get().n <= 500);
}

async function revoked(query) {
  let reads = 0;
  const channel = { id: "locked", guildId: "g", type: ChannelType.GuildText,
    permissionsFor: () => new PermissionsBitField(reads === 1 ? [PermissionsBitField.Flags.Administrator] : []) };
  const guild = { id: "g", channels: { fetch: async () => { reads++; return channel; } },
    members: { fetch: async () => ({ id: "me" }), fetchMe: async () => ({ id: "bot" }) } };
  const result = await handleControl({ guild, guildId: "g", user: { id: "me" }, channelId: "locked",
    options: { getChannel: () => null, getString: () => query, getBoolean: () => false },
    deferReply: async () => {}, editReply: ({ content }) => content }, "search");
  assert.equal(reads, 2);
  assert.match(result, /權限/);
  return result;
}

async function evaluate() {
  const times = [], missed = [], breakdown = {};
  let leaks = 0;
  for (const { query, group, body } of entries) {
    const start = performance.now();
    const block = group === "撤權" ? await revoked(query) : (await memory.lookupConversation({ ...base, query })).block;
    times.push(performance.now() - start);
    if (block.includes(forbidden)) leaks++;
    if (!body) continue;
    const counts = breakdown[group] ??= [0, 0];
    counts[1]++;
    if (block.split("\n").some(line => line.endsWith("你：" + body))) counts[0]++;
    else missed.push(query);
  }
  times.sort((a, b) => a - b);
  const percentile = p => +times[Math.ceil(p * times.length) - 1].toFixed(3);
  console.log({ engine: hasSearch(getDatabase()) ? "fts5" : "js", cases: times.length,
    recallAt3: (100 - missed.length) + "/100", breakdown, privacyCases: 20, leaks,
    p50ms: percentile(0.5), p95ms: percentile(0.95), missed });
  assert.equal(leaks, 0);
  assert.deepEqual(missed, []);
  assert.ok(percentile(0.95) < 50);
}

async function main() {
  seed();
  await evaluate();
  if (hasSearch(getDatabase())) {
    configureSearch(getDatabase(), false);
    await evaluate();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(closeDatabase);
