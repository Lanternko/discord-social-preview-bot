const { VOICE_ENABLED } = require("./config");

// VoiceProvider implements handleVoiceCommand(interaction, client, dependencies).
// Keep both the optional provider and its model/TTS dependencies off the cold path.
async function handleVoiceCommand(interaction, client, dependencies = {}) {
  if (!VOICE_ENABLED) {
    await interaction.reply({
      content: "日文語音還在升級，先讓我的聲音睡一下。用打字的話，我在喔。",
      allowedMentions: { parse: [] },
    });
    return true;
  }
  const provider = dependencies.voiceProvider ?? require("./voice-provider");
  return provider.handleVoiceCommand(interaction, client, dependencies);
}

module.exports = { handleVoiceCommand };
// Existing offline tools import these directly.
for (const name of [
  "VOICE_PERSONA", "VOICE_REPAIR_PERSONA", "sanitizeVoiceText", "hasJapaneseKana",
  "normalizeSpeechPronunciation", "parseVoicePayload", "interactionAsMessage",
  "voiceGenerationOptions", "generateVoiceReply", "formatVoiceQuestion",
  "publishVoiceQuestion", "publishVoiceTranscript",
]) {
  Object.defineProperty(module.exports, name, {
    enumerable: true, get: () => require("./voice-provider")[name],
  });
}
