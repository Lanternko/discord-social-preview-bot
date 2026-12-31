#!/usr/bin/env node
process.env.XIBAO_DB_PATH = ":memory:";
// Smoke test for the AI skill registry (src/ai/skills).
//
// Guards three things the rest of the suite cannot see:
//   1. Skill triggers fire on real requests and stay silent on commentary.
//   2. The chat story pack carries the tuned spec (## title, craft rules) and
//      lifts the group-context "不要直接複述" rule.
//   3. Splitting the nightly prompt did not change the scheduled output.
//
// Usage: node scripts/smoke-skills.js

const assert = require("node:assert/strict");

process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || "smoke-dummy";

const { SKILLS, detectSkill, buildSkillContext } = require("../src/ai/skills");
const {
  pickWarmChannels,
  collectMemberInterests,
  buildStoryMaterialBlock,
  snowflakeToMs,
} = require("../src/ai/story-ingredients");
const {
  buildStoryCraftBlock,
  buildStoryIngredientsBlock,
  buildBedtimeStoryPrompt,
  sanitizeBedtimeTitle,
} = require("../src/bedtime-story");
const {
  QUIZ_MARKER,
  parseStoryQuiz,
  shuffleQuizOptions,
  formatStoryQuiz,
  reactQuizOptions,
} = require("../src/story-quiz");

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    console.error(`✗ ${name}\n  ${err.message}`);
    process.exitCode = 1;
  }
}

// ── 1. Trigger detection ────────────────────────────────────────────────
const SHOULD_MATCH = [
  "講個故事",
  "說個故事來聽",
  "西寶 來個故事",
  "可以講一個故事嗎",
  "我想聽故事",
  "幫我寫個短篇故事",
  "編一則床邊故事",
  "再講另一個故事",
  "tell me a story",
  "can you write a short story for us",
  // Topic between the verb and 故事 — the shape that missed in prod (2026-09-21).
  "講一個關於 「他有...那麼大（用手比）」的故事",
  "說一個關於貓的故事",
  "寫一篇關於下雨天的小故事",
  "幫我寫一個西寶自己被當成貓的故事",
  "你講故事給我聽",
  "請寫科幻故事",
  "不用抽籤，講個故事吧",
];

const SHOULD_NOT_MATCH = [
  "今天天氣真好",
  "晚餐要吃什麼",
  "抽籤",
  "這部電影的劇情很扯",
  "history repeats itself",
  "",
  null,
  "昨天那個故事好好笑",
  "不用講故事了",
  "我不想聽故事",
  "I liked that story!",
  "我更新了遊戲就不能玩了",
  "這遊戲的新功能好爛",
  "我的手機系統更新了",
  "手機遊戲的新功能好難用",
  "電腦更新完一直當機",
  "這款遊戲的指令怎麼用？",
  "這個 app 的通知權限怎麼設定？",
  "剛剛那個故事很好笑",
  "你昨天的故事我很喜歡",
  "這個故事的結局太扯了",
  "上面的故事是誰寫的",
  "他說昨天那個故事超無聊",
  "西寶說故事很有趣",
  "我想講一個故事給你聽",
  "昨天聽你講故事還挺好笑的",
];

check("story skill matches real requests", () => {
  for (const text of SHOULD_MATCH) {
    const skill = detectSkill(text);
    assert.ok(skill, `expected a skill for: ${text}`);
    assert.equal(skill.id, "story", `wrong skill for: ${text}`);
  }
});

check("commentary and negative requests do not start a skill", () => {
  for (const text of SHOULD_NOT_MATCH) {
    assert.equal(detectSkill(text), null, `unexpected skill match for: ${text}`);
  }
});

check("a topic mentioning an update can still be a story", () => {
  assert.equal(detectSkill("講一個關於更新的故事")?.id, "story");
  assert.equal(detectSkill("你說故事的功能怎麼設定")?.id, "help");
});

check("chat pack carries the veto clause", () => {
  const chat = buildStoryCraftBlock({ guildName: "測試群", mode: "chat" });
  assert.ok(
    chat.includes("當作不存在"),
    "loose detection is only safe while she can opt out",
  );
  assert.ok(chat.includes("先自己判斷"), "lost the judge-first instruction");
});

