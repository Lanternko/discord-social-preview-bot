const { core, background } = require("./core");
const { examples } = require("./examples");

const render = example => example.lines.join("\n");
const DEFAULT_AI_PERSONA = [
  core, "對話示例，學接話的節奏，用自己的話回。", ...examples.filter(e => !e.match).map(render),
].join("\n\n");

function situationHint(text) {
  const fact = background.find(([match]) => match.test(text));
  const sample = examples.find(e => e.match?.test(text));
  return [fact && "相關背景：" + fact[1], sample && "語氣參考（非本次對話）\n" + render(sample)]
    .filter(Boolean).join("\n");
}

module.exports = { DEFAULT_AI_PERSONA, situationHint };
