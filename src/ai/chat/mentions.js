const { sanitizeName } = require("../../utils");

function mentionName(message, id) {
  const member = message.mentions?.members?.get?.(id);
  const user = message.mentions?.users?.get?.(id) || member?.user;
  return sanitizeName(member?.displayName || user?.globalName || user?.displayName || user?.username || "群友")
    .replaceAll("@", "＠") || "群友";
}

// Keep names in the prompt, but never let a nickname trigger a command,
// skill, or memory search. Scope and identity still use Discord's raw IDs.
function mentionText(message, client = message.client) {
  const role = message.guild?.members?.me?.roles?.botRole?.id;
  const render = names => (message.content || "").replace(/<@([!&]?)(\d+)>/g, (token, prefix, id) => {
    if (prefix === "&") return id === role ? "" : token;
    if (id === client?.user?.id) return "";
    return names ? `@${mentionName(message, id)}` : "";
  }).normalize("NFC").trim();
  return { text: render(true), intentText: render(false) };
}

module.exports = { mentionName, mentionText };
