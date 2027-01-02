#!/usr/bin/env node
process.env.XIBAO_DB_PATH = ":memory:";
// Offline smoke for reels as real videos (src/social-video.js, src/video.js) and
// 西寶 watching a replied-to video (src/ai/video-context.js, src/ai/chain.js).
// yt-dlp, ffmpeg and every API are faked.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-video-"));
Object.assign(process.env, {
  DISCORD_TOKEN: "smoke-dummy",
  GROQ_API_KEY: "smoke-dummy",
  DEEPSEEK_API_KEY: "smoke-dummy",
  VIDEO_CACHE_DIR: path.join(tmp, "cache"),
  VIDEO_QA_MAX_SECONDS: "600",
  VIDEO_QA_FRAMES: "8",
  AI_FREE_DAILY_LIMIT: "2",
});
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

const social = require("../src/social-video");
const context = require("../src/ai/video-context");
const { fetchVideoAttachment } = require("../src/video");
const { resolveOutgoing } = require("../src/discord-io");
const memoryPrefs = require("../src/memory-preferences");

let passed = 0;
async function it(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}\n${error.stack}`);
    process.exitCode = 1;
  }
}

async function stubbed(target, stubs, fn) {
  const saved = Object.fromEntries(Object.keys(stubs).map((k) => [k, target[k]]));
  Object.assign(target, stubs);
  try {
    return await fn();
  } finally {
    Object.assign(target, saved);
  }
}

// Stands in for yt-dlp: writes the -o file and prints the info lines.
function fakeYtDlp(infos, { bytes = 1000, calls = [] } = {}) {
  return async (command, args) => {
    calls.push(args);
    if (infos.length) fs.writeFileSync(args[args.indexOf("-o") + 1], Buffer.alloc(bytes));
    return { ok: true, stdout: infos.map((i) => JSON.stringify(i)).join("\n"), error: "" };
  };
}

const guild = { id: "g1", premiumTier: 0 };
// Fresh per run: the daily counter is stored on disk.
const QUOTA_GUILD = `smoke-${Date.now()}`;
const BOT = "bot";
function message(id, content, extra = {}) {
  return {
    id, content, channelId: "c1", guildId: "g1", guild,
    author: { id: `u${id}`, username: "u", bot: false },
    client: { user: { id: BOT } },
    attachments: new Map(), embeds: [],
    channel: { messages: { fetch: async () => new Map() } },
    ...extra,
  };
}
const mp4 = (id = "a1") => new Map([[id, {
  id, url: `https://cdn.discordapp.com/${id}.mp4?ex=1`, contentType: "video/mp4", size: 10,
}]]);
const REEL = "https://www.instagram.com/reel/DcA0yXWMF4E/";

