const { AI_MEMORY_QUERY_REWRITE } = require("../../config");
const { MEMORY_PROVIDER_CHAIN } = require("../providers/chain-builder");
const { runProviderChain } = require("../providers/runner");

// Only the direct, non-thinking Flash layer. No fallback to a reasoning model
// and no chat persona, previous turns, alias expansion or retrieved snippets.
const direct = MEMORY_PROVIDER_CHAIN.find(entry =>
  entry.label.startsWith("deepseek:") && entry.options?.thinking?.type === "disabled");

async function rewriteRecallQuery(words, signal) {
  const result = await runProviderChain([{ ...direct, circuitKey: "memory-query-rewrite" }],
    [{ role: "user", content: words }],
    "將搜尋詞改寫為最多三組精簡的台灣繁中近義詞。保留否定與人名。只輸出 JSON 字串陣列。",
    64, { signal, deadlineMs: 1100 });
  if (!result) return [];
  return JSON.parse(result.text);
}

module.exports = { rewriteRecallQuery: AI_MEMORY_QUERY_REWRITE && direct ? rewriteRecallQuery : null };
