const { BROWSER_POOL_IDLE_MS, BROWSER_POOL_MAX_CONCURRENT } = require("./config");

function createBrowserPool({
  launch = () => require("playwright").chromium.launch({ headless: true }),
  idleMs = BROWSER_POOL_IDLE_MS,
  maxConcurrent = BROWSER_POOL_MAX_CONCURRENT,
} = {}) {
  let pending, idleTimer, active = 0;
  const queue = new Set();

  function getBrowser() {
    if (!pending) {
      const opening = Promise.resolve().then(launch).then(browser => {
        browser.once("disconnected", forget);
        return browser;
      }).catch(error => {
        forget();
        throw error;
      });
      function forget() {
        if (pending === opening) pending = null;
      }
      pending = opening;
    }
    return pending;
  }

  async function close() {
    clearTimeout(idleTimer);
    const current = pending;
    pending = null;
    const browser = await current;
    await browser?.close();
  }

  function acquire(signal) {
    signal?.throwIfAborted();
    clearTimeout(idleTimer);
    if (active < maxConcurrent) {
      active++;
      return;
    }
    return new Promise((resolve, reject) => {
      const admit = () => {
        queue.delete(admit);
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        queue.delete(admit);
        reject(signal.reason);
      };
      queue.add(admit);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  function release() {
    const next = queue.values().next().value;
    if (next) return next();
    if (--active === 0 && pending) {
      idleTimer = setTimeout(() => close().catch(() => {}), idleMs);
      idleTimer.unref();
    }
  }

  async function withBrowserContext(options, job, { signal } = {}) {
    await acquire(signal);
    let cancel;
    const aborted = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    // A caller can time out while Chromium is still launching or creating a
    // context. Retain the slot until that late context is closed, too.
    async function run() {
      let context;
      try {
        signal?.throwIfAborted();
        const browser = await getBrowser();
        signal?.throwIfAborted();
        context = await browser.newContext(options);
        signal?.throwIfAborted();
        return await Promise.race([job(context), aborted]);
      } finally {
        try {
          await context?.close();
        } finally {
          signal?.removeEventListener("abort", cancel);
          release();
        }
      }
    }
    return Promise.race([run(), aborted]);
  }

  return { withBrowserContext, close };
}

const shared = createBrowserPool();
module.exports = { createBrowserPool, withBrowserContext: shared.withBrowserContext, closeBrowserPool: shared.close };
