#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createApplication } from "../server/app.mjs";
import { codec, packAudio } from "../server/audio.mjs";
import { defaults, mergeSettings } from "../server/config.mjs";
import { AngerGuard } from "../server/anger-guard.mjs";

// Synthesize speech-like modulated 16 kHz mono 16-bit PCM frames (20 ms = 640 bytes each).
function synthesizeFrames(durationMs, amplitude) {
  const frames = [];
  const totalSamples = Math.round((durationMs / 1000) * 16000);
  const full = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / 16000;
    const envelope = 0.75 + 0.25 * Math.sin(2 * Math.PI * 4.5 * t);
    const wave =
      0.75 * Math.sin(2 * Math.PI * 220 * t) +
      0.2 * Math.sin(2 * Math.PI * 440 * t) +
      0.05 * Math.sin(2 * Math.PI * 880 * t);
    full.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(wave * envelope * amplitude))), i * 2);
  }
  for (let offset = 0; offset + 640 <= full.length; offset += 640) {
    frames.push(full.subarray(offset, offset + 640));
  }
  return frames;
}

function parseArgs(argv) {
  const args = { scenario: "all", json: false, ws: true };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") args.json = true;
    else if (argv[i] === "--no-ws") args.ws = false;
    else if (argv[i] === "--scenario" && argv[i + 1]) args.scenario = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log(`用法: node scripts/simulate-anger-guard.mjs [选项]

无需实体 ESP32 或付费模型 API，在本地完整模拟「家庭发火检测 + 温和语音提示」4 步闭环。

选项:
  --scenario <name>  指定场景: all | normal | shout | false_positive | anger | cooldown | disabled (默认 all)
  --no-ws            仅运行内存状态机模拟，不启动本地 WebSocket / Opus 模拟 ESP32
  --json             以 JSON 格式输出结构化结果
  -h, --help         显示帮助`);
      process.exit(0);
    }
  }
  return args;
}

