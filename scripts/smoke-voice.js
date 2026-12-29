#!/usr/bin/env node
process.env.XIBAO_DB_PATH = ":memory:";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || "smoke-dummy";

// Exercise the shipped default in a clean module graph, before any helper
// imports intentionally load the active provider.
const env = { ...process.env };
delete env.VOICE_ENABLED;
require("node:child_process").execFileSync(process.execPath, ["-e", `
  const assert = require("node:assert/strict");
  const { handleVoiceCommand } = require("./src/voice-reply");
  const touched = () => assert.fail("sleeping voice touched provider");
  let replies = 0;
  handleVoiceCommand({ reply: async ({ content }) => {
    replies++;
    assert.match(content, /日文語音.*升級/);
  } }, {}, { generateAIReply: touched, synthesize: touched, warmup: touched,
    voiceProvider: { handleVoiceCommand: touched } }).then(() => {
    assert.equal(replies, 1);
    for (const name of ["voice-provider", "ai/chain", "tts-client", "voice-message"]) {
      assert.equal(require.cache[require.resolve("./src/" + name)], undefined);
    }
  });
`], { env, cwd: path.resolve(__dirname, "..") });
process.env.VOICE_ENABLED = "true";

const {
  VOICE_PERSONA,
  VOICE_REPAIR_PERSONA,
  sanitizeVoiceText,
  hasJapaneseKana,
  normalizeSpeechPronunciation,
  parseVoicePayload,
  interactionAsMessage,
  voiceGenerationOptions,
  formatVoiceQuestion,
  publishVoiceQuestion,
  publishVoiceTranscript,
  handleVoiceCommand,
} = require("../src/voice-reply");
const {
  MESSAGE_FLAG_IS_VOICE_MESSAGE,
  sendVoiceMessage,
} = require("../src/voice-message");
const { postTts } = require("../src/tts-client");
const { VOICE_COMMAND } = require("../src/commands");

let passed = 0;
let failed = 0;
async function it(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error(`    ${error.stack || error.message}`);
  }
}

function makeInteraction(text = "今天過得怎麼樣？") {
  const edits = [];
  const deferred = [];
  const replies = [];
  const followUps = [];
  return {
    id: "interaction-1",
    guildId: "guild-1",
    channelId: "channel-1",
    guild: { id: "guild-1", name: "測試群" },
    channel: { id: "channel-1", send: async () => {} },
    user: { id: "user-1", username: "測試者" },
    member: { displayName: "小測" },
    createdTimestamp: 1234,
    options: { getString: () => text },
    deferReply: async (payload) => deferred.push(payload),
    reply: async (payload) => replies.push(payload),
    editReply: async (payload) => edits.push(payload),
    followUp: async (payload) => followUps.push(payload),
    edits,
    deferred,
    replies,
    followUps,
  };
}

