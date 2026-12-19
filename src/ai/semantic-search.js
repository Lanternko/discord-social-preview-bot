// Run only on explicit recall misses. A single bounded batch avoids a queue
// on busy guilds. The worker never stores text or per-member embeddings.
const { Worker, isMainThread, parentPort } = require("node:worker_threads");
const path = require("node:path");
const fs = require("node:fs");
const model = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const directory = path.resolve(__dirname, "../../node_modules/.cache/xibao-semantic");
const modelPath = path.join(directory, model);

if (!isMainThread && require.main === module) {
  const { env, pipeline } = require("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.localModelPath = directory + path.sep;
  const encoder = pipeline("feature-extraction", model, {
    dtype: "q8", device: "cpu", local_files_only: true,
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
  });
  parentPort.on("message", async texts => {
    const encode = await encoder;
    const vectors = [];
    for (let i = 0; i < texts.length; i += 8) {
      const output = await encode(texts.slice(i, i + 8), { pooling: "mean", normalize: true });
      vectors.push(...output.tolist());
      output.dispose();
    }
    const q = vectors.shift();
    parentPort.postMessage(vectors.map(v => v.reduce((sum, x, i) => sum + x * q[i], 0)));
  });
}

let worker;
let busy = false;
function semanticScores(query, candidates) {
  if (busy || !query || !candidates.length || process.env.AI_SEMANTIC_SEARCH === "false" ||
      !fs.existsSync(path.join(modelPath, "onnx/model_quantized.onnx"))) return [];
  try {
    worker ??= new Worker(__filename, { execArgv: [] });
  } catch {
    return [];
  }
  busy = true;
  return new Promise(resolve => {
    const current = worker;
    const finish = (scores = []) => {
      clearTimeout(timer);
      current.off("message", finish);
      current.off("error", fail);
      current.off("exit", fail);
      current.unref();
      busy = false;
      resolve(scores);
    };
    const fail = () => {
      worker = null;
      current.on("error", () => {});
      current.terminate();
      finish();
    };
    const timer = setTimeout(fail, 4500);
    current.ref();
    current.once("message", finish);
    current.once("error", fail);
    current.once("exit", fail);
    current.postMessage([query, ...candidates.slice(0, 24)].map(t => t.slice(0, 120).toWellFormed()));
  });
}

module.exports = { semanticScores, model, modelPath };
