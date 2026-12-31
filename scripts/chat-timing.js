// Read existing log lines from stdin. Never echo the text or provider label.
const { createInterface } = require("node:readline");

async function summarizeTimings(lines) {
  const groups = new Map();
  for await (const line of lines) {
    const start = line.indexOf("[chat-timing] ");
    if (start === -1) continue;
    const fields = Object.fromEntries(line.slice(start + 14).trim().split(/\s+/).map(pair => pair.split("=")));
    const { route, media, outcome, recall, rewrite } = fields;
    if (![route, media, outcome].every(value => value && /^[a-z-]+$/.test(value))) continue;
    const kind = rewrite === "1" ? "rewrite" : recall === "1" ? "recall" : "normal";
    const group = [route, media, kind, outcome].join("/");
    const times = ["totalMs", "prepMs", "modelMs", "postMs", "sendMs"].map(key => Number(fields[key]));
    if (!times.every(t => Number.isSafeInteger(t) && t >= 0)) continue;
    if (!groups.has(group)) groups.set(group, times.map(() => []));
    times.forEach((t, i) => groups.get(group)[i].push(t));
  }
  const report = {};
  for (const [key, [total, prep, model, post, send]] of groups) {
    const percentile = (samples, p) => samples.sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1];
    report[key] = {
      count: total.length, p50Ms: percentile(total, 0.5), p95Ms: percentile(total, 0.95),
      prepP95: percentile(prep, 0.95), modelP95: percentile(model, 0.95),
      postP95: percentile(post, 0.95), sendP95: percentile(send, 0.95),
    };
  }
  return report;
}

if (require.main === module) {
  summarizeTimings(createInterface({ input: process.stdin })).then(report => console.table(report));
}

module.exports = { summarizeTimings };
