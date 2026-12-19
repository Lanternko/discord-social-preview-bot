// Only model artifacts are fetched. Never send user text to the model hub.
const { model, modelPath } = require("../src/ai/semantic-search");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const revision = "2c4055b12046f11709e9df2c122e59ffbdc2f900";
const files = {
  "config.json": "05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7",
  "tokenizer.json": "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441",
  "tokenizer_config.json": "3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2",
  "onnx/model_quantized.onnx": "66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc",
};
const digest = data => createHash("sha256").update(data).digest("hex");
async function setup() {
  await fs.mkdir(path.join(modelPath, "onnx"), { recursive: true });
  for (const [file, hash] of Object.entries(files)) {
    const dest = path.join(modelPath, file);
    if (await fs.readFile(dest).then(data => digest(data) === hash, () => false)) continue;
    const response = await fetch(`https://huggingface.co/${model}/resolve/${revision}/${file}`, {
      signal: AbortSignal.timeout(180000),
    });
    if (!response.ok) throw Error(`${file} HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (digest(bytes) !== hash) throw Error(`Invalid checksum for ${file}`);
    await fs.writeFile(dest + ".tmp", bytes);
    await fs.rename(dest + ".tmp", dest);
  }
  console.log("Local memory model verified.");
}
setup().catch(err => { console.error(err.message); process.exitCode = 1; });
