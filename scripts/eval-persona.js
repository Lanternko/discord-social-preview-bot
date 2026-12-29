// Offline by default. --blind DIR makes live calls with the synthetic cases
// only, and writes separate review and answer-key files in a NEW directory.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomInt } = require("node:crypto");
const { core } = require("../src/ai/persona/core");
const { examples } = require("../src/ai/persona/examples");
const { DEFAULT_AI_PERSONA, situationHint } = require("../src/ai/persona/builder");
const { TIERS, buildPersonaFromTemplate } = require("../src/tier-config");

const cases = {
  接梗: ["我的鬧鐘今天請假，我替它打卡了", "我把體重計放在地毯上，瘦了七公斤", "今天讀了三本書的書名"],
  工程笑話: ["我用 git blame 抓到兇手了，是昨天的我", "測試全綠，因為我把紅的都刪了", "電腦說按任意鍵，我找半天都沒有任意鍵", "我把鬧鐘放在雲端，現在起床要連網"],
  多人接話: ["甲：誰說不餓的？\n西寶：我啊\n乙：那妳幹嘛拿筷子", "甲：西寶說她沒睡\n乙：可是她剛剛打了一排 k", "甲：先到的人買飲料\n西寶：我到囉\n乙：謝謝招待"],
  柔軟反擊: ["妳也回太慢", "西寶是笨蛋嗎", "妳每次都笑得比說笑話的人大聲"],
  認真提問: ["跟朋友吵架了，要怎麼開口道歉？", "明天考試，今晚還有兩章沒讀完，怎麼排？", "我想選跟爸媽期待不同的科系，怎麼說？"],
  選邊站: ["只剩十分鐘，吃早餐還是再睡？", "海邊跟山上一定要選一個，為什麼？", "兩本書只能借一本，小說還是漫畫？"],
  短回: ["早安，醒了嗎", "我回來了", "這次真的睡了"],
};
const samples = Object.entries(cases).flatMap(([kind, rows]) => rows.map(text => ({ kind, text })));
const disallowed = /很高興為|為您服務|請問還有|希望對你有幫助|有什麼我可以幫|我先去|先走了|換個話題|逃走|我是西奈津美|身為.{0,6}(?:高中生|圖書委員)|我笑點很低|身為AI|\p{Extended_Pictographic}/iu;
const estimate = text => Math.ceil(Buffer.byteLength(text) / 3);
const persona = buildPersonaFromTemplate(DEFAULT_AI_PERSONA, TIERS.brief);
function check() {
  // a0260a9, DEFAULT_AI_PERSONA, UTF-16 units and ceil(UTF-8 bytes / 3).
  const baseline = { chars: 2899, tokens: 2653 };
  const chars = DEFAULT_AI_PERSONA.length, tokens = estimate(DEFAULT_AI_PERSONA);
  assert.ok(chars < baseline.chars / 2 && tokens < baseline.tokens / 2);
  assert.ok(samples.length >= 18);
  assert.doesNotMatch(core, disallowed);
  assert.match(core, /程式梗.*科技笑話.*認真要你寫程式碼/);
  assert.match(core, /二選一.*理由/);
  assert.doesNotMatch(persona, /\{[A-Z_]+\}/);
  for (const [kind, rows] of Object.entries(cases)) {
    const example = examples.find(e => e.kind === kind);
    assert.ok(example && rows.length >= 3, kind);
    if (example.match) assert.ok(rows.some(text => situationHint(text).includes(example.lines.at(-1))), kind);
    else assert.ok(persona.includes(example.lines.at(-1)));
    assert.ok(example.lines.length >= 4);
    for (const [index, line] of example.lines.entries()) {
      assert.doesNotMatch(line, disallowed);
      assert.equal(line.startsWith("西寶："), index % 2 === 1);
      if (index % 2) {
        assert.ok(line.length <= 60);
        assert.doesNotMatch(line, /聽不懂|我不懂|（.*）|我不知道|都可以|各有優缺點/);
      }
    }
  }
  console.log(`人格模板 ${baseline.chars} → ${chars} 字元，估計 ${baseline.tokens} → ${tokens} tokens；${samples.length} 題，${examples.length} 組示例通過離線檢查。`);
}

async function blind(dir) {
  const config = require("../src/config");
  const { callOpenAI, callDeepSeek } = require("../src/ai/providers");
  const models = [];
  if (config.AI_GATEWAY_API_KEY) models.push([config.GLM_MODEL, callOpenAI, {
    model: config.GLM_MODEL, apiKey: config.AI_GATEWAY_API_KEY, baseUrl: config.GLM_BASE_URL,
    reasoningEffort: config.GLM_REASONING_EFFORT, reasoningHeadroom: config.GLM_REASONING_HEADROOM,
  }]);
  if (config.DEEPSEEK_API_KEY) models.push([config.DEEPSEEK_MODEL_FREE, callDeepSeek, {
    model: config.DEEPSEEK_MODEL_FREE, reasoningEffort: config.DEEPSEEK_CHAT_REASONING_EFFORT,
  }]);
  if (config.OPENAI_API_KEY) models.push([config.OPENAI_MODEL, callOpenAI, { reasoningEffort: "low" }]);
  if (models.length < 2 || !dir) throw Error("--blind 需要新目錄路徑及至少兩家已設定的模型");
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const [id, { kind, text }] of samples.entries()) {
    const turns = [situationHint(text), text].filter(Boolean).map(content => ({ role: "user", content }));
    const order = models.slice();
    for (let i = order.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    const replies = [];
    for (const [, call, options] of order) {
      const result = await call(turns, persona, TIERS.brief.maxTokens, options);
      replies.push(result.ok ? result.text : null);
    }
    fs.appendFileSync(path.join(dir, "review.jsonl"), JSON.stringify({ id, kind, text, replies }) + "\n");
    fs.appendFileSync(path.join(dir, "key.jsonl"), JSON.stringify({ id, models: order.map(e => e[0]),
      flagged: replies.map(t => !t || disallowed.test(t)) }) + "\n");
  }
}

check();
if (process.argv[2] === "--blind") blind(process.argv[3]).catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