(async () => {
  console.log("toSocialVideoSource");
  await it("accepts only known video page shapes", () => {
    const url = (raw) => social.toSocialVideoSource(raw)?.url ?? null;
    assert.equal(url("https://instagram.com/reels/DcA0yXWMF4E/?igsh=x"), REEL);
    assert.equal(url("https://youtube.com/shorts/jNQXAC9IVRw?si=x"), "https://www.youtube.com/watch?v=jNQXAC9IVRw");
    assert.equal(url("https://youtu.be/jNQXAC9IVRw"), "https://www.youtube.com/watch?v=jNQXAC9IVRw");
    assert.equal(url("https://www.facebook.com/share/r/19tJ/?mibextid=x"), "https://www.facebook.com/share/r/19tJ/");
    assert.equal(url("https://b23.tv/abc123"), "https://b23.tv/abc123");
    assert.equal(url("https://m.bilibili.com/video/BV1xx411c7mD?p=1"), "https://www.bilibili.com/video/BV1xx411c7mD/");
    assert.equal(social.toSocialVideoSource("https://x.com/a/status/1").certain, false);
    for (const bad of [
      "http://www.instagram.com/reel/DcA0yXWMF4E/",
      "https://user:pw@www.youtube.com/watch?v=jNQXAC9IVRw",
      "https://youtube.com:8443/watch?v=jNQXAC9IVRw",
      "https://www.youtube.com.evil.test/watch?v=jNQXAC9IVRw",
      "https://www.youtube.com/watch?v=--exec",
      "http://127.0.0.1/x.mp4", "file:///etc/passwd", "--exec", "",
    ]) assert.equal(url(bad), null, bad);
  });

  await it("share links resolve only onto an accepted shape", async () => {
    const share = "https://www.facebook.com/share/r/19tJ/";
    const to = (location) => stubbed(globalThis, {
      fetch: async () => new Response(null, { status: 302, headers: { location } }),
    }, () => social.resolveShareLink(share));
    assert.equal(await to("https://www.facebook.com/reel/123/?x=1"), "https://www.facebook.com/reel/123/");
    assert.equal(await to("http://169.254.169.254/latest"), share);
    await stubbed(globalThis, { fetch: async () => assert.fail("no fetch") }, () => social.resolveShareLink(REEL));
  });

  console.log("fetchSocialVideo");
  await it("downloads once, then serves the cache; the url follows --", async () => {
    const calls = [];
    const run = fakeYtDlp([{ title: "t", channel: "handle", uploader: "Name", duration: 9 }], { calls });
    const url = "https://www.instagram.com/reel/AAAAAAAAAAA/";
    const [a, b] = await Promise.all([social.fetchSocialVideo(url, { run }), social.fetchSocialVideo(url, { run })]);
    assert.equal(a.ok && b.ok, true);
    assert.equal((await social.fetchSocialVideo(url, { run })).cached, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(-2), ["--", url]);
    assert.ok(calls[0].includes("all,-generic"));
  });
  await it("reports carousels, over-long, private and failed downloads", async () => {
    const reason = async (id, run) =>
      (await social.fetchSocialVideo(`https://www.instagram.com/reel/${id}/`, { run })).reason;
    const failing = (error) => async () => ({ ok: false, stdout: "", error });
    assert.equal(await reason("B1", fakeYtDlp([{ id: 1 }, { id: 2 }])), "multiple");
    assert.equal(await reason("B2", fakeYtDlp([])), "too-long");
    assert.equal(await reason("B3", failing("This content isn't available to everyone")), "unavailable");
    assert.equal(await reason("B4", failing("timeout")), "timeout");
    assert.equal(await reason("B5", failing("boom")), "failed");
    assert.equal(await reason("B6", async () => { throw new Error("spawn"); }), "failed");
  });
  await it("prune drops expired and over-cap files, never foreign ones", async () => {
    const dir = process.env.VIDEO_CACHE_DIR;
    const old = path.join(dir, `${"a".repeat(32)}.mp4`);
    const foreign = path.join(dir, "keep.txt");
    fs.writeFileSync(old, "x");
    fs.writeFileSync(foreign, "x");
    fs.utimesSync(old, 1, 1);
    const work = await social.makeWorkDir();
    const running = await social.makeWorkDir();
    fs.writeFileSync(path.join(work, "input"), "x");
    fs.utimesSync(work, 1, 1);
    fs.utimesSync(foreign, 1, 1);
    await social.pruneVideoCache();
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(foreign), true);
    assert.equal(fs.existsSync(work), false);
    assert.equal(fs.existsSync(running), true);
  });
  await it("a missing binary or a hang resolves instead of throwing", async () => {
    assert.equal((await social.runCommand("no-such-binary-xyz", [], { timeoutMs: 1000 })).ok, false);
    const hung = await social.runCommand(process.execPath, ["-e", "setInterval(()=>{},1e3)"], { timeoutMs: 200 });
    assert.equal(hung.error, "timeout");
  });
  await it("child processes never see the bot's keys", async () => {
    const seen = await social.runCommand(process.execPath, ["-p", "JSON.stringify(process.env)"], { timeoutMs: 5000 });
    assert.equal(seen.ok, true);
    assert.equal(/smoke-dummy/.test(seen.stdout), false);
  });
  await it("shrink bitrate fits the cap or refuses", () => {
    const cap = 25 * 1024 * 1024;
    const kbps = social.shrinkBitrateKbps(100, cap);
    assert.ok(((kbps + 96) * 1000 * 100) / 8 < cap);
    assert.equal(social.shrinkBitrateKbps(1200, cap), null);
    assert.equal(social.shrinkBitrateKbps(0, cap), null);
  });

  console.log("instagram preview");
  const payload = () => ({
    videoAttachment: { instagramPage: REEL },
    content: "https://viewer.example/reel/1/",
    fallbackContents: ["https://viewer2.example/reel/1/"],
  });
  await it("a downloaded reel becomes a file with its caption card", async () => {
    await stubbed(social, {
      fetchSocialVideo: async () => ({ ok: true, file: "f", bytes: 5, meta: { uploader: "Name", handle: "handle", description: "圖說" } }),
      readVideoWithin: async () => Buffer.from("video"),
    }, async () => {
      const out = await resolveOutgoing(payload(), { guild }, { fetchVideoAttachment });
      assert.equal(out.files.length, 1);
      assert.equal(out.content, undefined);
      assert.equal(out.fallbackContents, undefined);
      assert.equal(out.embeds[0].data.description, "圖說");
      assert.match(out.embeds[0].data.author.name, /handle/);
    });
  });
  await it("a failed or unfittable reel keeps the viewer chain", async () => {
    for (const stubs of [
      { fetchSocialVideo: async () => ({ ok: false, reason: "failed" }) },
      { fetchSocialVideo: async () => ({ ok: true, file: "f", meta: {} }), readVideoWithin: async () => null },
    ]) {
      await stubbed(social, stubs, async () => {
        const out = await resolveOutgoing(payload(), { guild }, { fetchVideoAttachment });
        assert.equal(out.files, undefined);
        assert.equal(out.content, "https://viewer.example/reel/1/");
        assert.equal(out.fallbackContents.length, 1);
      });
    }
  });

  console.log("video questions");
  await it("tells questions from reactions", () => {
    for (const q of ["他在講什麼", "幫我翻譯", "這個動作怎麼做", "他在幹嘛", "講重點", "what is he saying"])
      assert.equal(context.isVideoQuestion(q), true, q);
    for (const q of ["", "笑死", "好可愛", "哈哈哈", "太扯了"])
      assert.equal(context.isVideoQuestion(q), false, q);
  });
  await it("finds an upload, a link, her own preview and a follow-up", async () => {
    const find = (m) => context.findVideoSource(m, { channelId: "c1", guildId: "g1" });
    assert.equal((await find(message("1", "", { attachments: mp4() }))).key, "discord:a1");
    const link = message("2", `看 ${REEL}`);
    assert.equal((await find(link)).key, REEL);
    const threads = message("3", "https://www.threads.com/@a/post/1");
    const preview = message("4", "", { author: { id: BOT }, reference: { messageId: "3" }, attachments: mp4("p") });
    const other = message("5", "", { author: { id: BOT }, reference: { messageId: "9" }, attachments: mp4("q") });
    threads.channel = { messages: { fetch: async () => new Map([["5", other], ["4", preview]]) } };
    assert.equal((await find(threads)).key, "discord:p");
    // A Threads video card comes back with no attachments, only galleries.
    const clip = "https://cdn.discordapp.com/attachments/1/2/video.mp4";
    const card = message("8", "", { author: { id: BOT }, reference: { messageId: "3" }, components: [
      { type: 10, content: "<https://www.threads.com/@a/post/DAbc12xy>" },
      { type: 12, items: [{ media: { url: "https://cdn.discordapp.com/attachments/1/2/threads.png" }, description: "@a\n貼文" }] },
      { type: 12, items: [{ media: { url: clip + "?ex=1" } }] },
    ] });
    const found = await find(card);
    assert.equal(found.key, "discord:" + clip);
    assert.equal(found.meta.description, "@a\n貼文");
    const answer = message("6", "他在講球賽", { author: { id: BOT }, reference: { messageId: "2" }, fetchReference: async () => link });
    assert.equal((await find(answer)).key, REEL);
    assert.equal(await find(message("7", "哈囉")), null);
    assert.equal(await context.findVideoSource(link, { channelId: "elsewhere", guildId: "g1" }), null);
  });
  await it("leaves members who turned memory off alone", () =>
    stubbed(memoryPrefs, { canUseMessage: () => false }, async () => {
      assert.equal(await context.findVideoSource(message("1", REEL), { channelId: "c1", guildId: "g1" }), null);
    }));
  await it("frame times stay inside the clip", () => {
    for (const d of [0.4, 1, 9, 600]) {
      const times = context.frameTimes(d, 8);
      assert.ok(times.length >= 1 && times.length <= 8);
      assert.ok(times.every((at) => at >= 0 && at < d), `${d}: ${times}`);
    }
  });
  await it("drops invented lines over silence", () => {
    assert.equal(context.segmentsToText([
      { start: 65, text: " 你好 ", no_speech_prob: 0.1, avg_logprob: -0.2 },
      { start: 70, text: "謝謝觀看", no_speech_prob: 0.9, avg_logprob: -1 },
    ]), "[1:05] 你好");
  });
  await it("silence, no sound and a failed transcript read differently", () => {
    const block = (extra) => context.buildVideoBlock({ meta: {}, duration: 9, frames: [], ...extra });
    const all = [
      block({ hasAudio: true, transcript: "" }),
      block({ hasAudio: false, transcript: "" }),
      block({ hasAudio: true, transcript: null }),
    ];
    assert.equal(new Set(all).size, 3);
    assert.match(all[2], /沒有轉出來/);
  });

  await it("loadVideoContext: frames + speech, cached second time; honest failure", async () => {
    let transcribed = 0;
    const source = { kind: "social", key: REEL, url: REEL, certain: true };
    const run = async (command, args) => {
      fs.writeFileSync(args.at(-1), "data");
      return { ok: true, stdout: "", error: "" };
    };
    await stubbed(globalThis, {
      fetch: async () => {
        transcribed += 1;
        return Response.json({ segments: [{ start: 0, text: "哈囉" }] });
      },
    }, () => stubbed(social, {
      fetchSocialVideo: async () => ({ ok: true, file: "f", meta: { title: "標題" } }),
      probeMedia: async () => ({ duration: 9, hasVideo: true, hasAudio: true }),
      runCommand: run,
    }, async () => {
      const first = await context.loadVideoContext(source);
      assert.equal(first.images.length, 8);
      assert.match(first.block, /哈囉/);
      assert.match(first.block, /標題/);
      await context.loadVideoContext(source);
      assert.equal(transcribed, 1);
    }));
    await stubbed(social, { fetchSocialVideo: async () => ({ ok: false, reason: "unavailable" }) }, async () => {
      const failed = await context.loadVideoContext({ ...source, key: "other" });
      assert.equal(failed.images.length, 0);
      assert.match(failed.block, /沒有看到影片內容/);
      assert.equal(await context.loadVideoContext({ ...source, key: "tweet", certain: false }), null);
    });
  });

  console.log("generateAIReply");
  await it("downloads only for a question, and never past the daily quota", async () => {
    const { generateAIReply, isQuotaReply } = require("../src/ai/chain");
    let loads = 0;
    const readableGuild = {
      id: QUOTA_GUILD,
      members: { fetch: async ({ user }) => ({ id: user }), fetchMe: async () => ({ id: BOT }) },
      channels: { fetch: async id => ({
        id, guildId: QUOTA_GUILD, type: require("discord.js").ChannelType.GuildText,
        permissionsFor: () => ({ has: () => true }),
      }) },
    };
    const ask = (text, videoQuestion) => generateAIReply(message("20", text, {
      guildId: QUOTA_GUILD, guild: readableGuild,
      createdTimestamp: Date.now(),
      mentions: { users: new Map(), has: () => false },
      member: { displayName: "u" },
      reference: { messageId: "21" },
      fetchReference: async () => message("21", REEL, { guildId: QUOTA_GUILD, member: { displayName: "v" } }),
    }), text, { videoQuestion, recordMemory: false });
    const bodies = [];
    await stubbed(globalThis, {
      fetch: async (url, init) => {
        bodies.push(String(init?.body));
        return Response.json({ choices: [{ message: { content: "他在講球賽" }, finish_reason: "stop" }], usage: {} });
      },
    }, () => stubbed(context, {
      loadVideoContext: async () => {
        loads += 1;
        return { images: [{ type: "image/jpeg", name: "f.jpg", bytes: 3, dataUrl: "data:image/jpeg;base64,AAAA" }], block: "【被回覆的影片】測試標記" };
      },
    }, async () => {
      await ask("笑死", false);
      assert.equal(loads, 0);
      assert.match(await ask("他在講什麼", true), /他在講球賽/);
      assert.equal(loads, 1);
      assert.ok(bodies.some((b) => b.includes("測試標記") && b.includes("data:image/jpeg;base64,AAAA")));
      const blocked = await ask("他在講什麼", true);
      assert.equal(isQuotaReply(blocked), true);
      assert.equal(loads, 1);
    }));
  });

  console.log(`\n${passed} passed`);
  process.exit(process.exitCode || 0);
})();