async function runCoreScenarios(selected) {
  const results = [];
  const wants = (name) => selected === "all" || selected === name;

  const makeHarness = (override = {}, classifierScript = []) => {
    let clock = Date.UTC(2026, 11, 8, 12, 0, 0);
    let settings = mergeSettings(defaults, {
      angerGuard: {
        enabled: true,
        sensitivity: "medium",
        sustainMs: 3200,
        confirmCount: 2,
        confirmWindowSeconds: 45,
        cooldownSeconds: 240,
        ...override,
      },
    });
    let classifyCalls = 0;
    const triggers = [];
    const decisions = [];
    const guard = new AngerGuard({
      getSettings: () => settings,
      now: () => clock,
      random: () => 0.1,
      classify: async () => {
        const idx = classifyCalls++;
        return classifierScript[Math.min(idx, classifierScript.length - 1)] || {
          is_angry: false,
          confidence: 0.1,
          category: "calm",
          reason: "默认冷静",
        };
      },
      onTrigger: (event) => triggers.push(event),
      onDecision: (decision) => decisions.push(decision),
    });
    const feed = async (durationMs, amplitude) => {
      const frames = synthesizeFrames(durationMs, amplitude);
      let pending = null;
      for (const frame of frames) {
        clock += 20;
        const step = guard.pushFrame(frame, { voiced: amplitude > 400 });
        if (step.promise) pending = step.promise;
      }
      if (pending) await pending;
    };
    return {
      guard,
      feed,
      advanceMs: (ms) => { clock += ms; },
      setSettings: (patch) => { settings = mergeSettings(settings, patch); guard.refresh(); },
      get classifyCalls() { return classifyCalls; },
      triggers,
      decisions,
    };
  };

  if (wants("normal")) {
    const h = makeHarness({}, [{ is_angry: true, confidence: 0.99, category: "anger", reason: "不应该被调用" }]);
    await h.feed(4500, 1200); // ~0.025 RMS normal talk
    const ok = h.classifyCalls === 0 && h.triggers.length === 0;
    results.push({
      scenario: "normal",
      title: "安静与正常音量对话被本地初筛直接丢弃",
      ok,
      classifyCalls: h.classifyCalls,
      triggers: h.triggers.length,
    });
  }

  if (wants("shout")) {
    const h = makeHarness({}, [{ is_angry: true, confidence: 0.88, category: "anger", reason: "单次大声" }]);
    await h.feed(1200, 22000); // brief 1.2s shout ("吃饭啦！") -> below 3.2s sustain
    const afterBriefCalls = h.classifyCalls;
    await h.feed(3600, 22000); // single sustained loud event -> 1/2 pending confirmation
    const ok = afterBriefCalls === 0 && h.classifyCalls === 1 && h.triggers.length === 0 && h.guard.snapshot().pendingHits === 1;
    results.push({
      scenario: "shout",
      title: "单次大嗓门（喊吃饭）被初筛与二次确认防抖拦截",
      ok,
      briefCalls: afterBriefCalls,
      classifyCalls: h.classifyCalls,
      pendingHits: h.guard.snapshot().pendingHits,
      triggers: h.triggers.length,
    });
  }

  if (wants("false_positive")) {
    const h = makeHarness({}, [
      { is_angry: false, confidence: 0.85, category: "media", reason: "电视剧情吵架声" },
      { is_angry: false, confidence: 0.82, category: "laughter", reason: "家庭大笑打闹" },
      { is_angry: true, confidence: 0.9, category: "cheering", reason: "看球呐喊误报防护" },
    ]);
    await h.feed(3600, 22000);
    await h.feed(3600, 22000);
    await h.feed(3600, 22000);
    const ok = h.classifyCalls === 3 && h.triggers.length === 0 && h.decisions.every(d => d.outcome === "filtered");
    results.push({
      scenario: "false_positive",
      title: "电视吵架 / 笑声 / 看球呐喊误报被双重判定过滤",
      ok,
      classifyCalls: h.classifyCalls,
      filteredCount: h.decisions.filter(d => d.outcome === "filtered").length,
      triggers: h.triggers.length,
    });
  }

  if (wants("anger")) {
    const h = makeHarness({}, [
      { is_angry: true, confidence: 0.88, category: "anger", reason: "高声指责且语气急躁" },
      { is_angry: true, confidence: 0.93, category: "anger", reason: "持续大声争吵发火" },
    ]);
    await h.feed(3600, 22000);
    h.advanceMs(5000);
    await h.feed(3600, 23000);
    const ok = h.classifyCalls === 2 && h.triggers.length === 1 && Boolean(h.triggers[0].text);
    results.push({
      scenario: "anger",
      title: "连续发火二次确认后触发温和幽默提示",
      ok,
      classifyCalls: h.classifyCalls,
      triggers: h.triggers.length,
      reminderText: h.triggers[0]?.text || null,
    });
  }

  if (wants("cooldown")) {
    const h = makeHarness({ cooldownSeconds: 180 }, [
      { is_angry: true, confidence: 0.91, category: "anger", reason: "发火片段 1" },
      { is_angry: true, confidence: 0.92, category: "anger", reason: "发火片段 2" },
      { is_angry: true, confidence: 0.9, category: "anger", reason: "冷却后发火 1" },
      { is_angry: true, confidence: 0.94, category: "anger", reason: "冷却后发火 2" },
    ]);
    await h.feed(3600, 22000);
    h.advanceMs(3000);
    await h.feed(3600, 22000);
    // Inside 180s cooldown: should stay silent and make zero classifier calls.
    h.advanceMs(60_000);
    await h.feed(3600, 24000);
    const callsDuringCooldown = h.classifyCalls;
    const triggersDuringCooldown = h.triggers.length;
    // Advance past cooldown (180s total) -> monitoring resumes cleanly.
    h.advanceMs(125_000);
    await h.feed(3600, 22000);
    h.advanceMs(3000);
    await h.feed(3600, 22000);
    const ok =
      callsDuringCooldown === 2 &&
      triggersDuringCooldown === 1 &&
      h.triggers.length === 2 &&
      h.triggers[0].text !== h.triggers[1].text;
    results.push({
      scenario: "cooldown",
      title: "冷却期保持静默且零上游调用，冷却结束后恢复并轮换话术",
      ok,
      callsDuringCooldown,
      totalTriggers: h.triggers.length,
      promptsRotated: h.triggers.length >= 2 && h.triggers[0].text !== h.triggers[1].text,
    });
  }

  if (wants("disabled")) {
    const h = makeHarness({ enabled: false }, [
      { is_angry: true, confidence: 0.99, category: "anger", reason: "禁用时不应调用" },
    ]);
    await h.feed(4000, 18000);
    const ok = h.classifyCalls === 0 && h.triggers.length === 0;
    results.push({
      scenario: "disabled",
      title: "开关关闭时不触发任何上游调用与播报",
      ok,
      classifyCalls: h.classifyCalls,
      triggers: h.triggers.length,
    });
  }

  return results;
}

