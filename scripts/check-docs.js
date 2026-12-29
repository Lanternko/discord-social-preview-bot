// Compare the source inventory with real Markdown destinations, not file names in prose.
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const indexed = new Set();
const errors = [];
const archive = "docs/archive/translation-evals";
const reports = new Set();

for (const file of ["AGENTS.md", "CLAUDE.md", "README.md", "todo.md", ...fs.globSync("docs/**/*.md", { cwd: root })]) {
  const body = fs.readFileSync(path.join(root, file), "utf8");
  for (const [, href] of body.matchAll(/\]\(([^)]+)\)/g)) {
    if (/^(?:[a-z]+:|#)/i.test(href)) continue;
    const target = path.resolve(root, path.dirname(file), href.split("#")[0]);
    if (!fs.existsSync(target)) errors.push(`${file} → ${href}`);
    if (file === "docs/translation-test.md") reports.add(path.relative(root, target));
    if (file === "docs/architecture.md") indexed.add(path.relative(root, target));
  }
}
for (const file of fs.globSync("docs/translation-*.json", { cwd: root })) {
  errors.push(file + " 請移至 " + archive);
}
for (const file of fs.globSync(archive + "/*.json", { cwd: root })) {
  if (!reports.has(file)) errors.push("docs/translation-test.md 缺少 " + file);
}
const sources = fs.globSync("src/**/*", { cwd: root, withFileTypes: true }).filter(entry => entry.isFile());
for (const entry of sources) {
  const file = path.relative(root, path.join(entry.parentPath, entry.name));
  if (!indexed.has(file)) errors.push(`docs/architecture.md 缺少 ${file}`);
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`文件路徑有效，架構索引涵蓋 ${sources.length} 個來源檔。`);
}