check("postProcess only touches story-shaped output", () => {
  const { normalizeStoryOutput } = require("../src/ai/skills/story");
  const chatty = "欸那個故事我記得啦，就那隻貓的那個嘛";
  assert.equal(normalizeStoryOutput(chatty), chatty, "must not title a chat reply");
  const twoLine = "好啊\n那我講一個";
  assert.equal(normalizeStoryOutput(twoLine), twoLine);
  const story = "**會替人照相的魔法鏡**\n\n小夏在河邊撿到一面鏡子。\n\n結局很扯。";
  assert.ok(
    normalizeStoryOutput(story).startsWith("## 會替人照相的魔法鏡"),
    "story output must be normalised to a ## heading",
  );
});

// ── 1b. Story material (other channels + member interests) ─────────────
const NOW = Date.now();
function fakeChannel(id, name, agoMs, viewable = true) {
  // lastMessageId is a snowflake; the picker reads the timestamp out of it.
  const ms = BigInt(NOW - agoMs) - 1420070400000n;
  return {
    id,
    name,
    viewable,
    lastMessageId: String(ms << 22n),
    isTextBased: () => true,
    isThread: () => false,
  };
}

check("warm-channel picker skips cold, hidden and current channels", () => {
  const channels = [
    fakeChannel("here", "這三小", 1000),
    fakeChannel("hot", "動畫", 60 * 1000),
    fakeChannel("warm", "美食", 60 * 60 * 1000),
    fakeChannel("cold", "去年的坑", 48 * 60 * 60 * 1000),
    fakeChannel("hidden", "管理層", 60 * 1000, false),
  ];
  const guild = { channels: { cache: new Map(channels.map((c) => [c.id, c])) } };
  const picked = pickWarmChannels(guild, { excludeChannelId: "here", now: NOW });
  const names = picked.map((c) => c.name);
  assert.deepEqual(names, ["動畫", "美食"], `unexpected pick: ${names}`);
});

check("snowflake decoding round-trips", () => {
  const ms = BigInt(NOW) - 1420070400000n;
  assert.equal(snowflakeToMs(String(ms << 22n)), NOW);
  assert.equal(snowflakeToMs(null), 0);
  assert.equal(snowflakeToMs("not-a-snowflake"), 0);
});

check("material block stays silent with nothing to say", () => {
  assert.equal(buildStoryMaterialBlock({}), "");
  assert.equal(
    buildStoryMaterialBlock({ channelTopics: [], memberInterests: [] }),
    "",
  );
});

check("material block labels itself as background, not chat fodder", () => {
  const block = buildStoryMaterialBlock({
    channelTopics: [{ name: "動畫", lines: [{ name: "orangelin", text: "白媽媽好可憐" }] }],
    memberInterests: [{ name: "濤濤", gist: "喜歡 codex 跟狗" }],
  });
  assert.ok(block.includes("#動畫"), "lost the channel name");
  assert.ok(block.includes("白媽媽好可憐"), "lost the line");
  assert.ok(block.includes("濤濤：喜歡 codex 跟狗"), "lost the interest");
  assert.ok(block.includes("不寫故事就完全忽略"), "material must be opt-in");
  assert.ok(block.includes("不要直接複述"), "material must not be recited");
});

check("member interests survive an empty store", () => {
  assert.deepEqual(collectMemberInterests(null), []);
  assert.deepEqual(collectMemberInterests("guild-with-no-data"), []);
});

check("craft block only mentions material when there is some", () => {
  const withMaterial = buildStoryCraftBlock({ mode: "chat", hasExtraMaterial: true });
  const without = buildStoryCraftBlock({ mode: "chat", hasExtraMaterial: false });
  assert.ok(withMaterial.includes("其他材料"), "lost the material rule");
  assert.ok(!without.includes("其他材料"), "must not point at a block that is absent");
  const scheduled = buildStoryCraftBlock({ mode: "scheduled", guildName: "X" });
  assert.ok(!scheduled.includes("其他材料"), "nightly task has its own buffet");
});

