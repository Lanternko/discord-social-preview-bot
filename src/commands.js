const { handleVoiceCommand } = require("./voice-reply");
const {
  SERVER_COUNT_COMMAND,
  HELP_COMMAND,
  TIER_COMMAND,
  LANGUAGE_COMMAND,
  AI_CHAT_COMMAND,
  REPOST_POLICE_COMMAND,
  SCHEDULE_COMMAND,
  MEMORY_COMMAND,
  AI_KEY_COMMAND,
  DELETE_MESSAGE_COMMAND,
  VOICE_COMMAND,
  ensureApplicationCommands,
} = require("./discord/commands/registry");
const { handleTierCommand, handleAiKeyCommand } = require("./discord/commands/ai-tier");
const { handleLanguageCommand, handleRepostPoliceCommand, handleDeleteMessageContext } = require("./discord/commands/admin");
const { handleScheduleCommand } = require("./discord/commands/schedule");
const { handleMemoryCommand } = require("./discord/commands/memory");
const { buildHelpMessage, handleInteraction } = require("./discord/commands/dispatch");

module.exports = {
  HELP_COMMAND,
  SERVER_COUNT_COMMAND,
  TIER_COMMAND,
  LANGUAGE_COMMAND,
  AI_CHAT_COMMAND,
  REPOST_POLICE_COMMAND,
  SCHEDULE_COMMAND,
  MEMORY_COMMAND,
  AI_KEY_COMMAND,
  DELETE_MESSAGE_COMMAND,
  handleDeleteMessageContext,
  VOICE_COMMAND,
  ensureApplicationCommands,
  buildHelpMessage,
  handleTierCommand,
  handleLanguageCommand,
  handleRepostPoliceCommand,
  handleScheduleCommand,
  handleMemoryCommand,
  handleAiKeyCommand,
  handleVoiceCommand,
  handleInteraction,
};
