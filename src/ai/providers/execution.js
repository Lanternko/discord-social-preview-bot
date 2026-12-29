// Bind per-layer settings without losing the per-run cancellation signal.
function withOptions(call, options) {
  return (turns, persona, maxTokens, { signal } = {}) =>
    call(turns, persona, maxTokens, { ...options, signal });
}

// Bound even a transport that fails to honour abort. The transport still gets
// the signal so fetch can stop streaming a response and free the connection.
async function callUntilAborted(provider, { turns, persona, maxTokens, signal }) {
  signal.throwIfAborted();
  let cancel;
  const aborted = new Promise(resolve => {
    cancel = () => resolve(null);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([provider.call(turns, persona, maxTokens, { signal }), aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

module.exports = { withOptions, callUntilAborted };
