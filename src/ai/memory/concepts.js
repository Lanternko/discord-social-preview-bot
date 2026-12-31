const { normalizeSearch } = require("../memory-search");

// Keep distinct intents separate: leaving a job voluntarily isn't a layoff.
// A tag is only a retrieval hint. Answers always quote the original words.
const groups = {
  abroad: "出國 海外 國外 出境 出遊海外",
  travel: "旅行 旅遊 度假 渡假 旅程 出遊 自由行 觀光",
  beach: "沙灘 海邊 海灘 海濱",
  flight: "搭飛機 機票 航班 搭機",
  hotel: "飯店 住宿 旅館 民宿 旅店",
  resign: "離職 辭職 請辭 提離職 不幹了 辭掉工作",
  layoff: "資遣 炒魷魚 炒掉 裁員 裁掉 解僱 解雇 開除 被開了 被公司炒",
  food: "美食 餐廳 好吃的店 美味 料理 餐館 小吃 吃飯 飯館",
  coffee: "咖啡 咖啡廳 咖啡店 cafe",
  meetup: "聚會 聚餐 約飯 飯局 集合 赴約 碰面 見面 聚一聚 相聚 約幾點 約在 約好 約定 約了 約哪",
  shop: "那家店 那間店 店家 店名 商店 店鋪 書店 麵店 咖啡店 飲料店 餐廳",
  plan: "行程 安排 計畫 計劃 規劃 日程 時刻表",
  game: "遊戲 電玩 打電動 手遊 打遊戲 連線開黑",
  gacha: "抽卡 十連 轉蛋 抽池 卡池 抽角 出金 保底",
  love: "感情 談戀愛 戀情 交往 脫單 戀愛 對象 另一半 情人 男友 女友",
  breakup: "失戀 分手 被甩 情變 分開了",
  health: "健康 生病 不舒服 身體不適 看醫生 就醫 看診 掛病號 身體欠安",
  cold: "感冒 流感 發燒 發熱 咳嗽",
  weather: "天氣 氣象 氣溫 天候 冷暖",
  rain: "下雨 降雨 雨天 陣雨 豪雨 雨勢 淋雨",
  buy: "購物 採買 血拼 下單 買東西 入手 網購 敗家 消費",
  work: "工作 職場 上班 公司 差事 職務",
  overtime: "加班 晚下班 留守公司 爆肝 趕工 超時工作 做到半夜",
  interview: "面試 面談 應徵 求職 找工作 投履歷",
  movie: "電影 影城 看電影 看戲 電影院 觀影",
  exercise: "運動 健身 重訓 鍛鍊 鍛煉 健身房",
  pet: "寵物 毛孩 毛小孩 養貓 養狗",
};

const patterns = Object.entries(groups).map(([tag, words]) => ["concept" + tag, words.split(" ")]);

function concepts(text) {
  return patterns.filter(([, words]) => words.some(word => text.includes(word))).map(([tag]) => tag);
}

// Locate the source wording, even when none of its characters are in the
// query. A long excerpt should contain the evidence that earned the hit.
function matchConcepts(text, tags) {
  let count = 0, offset = Infinity;
  for (const [tag, words] of patterns) {
    if (!tags.includes(tag)) continue;
    const word = words.find(w => text.includes(w));
    if (!word) continue;
    count++;
    offset = Math.min(offset, text.indexOf(word));
  }
  return { count, offset };
}

function tokens(normalized) {
  const out = [];
  for (const [word] of normalized.matchAll(/[a-z0-9]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu)) {
    if (/^[a-z0-9]/.test(word)) out.push(word);
    else {
      const chars = Array.from(word);
      for (let i = 1; i < chars.length; i++) out.push(chars[i - 1] + chars[i]);
    }
  }
  return out;
}

function stripSender(text) {
  return text.replace(/^<sender [^\n]*\n/, "");
}

function indexText(body, answer) {
  const text = normalizeSearch(stripSender(JSON.parse(body).content) + "\n" + (answer ? JSON.parse(answer).content : ""));
  return [...tokens(text), ...concepts(text)].join(" ");
}

module.exports = { concepts, matchConcepts, tokens, stripSender, indexText };