async function main() {
  console.log("voice prompt and sanitizer");
  // 西寶語音掛在阿拉蕾那顆共用 Irodori 上（8055, ref_id=xibao）；聽測勝出的
  // seed 由阿拉蕾的 start_tts_irodori.sh 以 TTS_VOICE_SEEDS=xibao=… 設定。
  await it("Xibao TTS launcher reuses the shared 8055 server instead of a second Irodori", () => {
    const launcher = fs.readFileSync(
      path.join(__dirname, "start-voice-tts.sh"),
      "utf8",
    );
    assert.match(launcher, /TTS_PORT=\$\{TTS_PORT:-8055\}/);
    assert.match(launcher, /exec bash "\$arale_start"/);
    assert.doesNotMatch(launcher, /TTS_PORT:-8056/);

    const araleStart = path.join(
      __dirname,
      "../../arale-persona-bot/server/start_tts_irodori.sh",
    );
    if (fs.existsSync(araleStart)) {
      assert.match(
        fs.readFileSync(araleStart, "utf8"),
        /TTS_VOICE_SEEDS="\$\{TTS_VOICE_SEEDS:-xibao=1082616115\}"/,
      );
    }
  });
  await it("uses a standalone bilingual spoken persona", () => {
    assert.match(VOICE_PERSONA, /台湾で自然に使う繁體中文/);
    assert.match(VOICE_PERSONA, /自然な話し言葉の日本語/);
    assert.match(VOICE_PERSONA, /西奈津美/);
    assert.match(VOICE_PERSONA, /質問そのものに直接答えて/);
    assert.match(VOICE_PERSONA, /相手の記憶、親しさ、グループの記憶、最近の会話/);
    assert.match(VOICE_PERSONA, /「表示：」と「読み：」/);
    assert.match(VOICE_PERSONA, /正しいカタカナ読みに直し/);
    assert.match(VOICE_REPAIR_PERSONA, /繁體中文の表示台詞/);
  });
  await it("keeps voice generation out of text history and memory", () => {
    const options = voiceGenerationOptions(VOICE_PERSONA);
    assert.equal(options.personaOverride, VOICE_PERSONA);
    assert.equal(options.includeHistory, false);
    assert.equal(options.recordMemory, false);
    assert.equal(options.includeContext, true);
    assert.deepEqual(options.providerOptions.deepSeek.thinking, { type: "enabled" });
    assert.equal(options.providerOptions.deepSeek.reasoningEffort, "high");
    assert.equal(options.providerOptions.deepSeek.reasoningHeadroom, 2048);
  });
  await it("strips markup, URLs and emoji before TTS", () => {
    assert.equal(
      sanitizeVoiceText("**うん** https://example.com :xibao: 😳 `大丈夫`。"),
      "うん 大丈夫。",
    );
  });
  await it("accepts kana and rejects Chinese-only text", () => {
    assert.equal(hasJapaneseKana("今日は大丈夫だよ。"), true);
    assert.equal(hasJapaneseKana("今天很好。"), false);
  });
  await it("keeps display spelling but normalizes known TTS pronunciations", () => {
    const parsed = parseVoicePayload(JSON.stringify({
      display: "ROSELIAも好きだけど、摳捷くんが特別かも。",
      speech: "ROSELIAも好きだけど、摳捷くんが特別かも。",
    }));
    assert.equal(parsed.displayText, "ROSELIAも好きだけど、摳捷くんが特別かも。");
    assert.equal(parsed.speechText, "ロゼリアも好きだけど、コジェックくんが特別かも。");
    assert.equal(normalizeSpeechPronunciation("RoseliaとKojek"), "ロゼリアとコジェック");
    const labelled = parseVoicePayload(
      "表示：ROSELIA 和摳捷對我都很重要。\n読み：ロゼリアとコジェックくん、どっちも大切だよ。",
    );
    assert.equal(labelled.displayText, "ROSELIA 和摳捷對我都很重要。");
    assert.equal(labelled.speechText, "ロゼリアとコジェックくん、どっちも大切だよ。");
  });

  console.log("slash command flow");
  await it("registers /voice with one required message option", () => {
    assert.equal(VOICE_COMMAND.name, "voice");
    assert.equal(VOICE_COMMAND.options[0].name, "message");
    assert.equal(VOICE_COMMAND.options[0].required, true);
  });
  await it("maps an interaction to the existing AI message context", () => {
    const interaction = makeInteraction();
    const client = { user: { id: "bot-1" } };
    const message = interactionAsMessage(interaction, client);
    assert.equal(message.author.id, "user-1");
    assert.equal(message.channelId, "channel-1");
    assert.equal(message.client, client);
  });
  await it("sends voice and keeps the text-memory path disabled", async () => {
    const interaction = makeInteraction();
    const client = { rest: {} };
    let aiOptions;
    let ttsText;
    const events = [];
    const result = await handleVoiceCommand(interaction, client, {
      warmup: () => {},
      generateAIReply: async (_message, _text, options) => {
        events.push("generate");
        aiOptions = options;
        return "表示：嗯，今天過得還滿開心的。\n読み：うん、今日はちょっと嬉しかった。";
      },
      synthesize: async (text) => {
        events.push("tts");
        ttsText = text;
        return { ogg: Buffer.from("ogg"), durationSecs: 1, waveform: "AA==" };
      },
      publishVoiceTranscript: async (target, text) => {
        events.push(`text:${text}`);
        await target.editReply({ content: text, allowedMentions: { parse: [] } });
        return true;
      },
      publishVoiceQuestion: async (target, text) => {
        events.push(`question:${text}`);
        await target.reply({ content: formatVoiceQuestion(target, text) });
        return true;
      },
      sendVoiceMessage: async () => {
        events.push("voice");
        return true;
      },
    });
    assert.equal(result, true);
    assert.equal(aiOptions.personaOverride, VOICE_PERSONA);
    assert.equal(aiOptions.includeHistory, false);
    assert.equal(aiOptions.recordMemory, false);
    assert.equal(aiOptions.includeEmojiPrompt, false);
    assert.equal(ttsText, "うん、今日はちょっと嬉しかった。");
    assert.deepEqual(events, [
      "question:今天過得怎麼樣？",
      "generate",
      "text:嗯，今天過得還滿開心的。",
      "tts",
      "voice",
    ]);
    assert.equal(interaction.deferred.length, 0);
    assert.equal(interaction.replies.length, 1);
    assert.equal(interaction.replies[0].content, "> **小測：** 今天過得怎麼樣？");
    assert.equal(interaction.edits.length, 1);
    assert.equal(interaction.followUps.length, 0);
  });
  await it("falls back to the transcript when TTS is unavailable", async () => {
    const interaction = makeInteraction();
    const result = await handleVoiceCommand(interaction, {}, {
      warmup: () => {},
      generateAIReply: async () => JSON.stringify({
        display: "雖然有點緊張，但能和你說話很開心。",
        speech: "少し緊張するけど、話せて嬉しい。",
      }),
      publishVoiceTranscript: async () => true,
      synthesize: async () => null,
      sendVoiceMessage: async () => {
        throw new Error("must not send");
      },
    });
    assert.equal(result, false);
    assert.match(interaction.followUps[0].content, /語音服務暫時不可用/);
    assert.match(interaction.followUps[0].content, /文字台詞已經送出/);
  });
  await it("translates a plain Chinese display reply into a Japanese speech script", async () => {
    const interaction = makeInteraction();
    const calls = [];
    let ttsText = "";
    const result = await handleVoiceCommand(interaction, {}, {
      warmup: () => {},
      generateAIReply: async (_message, text, options) => {
        calls.push({ text, options });
        return calls.length === 1
          ? "我也喜歡 ROSELIA，但摳捷對我來說可能更特別。"
          : "ロゼリアも好きだけど、コジェックくんが特別かも。";
      },
      synthesize: async (text) => {
        ttsText = text;
        return { ogg: Buffer.from("ogg"), durationSecs: 1, waveform: "AA==" };
      },
      publishVoiceTranscript: async () => true,
      sendVoiceMessage: async () => true,
    });
    assert.equal(result, true);
    assert.equal(calls.length, 2);
    assert.match(calls[1].text, /繁體中文/);
    assert.match(calls[1].text, /ROSELIA/);
    assert.equal(calls[1].options.personaOverride, VOICE_REPAIR_PERSONA);
    assert.equal(calls[1].options.includeContext, false);
    assert.equal(ttsText, "ロゼリアも好きだけど、コジェックくんが特別かも。");
  });
  await it("does not send Chinese to TTS when the Japanese repair also fails", async () => {
    const interaction = makeInteraction();
    let called = false;
    let generations = 0;
    await handleVoiceCommand(interaction, {}, {
      warmup: () => {},
      generateAIReply: async () => {
        generations += 1;
        return "今天很好。";
      },
      synthesize: async () => {
        called = true;
      },
    });
    assert.equal(generations, 2);
    assert.equal(called, false);
    assert.match(interaction.followUps[0].content, /語音台詞生成失敗/);
  });

  await it("publishes the slash-command question for the whole channel", async () => {
    const interaction = makeInteraction("@everyone\nROSELIA怎麼念？");
    assert.equal(
      formatVoiceQuestion(interaction, "@everyone\nROSELIA怎麼念？"),
      "> **小測：** @everyone\n> ROSELIA怎麼念？",
    );
    const ok = await publishVoiceQuestion(interaction, "@everyone\nROSELIA怎麼念？");
    assert.equal(ok, true);
    assert.deepEqual(interaction.replies[0].allowedMentions, { parse: [] });
  });

  await it("publishes the interaction transcript without allowing mentions", async () => {
    let payload;
    const ok = await publishVoiceTranscript(
      { followUp: async (value) => { payload = value; } },
      "今天沒問題喔。",
    );
    assert.equal(ok, true);
    assert.equal(payload.content, "今天沒問題喔。");
    assert.deepEqual(payload.allowedMentions, { parse: [] });
  });

  console.log("TTS and Discord transport");
  await it("parses the Irodori TTS response contract", async () => {
    const fetchImpl = async (_url, request) => {
      assert.deepEqual(JSON.parse(request.body), { text: "こんにちは" });
      return {
        ok: true,
        headers: new Headers({ "x-duration-secs": "1.25", "x-waveform": "AQI=" }),
        arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
      };
    };
    const audio = await postTts({ text: "こんにちは" }, fetchImpl);
    assert.equal(audio.durationSecs, 1.25);
    assert.equal(audio.waveform, "AQI=");
    assert.deepEqual([...audio.ogg], [1, 2, 3]);
  });
  await it("uses Discord's voice-message flag and attachment metadata", async () => {
    let route;
    let payload;
    const client = {
      rest: { post: async (r, p) => { route = r; payload = p; } },
    };
    const ok = await sendVoiceMessage(client, "channel-1", {
      ogg: Buffer.from([1]), durationSecs: 2.5, waveform: "AQ==",
    });
    assert.equal(ok, true);
    assert.equal(route, "/channels/channel-1/messages");
    assert.equal(payload.body.flags, MESSAGE_FLAG_IS_VOICE_MESSAGE);
    assert.equal(payload.body.attachments[0].duration_secs, 2.5);
    assert.equal(payload.files[0].contentType, "audio/ogg");
  });

  console.log(`\nvoice smoke: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main();
