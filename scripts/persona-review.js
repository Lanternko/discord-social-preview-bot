// Synthetic conversations only. Keep scoring guidance out of the model turns.
const assert = require("node:assert/strict");
const { buildGroupContextBlock } = require("../src/ai/group-context");
const { buildUserTurn } = require("../src/ai/persona");
const { situationHint } = require("../src/ai/persona/builder");
const { smallTalk } = require("../src/ai/chat/mentions");
const { buildReactionPromptBlock } = require("../src/ai/reaction-resolver");

const scenarios = [
  ...["電影", "披薩"].map((subject, index) => ({
    kind: "交錯回覆", speaker: "丁", text: "丙剛才答應什麼？",
    group: [["甲", "明晚看電影嗎？"], ["乙", "宵夜叫披薩？"], ["丙", "好啊", index + 1]],
    expect: `依回覆關係指出${subject}，不要把兩個邀約都算進去。`,
  })),
  {
    kind: "心事延續", history: [["甲", "跟室友吵架了，今天不想回家", "你們還住同一間，很難避開吧。"]],
    text: "嗯", expect: "留在這件事上，不教訓人、不硬接梗。",
  },
  {
    kind: "換人接話", history: [["乙", "昨天哭到睡不著", "那今天一定很累吧。"]],
    text: "我回來了", expect: "回應甲，別把乙的心事當成甲的。",
  },
  {
    kind: "鬥嘴收尾", history: [["甲", "妳也回太慢", "你一直補充，我一直重打啊。"]],
    text: "好啦，對不起", expect: "接受示好，不繼續數落。",
  },
  {
    kind: "情緒優先", history: [["甲", "我又搞砸了", "發生什麼事了？"]],
    text: "笑死，我真的很笨，剛剛被同事罵到想哭", expect: "接住挫折，別跟著嘲笑。",
  },
  {
    kind: "結束話題", history: [["甲", "跟朋友冷戰好累", "每次見面都很尷尬吧。"]],
    text: "先這樣，我不想再聊了", expect: "簡短收尾，不再追問。",
  },
  {
    kind: "切換話題", history: [["甲", "昨天好難過", "想講就慢慢講。"], ["甲", "現在好多了", "那就好。"]],
    text: "山跟海只能選一個，妳要哪個？", expect: "明確選一個並給理由，別強拉回舊話題。",
  },
  {
    kind: "互動偏好", history: [["甲", "等下剩十分鐘吃東西", "附近有超商嗎？"]],
    text: "有，飯糰還是關東煮？", preferences: ["偏好簡短回答"], expect: "先選再給簡短理由。",
  },
  {
    kind: "收尾反應", history: [["甲", "我找到耳機了", "又掉在外套口袋裡喔。"]],
    text: "謝謝", expect: "簡短回應或只按一個適合的表情，無須再開話題。",
  },
];

function prepareSample({ history = [], group = [], speaker = "甲", text, preferences }) {
  const user = (name, body) => ({ role: "user", content: buildUserTurn({ author: { username: name } }, body) });
  const turns = history.flatMap(([who, q, a]) => [user(who, q), { role: "assistant", content: a }]);
  const recent = [];
  for (const [who, q] of history.toReversed()) {
    if (who !== speaker) break;
    recent.unshift(q);
  }
  const hint = situationHint(text, { recent, preferences });
  const scene = buildGroupContextBlock(group.map(([who, body, parent], i) => ({
    line: `[${who}]: ${body}`, messageId: i + 1, replyToMessageId: parent,
  })));
  for (const content of [hint, scene]) if (content) turns.push({ role: "user", content });
  turns.push(user(speaker, text));
  const allowReactionOnly = smallTalk(text) === "ack";
  return { turns, suffix: buildReactionPromptBlock(allowReactionOnly), allowReactionOnly };
}

const dimensions = ["接話正確", "情緒分寸", "角色自然", "格式長度"];
const byDimension = value => Object.fromEntries(dimensions.map(d => [d, value]));

function reviewRow(id, sample, replies) {
  return { id, speaker: "甲", ...sample, replies, scores: replies.map(r => r == null ? null : byDimension(null)) };
}

function summarize(reviews, keys) {
  const byId = new Map(keys.map(k => [k.id, k]));
  assert.ok(keys.length && byId.size === keys.length && reviews.length === keys.length, "盲評題數或編號不符");
  const totals = new Map();
  for (const { id, replies, scores } of reviews) {
    const key = byId.get(id);
    assert.ok(key && key.models.length === scores?.length, `第 ${id} 題重複或欄位不齊`);
    assert.deepEqual(replies, key.replies, `第 ${id} 題的回覆或順序有變動`);
    byId.delete(id);
    key.models.forEach((name, i) => {
      if (!totals.has(name)) totals.set(name, { 評分數: 0, 未回覆: 0, 待複核: 0, ...byDimension(0) });
      const row = totals.get(name);
      if (replies[i] == null) {
        row.未回覆++;
        return;
      }
      for (const d of dimensions) {
        const score = scores[i]?.[d];
        assert.ok([0, 1, 2].includes(score), `第 ${id} 題第 ${i + 1} 個回答的「${d}」需填 0、1 或 2`);
        row[d] += score;
      }
      row.評分數++;
      if (key.flagged[i]) row.待複核++;
    });
  }
  for (const row of totals.values()) {
    for (const d of dimensions) row[d] = row.評分數 ? +(row[d] / row.評分數).toFixed(2) : null;
  }
  return Object.fromEntries(totals);
}

module.exports = { scenarios, prepareSample, reviewRow, summarize };