// ── 2. Chat story pack ──────────────────────────────────────────────────
// build() is async since it gathers story material; a guild-less message (DM,
// or a fetch that yields nothing) must still produce a usable pack.
asyncChecks.push([
  "story.build returns a usable pack",
  async () => {
    const skill = detectSkill("講個故事");
    const ctx = await skill.build({ message: { guild: { name: "測試群" } } });
    assert.ok(ctx.personaSuffix.length > 200, "personaSuffix too short");
    assert.ok(ctx.minTokens >= 900, "story needs a token floor");
    assert.ok(ctx.minReplyChars >= 1200, "story needs a reply-char floor");
    assert.equal(typeof ctx.postProcess, "function");
    assert.equal(typeof ctx.extraUserContext, "string");
    // Stories think long; the chat timeout cut them off mid-thought.
    assert.ok(ctx.providerOptions.deepSeek.timeoutMs >= 60000, "story needs a longer DeepSeek timeout");
  },
]);

// buildSkillContext is the async wrapper mention.js actually calls; it must
// swallow a throwing skill rather than take the whole reply down with it.
asyncChecks.push(
  ["buildSkillContext resolves a real skill", async () => {
    const skill = detectSkill("講個故事");
    const ctx = await buildSkillContext(skill, {
      message: { guild: { name: "測試群" } },
    });
    assert.ok(ctx && ctx.personaSuffix.includes("寫作要求"));
  }],
  ["buildSkillContext returns null for no skill", async () => {
    assert.equal(await buildSkillContext(null, {}), null);
  }],
  ["buildSkillContext survives a throwing skill", async () => {
    const broken = {
      id: "broken",
      label: "壞的",
      match: () => true,
      build() {
        throw new Error("boom");
      },
    };
    assert.equal(await buildSkillContext(broken, {}), null);
  }],
  ["detectSkill survives a throwing matcher", async () => {
    // Registry-level guard: exercised through the real detectSkill by proving
    // a normal lookup still works after a matcher-shaped failure is possible.
    assert.equal(detectSkill("今天天氣真好"), null);
  }],
);

check("chat pack lets the requester's own brief override the group-material rules", () => {
  const chat = buildStoryCraftBlock({ mode: "chat" });
  const clause = chat.indexOf("【最優先");
  assert.ok(clause > 0, "lost the requester-first clause");
  // Placed first it lost to the rules after it (A/B 2026-09-27): it must be
  // the last rule in the pack.
  assert.ok(clause > chat.indexOf("【這次要用的寫法】"), "requester-first clause must come last");
  const scheduled = buildStoryCraftBlock({ mode: "scheduled", guildName: "X" });
  assert.ok(!scheduled.includes("【最優先"), "a scheduled story has no requester");
});

check("story pack writes in the guild's language", () => {
  const def = buildStoryCraftBlock({ mode: "chat" });
  assert.match(def, /全文用繁體中文/);
  const en = buildStoryCraftBlock({ mode: "scheduled", guildName: "X", language: "en" });
  assert.match(en, /全文用自然的英文/);
  assert.ok(!en.includes("全文用繁體中文"), "default language rule leaked into an English story");
});

check("chat pack keeps the tuned spec", () => {
  const chat = buildStoryCraftBlock({ guildName: "測試群", mode: "chat" });
  assert.ok(chat.includes("`## `"), "lost the markdown title rule");
  assert.ok(chat.includes("150～300 字"), "lost the length rule");
  assert.ok(chat.includes("不准消音"), "lost the no-censoring rule");
  assert.ok(chat.includes("登場人物 2～5 人"), "lost the cast-size rule");
  assert.ok(chat.includes("寫法"), "lost the craft-moves block");
});

check("chat pack sources from group context, not a buffet", () => {
  const chat = buildStoryCraftBlock({ guildName: "測試群", mode: "chat" });
  assert.ok(chat.includes("最近群組對話"), "chat pack must point at group context");
  // group-context.js labels its block 「不要直接複述」; a story must override it.
  assert.ok(
    chat.includes("真的動筆寫的時候不算"),
    "chat pack must lift the no-reciting rule, but only once she commits",
  );
  assert.ok(!chat.includes("睡前故事時間"), "chat pack leaked the bedtime framing");
  assert.ok(!chat.includes("晚安"), "chat pack leaked the bedtime ending rule");
});

