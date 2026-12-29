// All browser and network boundaries are fake. Exercise the real job lifecycle.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setTimeout: sleep } = require("node:timers/promises");
const { createBrowserPool } = require("../src/browser-pool");

async function test() {
  const browsers = [], contexts = [];
  let fail = true, creating, count = 0, peak = 0;
  const pool = createBrowserPool({
    maxConcurrent: 2, idleMs: 25,
    async launch() {
      if (fail) { fail = false; throw Error("launch failed"); }
      const browser = new EventEmitter();
      browsers.push(browser);
      browser.close = async () => {
        browser.closed = true;
        browser.emit("disconnected");
      };
      browser.newContext = async options => {
        count++;
        peak = Math.max(peak, count);
        await creating?.promise;
        const context = {
          options,
          async close() {
            assert.ok(!context.closed);
            context.closed = true;
            count--;
          },
        };
        contexts.push(context);
        return context;
      };
      return browser;
    },
  });
  const run = (job, signal) => pool.withBrowserContext({ offline: true }, job, { signal });
  await assert.rejects(run(() => {}), /launch failed/);
  const jobs = await Promise.all(Array.from({ length: 6 }, () => run(async ctx => {
    assert.ok(ctx.options.offline);
    await sleep(2);
    return ctx;
  })));
  assert.equal(browsers.length, 1);
  assert.equal(new Set(jobs).size, 6);
  assert.equal(peak, 2);
  assert.equal(count, 0);
  await assert.rejects(run(() => { throw Error("failed job"); }), /failed job/);
  assert.ok(contexts.at(-1).closed);
  browsers[0].emit("disconnected");
  await run(() => {});
  assert.equal(browsers.length, 2);

  const gate = Promise.withResolvers();
  const blockers = [run(() => gate.promise), run(() => gate.promise)];
  const ctrl = new AbortController();
  const queued = run(() => assert.fail("cancelled queued job ran"), ctrl.signal);
  ctrl.abort();
  await assert.rejects(queued, { name: "AbortError" });
  gate.resolve();
  await Promise.all(blockers);

  const abort = new AbortController();
  const inFlight = run(() => new Promise(() => {}), abort.signal);
  await sleep(1);
  abort.abort();
  await assert.rejects(inFlight, { name: "AbortError" });
  assert.ok(contexts.at(-1).closed);

  creating = Promise.withResolvers();
  const late = new AbortController();
  const job = run(() => assert.fail("late context ran"), late.signal);
  await sleep(1);
  late.abort();
  await assert.rejects(job, { name: "AbortError" });
  assert.equal(count, 1);
  creating.resolve();
  await sleep(1);
  assert.equal(count, 0);
  assert.ok(contexts.every(c => c.closed));
  await sleep(60);
  assert.equal(browsers[1].closed, true);
  await run(() => {});
  assert.equal(browsers.length, 3);
  await pool.close();
  assert.ok(browsers[2].closed);

  // The CLI parser must work in-process without sharing cookies or opening a browser.
  const { probePage } = require("../src/threads-probe.cjs");
  const cookies = [];
  const context = {
    addCookies: async entries => cookies.push(...entries),
    newPage: async () => ({
      goto: async () => {}, waitForLoadState: async () => {}, waitForTimeout: async () => {},
      evaluate: async () => ({ title: "  標題  ", author: "名字\n 第二行", description: "文".repeat(4500) }),
    }),
  };
  const result = await probePage(context, "https://www.ptt.cc/bbs/Test/M.1.html", [{ name: "session", value: "fake" }]);
  assert.equal(result.author, "名字 第二行");
  assert.equal(result.description.length, 4000);
  assert.deepEqual(cookies.map(c => c.name), ["over18", "over18", "session"]);
  console.log("Browser reuse, concurrency, cancellation, cleanup, idle restart and probe parsing passed.");
}

test().catch(error => { console.error(error); process.exitCode = 1; });