async function runMockEsp32WebSocketE2E() {
  const dir = mkdtempSync(join(tmpdir(), "douli-anger-sim-"));
  const originalFetch = globalThis.fetch;
  // Local mock TTS response (24 kHz 16-bit mono PCM ~320 ms) so no external API key is needed.
  globalThis.fetch = async (url) => {
    if (String(url).includes("/audio/speech")) {
      return new Response(Buffer.alloc(24000 * 2 * 0.32, 0x12), { status: 200 });
    }
    throw new Error(`模拟环境不应调用外部地址: ${url}`);
  };
  let app;
  let encoder;
  let ws;
  try {
    app = await createApplication({ dataDir: dir, gatewayPort: 0, adminPort: 0 });
    const s = app.store.settings();
    s.input.vad = "energy";
    s.models.tts = { baseUrl: "http://mock-tts.local/v1", apiKey: "", model: "mock-tts", voice: "gentle", pcmSampleRate: 24000, thinking: false };
    s.angerGuard.enabled = true;
    s.angerGuard.sustainMs = 2000;
    s.angerGuard.confirmCount = 2;
    s.angerGuard.cooldownSeconds = 240;
    app.store.saveSettings(s);
    app.store.db
      .prepare("INSERT INTO devices (id,name,approved,token,firmware,last_seen,metadata) VALUES (?,?,?,?,?,?,?)")
      .run("sim-esp32-01", "模拟 ESP32-S3", 1, "sim-token", "2.5.2.11", new Date().toISOString(), "{}");

    let hit = 0;
    app.gateway.angerClassifier = async () => {
      hit++;
      return { is_angry: true, confidence: 0.92, category: "anger", reason: `模拟发火片段 #${hit}`, source: "mock_dual" };
    };

    await app.device.listen({ host: "127.0.0.1", port: 0 });
    const port = app.device.server.address().port;
    const receivedJson = [];
    let receivedOpusFrames = 0;

    ws = new WebSocket(`ws://127.0.0.1:${port}/xiaozhi/v1/`, {
      headers: { "device-id": "sim-esp32-01", authorization: "Bearer sim-token" },
    });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });

    const waitFor = (predicate, timeoutMs = 6000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          ws.off("message", check);
          reject(new Error("等待模拟 ESP32 下行事件超时"));
        }, timeoutMs);
        const check = () => {
          const found = receivedJson.find(predicate);
          if (found) {
            clearTimeout(timer);
            ws.off("message", check);
            resolve(found);
          }
        };
        ws.on("message", check);
        check();
      });

    ws.on("message", (raw, binary) => {
      if (binary) receivedOpusFrames++;
      else receivedJson.push(JSON.parse(raw.toString()));
    });

    ws.send(JSON.stringify({
      type: "hello",
      version: 3,
      features: { persistent_connection: true, device_aec: true, anger_guard: true },
      audio_params: { format: "opus", channels: 1, sample_rate: 16000, frame_duration: 20 },
    }));
    await waitFor(m => m.type === "hello");
    ws.send(JSON.stringify({ type: "session", state: "standby" }));
    ws.send(JSON.stringify({ type: "listen", state: "start", mode: "ambient" }));

    encoder = codec(16000);
    const sendBurst = (durationMs, amplitude) => {
      for (const pcm of synthesizeFrames(durationMs, amplitude)) {
        const opus = Buffer.from(encoder.encode(pcm, 320));
        ws.send(packAudio(opus, 3));
      }
    };

    // Burst 1 -> pending confirmation (1/2)
    sendBurst(2400, 22000);
    await waitFor(m => m.type === "anger_guard" && m.state === "pending_confirmation");
    // Burst 2 -> confirmed trigger (2/2) -> llm + alert + tts + Opus frames!
    sendBurst(2400, 23000);
    const triggered = await waitFor(m => m.type === "anger_guard" && m.state === "triggered");
    await waitFor(m => m.type === "tts" && m.state === "stop" && !m.interrupted);

    const hasLlmCue = receivedJson.some(m => m.type === "llm" && m.emotion === "relaxed");
    const hasAlertCue = receivedJson.some(m => m.type === "alert" && m.status === "降温小提醒");
    const hasTtsStart = receivedJson.some(m => m.type === "tts" && m.state === "start");
    const hasNoChatHistory = app.store.sessions().length === 0;
    const ok = Boolean(triggered && hasLlmCue && hasAlertCue && hasTtsStart && receivedOpusFrames >= 15 && hasNoChatHistory);

    return {
      scenario: "esp32_ws_e2e",
      title: "无硬件本地模拟 ESP32（WebSocket + Opus v3 双向协议）全链路验证",
      ok,
      reminderText: triggered.text,
      hasLlmCue,
      hasAlertCue,
      hasTtsStart,
      receivedOpusFrames,
      chatSessionsCreated: app.store.sessions().length,
    };
  } finally {
    globalThis.fetch = originalFetch;
    try { ws?.close(); } catch {}
    try { encoder?.delete(); } catch {}
    try { await app?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
const results = await runCoreScenarios(args.scenario);
if (args.ws && args.scenario === "all") {
  results.push(await runMockEsp32WebSocketE2E());
}

const allOk = results.every(r => r.ok);
if (args.json) {
  console.log(JSON.stringify({ ok: allOk, results }, null, 2));
} else {
  console.log("=== 豆梨 · 家庭发火检测与温和语音提示（本地无硬件模拟）===");
  for (const r of results) {
    console.log(`${r.ok ? "✔" : "✘"} [${r.scenario}] ${r.title}`);
    if (r.reminderText) console.log(`    ↳ 提示语: ${r.reminderText}`);
    if (r.receivedOpusFrames != null) console.log(`    ↳ 模拟 ESP32 收到 Opus 播报帧: ${r.receivedOpusFrames} 帧 (未污染聊天历史: ${r.chatSessionsCreated === 0})`);
  }
  console.log(`\n总计: ${results.filter(r => r.ok).length}/${results.length} 场景通过`);
}
process.exit(allOk ? 0 : 1);