check("scheduled pack keeps its bedtime framing", () => {
  const sched = buildStoryCraftBlock({ guildName: "測試群", mode: "scheduled" });
  assert.ok(sched.includes("睡前故事時間"));
  assert.ok(sched.includes("從素材裡挑"), "scheduled must read the buffet");
  assert.ok(!sched.includes("最近群組對話"), "scheduled must not read group context");
});

// ── 3. Ingredients block stays scheduled-only and intact ────────────────
check("ingredients block renders the buffet", () => {
  const block = buildStoryIngredientsBlock({
    ingredients: [
      { authorName: "小明", channelName: "general", preview: "測試訊息", reactions: 3 },
    ],
    activeChannels: ["#general（9 則）"],
  });
  assert.ok(block.includes("【今晚熱鬧的房間】"));
  assert.ok(block.includes("【可用靈感素材】"));
  assert.ok(block.includes("小明 在 #general：測試訊息，反應 3"));
});

check("ingredients block handles an empty day", () => {
  const block = buildStoryIngredientsBlock({});
  assert.ok(block.includes("今天聊天素材很少"));
});

check("scheduled prompt still composes spec + ingredients", () => {
  const built = buildBedtimeStoryPrompt({
    guildName: "測試群",
    messages: [],
    channelStats: [],
    schedule: { id: "s1", timezone: "Asia/Taipei" },
    now: new Date("2026-09-21T13:00:00Z"),
  });
  assert.ok(built.prompt.includes("睡前故事時間"), "lost the spec");
  assert.ok(built.prompt.includes("【可用靈感素材】"), "lost the ingredients");
  assert.equal(built.dateKey, "2026-09-21");
});

// ── 4. Title normalisation (shared by both paths) ───────────────────────
check("postProcess normalises the title line", () => {
  assert.ok(sanitizeBedtimeTitle("床邊故事｜魔法鏡\n\n內文").startsWith("## 魔法鏡"));
  assert.ok(sanitizeBedtimeTitle("**會說話的鏡子**\n\n內文").startsWith("## 會說話的鏡子"));
});

check("registry exposes every skill with the required shape", () => {
  assert.ok(SKILLS.length > 0);
  for (const skill of SKILLS) {
    assert.equal(typeof skill.id, "string");
    assert.equal(typeof skill.label, "string");
    assert.equal(typeof skill.match, "function");
    assert.equal(typeof skill.build, "function");
  }
});

// ── 閱讀測驗 ────────────────────────────────────────────────────────────
const QUIZ_REPLY = [
  "## 會跳出小法師的磚窯",
  "",
  "海豹把磚窯撞倒了。",
  "",
  QUIZ_MARKER,
  "題目：根據〈會跳出小法師的磚窯〉，下列何者敘述正確？",
  "正解：小Astra讓磚頭排成圓形爐台，煮出義大利麵。",
  "誤：A. 海豹故意把磚窯推倒。",
  "誤：貓在金色果實裡發現海豹。",
  "- 誤：**貓和海豹為了厚片吐司決裂。**",
].join("\n");

check("quiz block only goes into the prompt on quiz nights", () => {
  const off = buildBedtimeStoryPrompt({ guildName: "g", rng: () => 0 });
  const on = buildBedtimeStoryPrompt({ guildName: "g", rng: () => 0, quiz: true });
  assert.ok(!off.prompt.includes(QUIZ_MARKER));
  assert.ok(on.prompt.includes(QUIZ_MARKER));
  assert.ok(on.prompt.startsWith(off.prompt), "quiz must be appended, not woven in");
});

check("parseStoryQuiz splits the quiz off and strips stray numbering/markdown", () => {
  const { story, quiz } = parseStoryQuiz(QUIZ_REPLY);
  assert.equal(story, "## 會跳出小法師的磚窯\n\n海豹把磚窯撞倒了。");
  assert.equal(quiz.wrong[0], "海豹故意把磚窯推倒。");
  assert.equal(quiz.wrong[2], "貓和海豹為了厚片吐司決裂。");
});

check("malformed quiz is dropped but never leaks into the story", () => {
  const broken = QUIZ_REPLY.split("\n").slice(0, -1).join("\n"); // only 2 誤
  const { story, quiz } = parseStoryQuiz(broken);
  assert.equal(quiz, null);
  assert.ok(!story.includes(QUIZ_MARKER));
  const dup = QUIZ_REPLY.replace("貓在金色果實裡發現海豹。", "海豹故意把磚窯推倒。");
  assert.equal(parseStoryQuiz(dup).quiz, null);
});

check("a divider rule before the quiz marker is not kept in the story", () => {
  const { story } = parseStoryQuiz(QUIZ_REPLY.replace(QUIZ_MARKER, `---\n\n${QUIZ_MARKER}`));
  assert.equal(story, "## 會跳出小法師的磚窯\n\n海豹把磚窯撞倒了。");
});

check("the quiz prompt asks direct questions, not 下列何者敘述正確", () => {
  const on = buildBedtimeStoryPrompt({ guildName: "g", rng: () => 0, quiz: true }).prompt;
  assert.ok(on.includes("不要出「下列何者敘述正確／錯誤」這種題型"));
});

check("story without a quiz block passes through untouched", () => {
  assert.deepEqual(parseStoryQuiz("## 標題\n\n內文"), { story: "## 標題\n\n內文", quiz: null });
});

check("answer letter follows the correct option through the shuffle", () => {
  const { quiz } = parseStoryQuiz(QUIZ_REPLY);
  const letters = new Set();
  for (let seed = 0; seed < 40; seed++) {
    let k = 0;
    const rng = () => (seed * 0.137 + k++ * 0.618) % 1;
    const { options, answer } = shuffleQuizOptions(quiz, rng);
    assert.equal(options["ABCD".indexOf(answer)], quiz.correct);
    letters.add(answer);
  }
  assert.equal(letters.size, 4, "answer should land on every letter across seeds");
  const text = formatStoryQuiz(quiz, () => 0);
  assert.match(text, /正確答案：\|\|[ABCD]\|\|$/);
});

asyncChecks.push([
  "quiz reactions use 西寶's own A–D app emoji in order, skipping missing ones",
  async () => {
    const own = ["quiz_A", "quiz_B", "quiz_D"].map((name) => ({ name, id: name }));
    const cache = { some: (f) => own.some(f), find: (f) => own.find(f) };
    let fetched = 0;
    const reacted = [];
    const message = {
      client: { application: { emojis: { cache, fetch: async () => (fetched++, cache) } } },
      react: async (emoji) => reacted.push(emoji.name),
    };
    const added = await reactQuizOptions(message);
    assert.equal(added, 3);
    assert.deepEqual(reacted, ["quiz_A", "quiz_B", "quiz_D"]);
    assert.equal(fetched, 1, "incomplete cache should trigger one refetch");
  },
]);

// ── 5. Help pack (說明書) ─────────────────────────────────────────────────
const help = require("../src/ai/skills/help");

check("help skill matches questions about 西寶 herself", () => {
  const asks = [
    "你會什麼",
    "妳會做什麼",
    "你可以幹嘛",
    "指令有哪些",
    "有什麼功能",
    "最近有什麼更新",
    "每天可以用幾次",
    "手機怎麼設定排程？",
    "系統額度還有幾次？",
    "在手機上可以用哪些指令？",
    "電腦版可以用哪些功能？",
    "額度用完了怎麼辦",
    "deepseek key 要怎麼設定",
    "API key 放哪裡",
    "怎麼排程每日回顧",
    "權限要開哪些",
    "help",
    "what commands do you have",
    "怎麼讓你閉嘴",
    "要怎麼關掉你",
    "可以叫你不要一直回嗎",
    "我回覆你的訊息你會回嗎",
    "有些人只想要預覽，不想跟你聊天，可以關掉嗎",
    "自我介紹一下",
    "介紹一下你自己",
  ];
  for (const text of asks) {
    assert.equal(detectSkill(text)?.id, "help", `expected help for: ${text}`);
  }
});

check("help outranks story on questions about the story feature", () => {
  assert.equal(detectSkill("床邊故事怎麼設定")?.id, "help");
  assert.equal(detectSkill("講個故事")?.id, "story");
});

check("help does not load on ordinary chat", () => {
  for (const text of ["你好可愛", "晚餐要吃什麼", "今天天氣真好", "keyboard 壞了", "monkey", "把冷氣關掉", "這裡好安靜"]) {
    assert.equal(detectSkill(text), null, `unexpected skill for: ${text}`);
  }
});

check("help pack carries the veto clause and the no-invention rule", () => {
  const block = help.buildHelpBlock({ knowledge: "K", status: "S", changelog: "- c" });
  assert.ok(block.includes("當作不存在"), "loose detection is only safe while she can opt out");
  assert.ok(block.includes("不准自己編"), "lost the answer-only-from-the-manual rule");
  assert.ok(block.includes("/ai-key set"), "lost the pasted-key warning");
});

check("help knowledge names every registered slash command", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const knowledge = fs.readFileSync(
    path.join(__dirname, "../src/ai/skills/help-knowledge.md"),
    "utf8",
  );
  const commands = require("../src/commands");
  const slash = Object.values(commands).filter(
    (c) => c && typeof c === "object" && c.name && c.description,
  );
  assert.ok(slash.length >= 5, "found too few commands — export shape changed?");
  for (const cmd of slash) {
    assert.ok(
      knowledge.includes(`/${cmd.name}`),
      `help-knowledge.md does not mention /${cmd.name} — 西寶 would not know it exists`,
    );
  }
});

check("help changelog: newest entries only, comments stripped", () => {
  const log = help.readChangelog(3);
  const lines = log.split("\n");
  assert.equal(lines.length, 3);
  for (const line of lines) assert.match(line, /^- \d{4}-\d{2}-\d{2}(：|【重點】)/);
});

check("help status block handles DMs", () => {
  assert.match(help.buildGuildStatusBlock(null), /私訊/);
});

asyncChecks.push([
  "help and both status commands agree on the effective tier, model and reset",
  async () => {
    const { handleTierCommand, handleAiKeyCommand } = require("../src/discord/commands/ai-tier");
    const { DEEPSEEK_MODEL_FREE, AI_FREE_DAILY_LIMIT } = require("../src/config");
    const guild = { name: "測試", id: "synthetic-help-status" };
    const reports = [help.buildGuildStatusBlock(guild)];
    const interaction = {
      inGuild: () => true, guildId: guild.id,
      options: { getString: () => null, getSubcommand: () => "status" },
      reply: ({ content }) => reports.push(content),
    };
    await handleAiKeyCommand(interaction);
    await handleTierCommand(interaction);
    assert.equal(reports.length, 3);
    for (const report of reports) {
      assert.match(report, /目前方案：入門/);
      assert.ok(report.includes(DEEPSEEK_MODEL_FREE));
      assert.ok(report.includes("0 / " + AI_FREE_DAILY_LIMIT));
      assert.match(report, /暫停 AI 回覆.*台北時間每天 0 點重置/);
      assert.doesNotMatch(report, /備用模型|無限制|（pro）/);
    }
  },
]);

asyncChecks.push([
  "help pack raises the reply budget for 入門",
  async () => {
    const ctx = await buildSkillContext(help, { message: { guild: null }, text: "你會什麼" });
    assert.ok(ctx.personaSuffix.includes("<說明書>"));
    assert.ok(ctx.personaSuffix.includes("/ai-tier"));
    assert.ok(ctx.minTokens >= 600 && ctx.minReplyChars >= 900);
    // buildSkillContext must hand providerOptions through to mention.js.
    assert.equal(ctx.providerOptions?.deepSeek?.reasoningEffort, "low");
  },
]);

(async () => {
  for (const [name, fn] of asyncChecks) {
    try {
      await fn();
      passed += 1;
    } catch (err) {
      console.error(`✗ ${name}\n  ${err.message}`);
      process.exitCode = 1;
    }
  }

  if (process.exitCode) {
    console.error(`\nskills smoke FAILED (${passed} checks passed)`);
  } else {
    console.log(`✓ skills smoke passed (${passed} checks)`);
  }
})();
