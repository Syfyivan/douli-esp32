import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { WebSocket } from "ws";
import { createApplication } from "../server/app.mjs";
import { codec, packAudio } from "../server/audio.mjs";
import { defaults, mergeSettings, validateSettings, isQuietHours } from "../server/config.mjs";
import {
  AcousticPreScreener,
  AngerGuard,
  PromptRotator,
  classifyAngerWindow,
  parseClassifierResult,
  parseSenseVoiceOutput,
  rmsToDbfs,
} from "../server/anger-guard.mjs";

function makeFrames(durationMs, amplitude) {
  const frames = [];
  const totalSamples = Math.round((durationMs / 1000) * 16000);
  const pcm = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / 16000;
    const env = 0.7 + 0.3 * Math.sin(2 * Math.PI * 4 * t);
    pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 240 * t) * env * amplitude), i * 2);
  }
  for (let at = 0; at + 640 <= pcm.length; at += 640) {
    frames.push(pcm.subarray(at, at + 640));
  }
  return frames;
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "douli-anger-test-"));
}

function removeTempDir(dir) {
  if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe cleanup");
  rmSync(dir, { recursive: true, force: true });
}

test("1. quiet and normal-volume speech are discarded locally with zero upstream calls", async () => {
  let clock = Date.UTC(2026, 11, 8, 14, 0, 0);
  let calls = 0;
  const triggers = [];
  const settings = mergeSettings(defaults, {
    angerGuard: { enabled: true, sensitivity: "medium", sustainMs: 3200 },
  });
  const guard = new AngerGuard({
    getSettings: () => settings,
    now: () => clock,
    classify: async () => { calls++; return { is_angry: true, confidence: 0.99, category: "anger", reason: "unexpected" }; },
    onTrigger: e => triggers.push(e),
  });

  // Silence (5s) + normal conversation (6s at ~0.025 RMS, well below 0.09 threshold)
  for (const frame of [...makeFrames(5000, 0), ...makeFrames(6000, 1100)]) {
    clock += 20;
    const step = guard.pushFrame(frame, { voiced: true });
    assert.equal(step.action, "screened_out");
  }
  assert.equal(calls, 0);
  assert.equal(triggers.length, 0);
  assert.ok(rmsToDbfs(0.1) < 0 && rmsToDbfs(0) <= -100);
});

test("2. single loud shout (calling for dinner) is blocked by sustain filter and double-confirm debounce", async () => {
  let clock = Date.UTC(2026, 11, 8, 18, 0, 0);
  let calls = 0;
  const triggers = [];
  const settings = mergeSettings(defaults, {
    angerGuard: { enabled: true, sensitivity: "medium", sustainMs: 3200, confirmCount: 2, confirmWindowSeconds: 30 },
  });
  const guard = new AngerGuard({
    getSettings: () => settings,
    now: () => clock,
    classify: async () => {
      calls++;
      return { is_angry: true, confidence: 0.9, category: "anger", reason: "单次大嗓门" };
    },
    onTrigger: e => triggers.push(e),
  });

  // 1.5s shout ("吃饭啦！") -> below 3.2s sustain window -> discarded locally
  for (const frame of makeFrames(1500, 15000)) {
    clock += 20;
    guard.pushFrame(frame, { voiced: true });
  }
  // 1s silence resets the burst
  for (const frame of makeFrames(1000, 0)) {
    clock += 20;
    guard.pushFrame(frame, { voiced: false });
  }
  assert.equal(calls, 0);

  // One sustained 3.4s burst -> 1/2 pending confirmation, must NOT trigger
  let pending;
  for (const frame of makeFrames(3400, 15500)) {
    clock += 20;
    const step = guard.pushFrame(frame, { voiced: true });
    if (step.promise) pending = step.promise;
  }
  const decision = await pending;
  assert.equal(decision.outcome, "pending_confirmation");
  assert.equal(calls, 1);
  assert.equal(triggers.length, 0);
  assert.equal(guard.snapshot().pendingHits, 1);

  // After confirmWindowSeconds (30s) expires, the lone hit expires without triggering
  clock += 35_000;
  assert.equal(guard.snapshot().pendingHits, 0);
});

test("3. TV quarrels, laughter, cheering, call-outs and low-confidence results are filtered out", async () => {
  let clock = Date.UTC(2026, 11, 8, 20, 0, 0);
  const scripted = [
    { is_angry: true, confidence: 0.92, category: "media", reason: "电视剧情吵架" },
    { is_angry: false, confidence: 0.88, category: "laughter", reason: "哈哈大笑" },
    { is_angry: true, confidence: 0.95, category: "cheering", reason: "看球进球呐喊" },
    { is_angry: true, confidence: 0.9, category: "call_out", reason: "喊家人吃饭" },
    { is_angry: true, confidence: 0.55, category: "anger", reason: "置信度不足" },
    "not valid json at all",
  ];
  let idx = 0;
  const triggers = [];
  const decisions = [];
  const settings = mergeSettings(defaults, {
    angerGuard: { enabled: true, sensitivity: "medium", sustainMs: 2400, confirmCount: 2 },
  });
  const guard = new AngerGuard({
    getSettings: () => settings,
    now: () => clock,
    classify: async () => scripted[idx++],
    onTrigger: e => triggers.push(e),
    onDecision: d => decisions.push(d),
  });

  for (let i = 0; i < scripted.length; i++) {
    let pending;
    for (const frame of makeFrames(2600, 16000)) {
      clock += 20;
      const step = guard.pushFrame(frame, { voiced: true });
      if (step.promise) pending = step.promise;
    }
    const res = await pending;
    assert.equal(res.outcome, "filtered");
  }
  assert.equal(triggers.length, 0);
  assert.equal(guard.snapshot().pendingHits, 0);
  assert.equal(decisions.length, scripted.length);

  // Also check parser enforcement directly
  const forcedNonAngry = parseClassifierResult('{"is_angry":true,"confidence":0.95,"category":"media","reason":"TV"}');
  assert.equal(forcedNonAngry.is_angry, false);
});

test("4 & 5. sustained anger triggers gentle prompt, stays silent in cooldown, resumes and rotates after cooldown", async () => {
  let clock = Date.UTC(2026, 11, 8, 19, 30, 0);
  let calls = 0;
  const triggers = [];
  const settings = mergeSettings(defaults, {
    angerGuard: {
      enabled: true,
      sensitivity: "medium",
      sustainMs: 2400,
      confirmCount: 2,
      confirmWindowSeconds: 45,
      cooldownSeconds: 180,
      prompts: ["提示语一：先喝口水降降温。", "提示语二：先深呼吸三秒钟。"],
    },
  });
  const guard = new AngerGuard({
    getSettings: () => settings,
    now: () => clock,
    random: () => 0,
    classify: async () => {
      calls++;
      return { is_angry: true, confidence: 0.91, category: "anger", reason: "持续激烈争吵" };
    },
    onTrigger: e => triggers.push(e),
  });

  const runBurst = async () => {
    let pending;
    for (const frame of makeFrames(2600, 16500)) {
      clock += 20;
      const step = guard.pushFrame(frame, { voiced: true });
      if (step.promise) pending = step.promise;
    }
    return pending ? await pending : null;
  };

  assert.equal((await runBurst()).outcome, "pending_confirmation");
  clock += 4000;
  const firstTrigger = await runBurst();
  assert.equal(firstTrigger.outcome, "triggered");
  assert.equal(triggers.length, 1);
  assert.equal(calls, 2);
  assert.equal(guard.snapshot().state, "cooldown");

  // During 180s cooldown: loud bursts must stay silent and make ZERO classifier calls
  clock += 60_000;
  const duringCooldown = await runBurst();
  assert.equal(duringCooldown, null);
  assert.equal(calls, 2);
  assert.equal(triggers.length, 1);

  // After cooldown ends (180s elapsed): monitoring resumes cleanly
  clock += 125_000;
  assert.equal(guard.snapshot().state, "monitoring");
  assert.equal((await runBurst()).outcome, "pending_confirmation");
  clock += 3000;
  const secondTrigger = await runBurst();
  assert.equal(secondTrigger.outcome, "triggered");
  assert.equal(triggers.length, 2);
  assert.notEqual(triggers[0].text, triggers[1].text, "prompt rotation must avoid immediate repetition");

  // PromptRotator single-item edge case
  const rotator = new PromptRotator(() => 0);
  assert.equal(rotator.next(["唯一提示"]), "唯一提示");
});

test("6. disabled switch, quiet hours and mid-flight disable prevent all upstream calls and broadcasts", async () => {
  let clock = Date.UTC(2026, 11, 8, 12, 0, 0);
  let calls = 0;
  const triggers = [];
  let settings = mergeSettings(defaults, {
    angerGuard: { enabled: false, sustainMs: 2200, confirmCount: 1 },
  });
  const guard = new AngerGuard({
    getSettings: () => settings,
    now: () => clock,
    classify: async () => {
      calls++;
      return { is_angry: true, confidence: 0.95, category: "anger", reason: "发火" };
    },
    onTrigger: e => triggers.push(e),
  });

  // Disabled -> zero calls
  for (const frame of makeFrames(3000, 17000)) {
    clock += 20;
    assert.equal(guard.pushFrame(frame, { voiced: true }).action, "disabled");
  }
  assert.equal(calls, 0);
  assert.equal(triggers.length, 0);

  // Quiet hours (overnight wrap 23:00 - 07:00)
  const quiet = { enabled: true, start: "23:00", end: "07:00" };
  assert.equal(isQuietHours(quiet, new Date(2026, 11, 8, 23, 30)), true);
  assert.equal(isQuietHours(quiet, new Date(2026, 11, 9, 2, 15)), true);
  assert.equal(isQuietHours(quiet, new Date(2026, 11, 9, 10, 0)), false);

  settings = mergeSettings(settings, {
    angerGuard: { enabled: true, quietHours: { enabled: true, start: "00:00", end: "23:59" } },
  });
  guard.refresh();
  for (const frame of makeFrames(3000, 17000)) {
    clock += 20;
    assert.equal(guard.pushFrame(frame, { voiced: true }).action, "quiet_hours");
  }
  assert.equal(calls, 0);
  assert.equal(triggers.length, 0);

  // Mid-flight disable discards late classification result
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  settings = mergeSettings(defaults, {
    angerGuard: { enabled: true, sustainMs: 2200, confirmCount: 1, quietHours: { enabled: false, start: "23:00", end: "07:00" } },
  });
  const racingGuard = new AngerGuard({
    getSettings: () => settings,
    now: () => clock,
    classify: async () => {
      await gate;
      return { is_angry: true, confidence: 0.99, category: "anger", reason: "迟到的结果" };
    },
    onTrigger: e => triggers.push(e),
  });
  let pending;
  for (const frame of makeFrames(2400, 17000)) {
    clock += 20;
    const step = racingGuard.pushFrame(frame, { voiced: true });
    if (step.promise) pending = step.promise;
  }
  settings = mergeSettings(settings, { angerGuard: { enabled: false } });
  racingGuard.refresh();
  release();
  const late = await pending;
  assert.equal(late.outcome, "cancelled");
  assert.equal(triggers.length, 0);
});

test("pluggable classifiers support asr_llm, multimodal input_audio, and sensevoice tags", async () => {
  const screener = new AcousticPreScreener({ rmsThreshold: 0.08, sustainMs: 2000 });
  let candidate = null;
  for (const frame of makeFrames(2200, 15000)) {
    candidate = screener.push(frame, { voiced: true }) || candidate;
  }
  assert.ok(candidate?.pcm?.length > 0);
  assert.ok(candidate.avgDb < 0 && candidate.peakRms >= 0.08);

  // 1) asr_llm mode: never sends user persona
  let seenMessages = null;
  const asrLlmSettings = mergeSettings(defaults, {
    assistant: { persona: "TOP_SECRET_PERSONA" },
    models: {
      asr: { baseUrl: "http://asr.local/v1", model: "whisper" },
      daily: { baseUrl: "http://llm.local/v1", model: "chat" },
    },
    angerGuard: { enabled: true, classifier: "asr_llm" },
  });
  const res1 = await classifyAngerWindow(candidate, asrLlmSettings, null, {
    transcribe: async () => "你怎么又把东西乱扔，我都说过八百遍了！",
    complete: async (_profile, messages) => {
      seenMessages = messages;
      return '{"is_angry":true,"confidence":0.9,"category":"anger","reason":"语气激烈且包含责备"}';
    },
  });
  assert.equal(res1.is_angry, true);
  assert.equal(res1.source, "asr_llm");
  assert.ok(!JSON.stringify(seenMessages).includes("TOP_SECRET_PERSONA"));

  // 2) multimodal mode: sends wav base64 input_audio
  let seenMultimodal = null;
  const mmSettings = mergeSettings(asrLlmSettings, {
    angerGuard: { classifier: "multimodal", classifierModel: "qwen-omni" },
  });
  const res2 = await classifyAngerWindow(candidate, mmSettings, null, {
    complete: async (profile, messages) => {
      seenMultimodal = { profile, messages };
      return '{"is_angry":false,"confidence":0.84,"category":"laughter","reason":"是笑声和玩闹"}';
    },
  });
  assert.equal(res2.is_angry, false);
  assert.equal(res2.category, "laughter");
  assert.equal(seenMultimodal.profile.model, "qwen-omni");
  assert.equal(seenMultimodal.messages[1].content[1].type, "input_audio");
  assert.equal(seenMultimodal.messages[1].content[1].input_audio.format, "wav");

  // 3) sensevoice mode: filters BGM/Laughter directly and semantically verifies ANGRY
  assert.equal(parseSenseVoiceOutput("<|zh|><|NEUTRAL|><|BGM|>电视吵架台词").category, "media");
  assert.equal(parseSenseVoiceOutput("<|zh|><|HAPPY|><|Laughter|>哈哈哈笑死我了").is_angry, false);
  const svSettings = mergeSettings(asrLlmSettings, {
    angerGuard: { classifier: "sensevoice", classifierUrl: "http://127.0.0.1:50000/api/v1/asr" },
  });
  const res3 = await classifyAngerWindow(candidate, svSettings, null, {
    fetch: async () => Response.json({ result: [{ text: "<|zh|><|ANGRY|>烦死了别说了！" }] }),
    complete: async () => '{"is_angry":true,"confidence":0.89,"category":"anger","reason":"SenseVoice 愤怒且语义焦躁"}',
  });
  assert.equal(res3.is_angry, true);
  assert.equal(res3.source, "sensevoice");
});

test("settings validation, secret masking and /api/anger-guard/status work cleanly", async (t) => {
  const dir = makeTempDir();
  const app = await createApplication({ dataDir: dir, gatewayPort: 0, adminPort: 0 });
  t.after(async () => {
    await app.close();
    removeTempDir(dir);
  });

  assert.throws(() => validateSettings(mergeSettings(defaults, { angerGuard: { cooldownSeconds: 10 } })));
  assert.throws(() => validateSettings(mergeSettings(defaults, { angerGuard: { classifierUrl: "ftp://bad" } })));
  assert.throws(() => validateSettings(mergeSettings(defaults, { angerGuard: { prompts: [] } })));

  const putRes = await app.admin.inject({
    method: "PUT",
    url: "/api/settings",
    headers: { host: "127.0.0.1:8788" },
    payload: {
      angerGuard: {
        enabled: true,
        sensitivity: "high",
        classifierApiKey: "secret-classifier-token",
        cooldownSeconds: 200,
      },
    },
  });
  assert.equal(putRes.statusCode, 200);
  const body = putRes.json();
  assert.equal(body.angerGuard.enabled, true);
  assert.equal(body.angerGuard.hasClassifierApiKey, true);
  assert.equal(body.angerGuard.classifierApiKey, "");

  // Blank save preserves existing secret
  await app.admin.inject({
    method: "PUT",
    url: "/api/settings",
    headers: { host: "127.0.0.1:8788" },
    payload: { angerGuard: { cooldownSeconds: 240, classifierApiKey: "" } },
  });
  assert.equal(app.store.settings().angerGuard.classifierApiKey, "secret-classifier-token");

  const statusRes = await app.admin.inject({
    method: "GET",
    url: "/api/anger-guard/status",
    headers: { host: "127.0.0.1:8788" },
  });
  assert.equal(statusRes.statusCode, 200);
  const status = statusRes.json();
  assert.equal(status.config.enabled, true);
  assert.equal(status.config.classifierApiKey, "");
  assert.equal(status.config.hasClassifierApiKey, true);
});

test("mock ESP32 WebSocket + Opus v3 ambient guard triggers gentle TTS & screen cues without polluting chat history", async (t) => {
  const dir = makeTempDir();
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/audio/speech")) {
      return new Response(Buffer.alloc(24000 * 2 * 0.24, 0x08), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const app = await createApplication({ dataDir: dir, gatewayPort: 0, adminPort: 0 });
  const encoder = codec(16000);
  let ws;
  t.after(async () => {
    try { ws?.close(); } catch {}
    encoder.delete();
    await app.close();
    removeTempDir(dir);
  });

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
    .run("esp32-anger-e2e", "客厅豆梨", 1, "dev-secret", "2.5.2.11", new Date().toISOString(), "{}");

  let classifyCount = 0;
  app.gateway.angerClassifier = async () => {
    classifyCount++;
    return { is_angry: true, confidence: 0.93, category: "anger", reason: "持续激烈争吵", source: "mock_dual" };
  };

  await app.device.listen({ host: "127.0.0.1", port: 0 });
  const port = app.device.server.address().port;

  const jsonMessages = [];
  let opusFrames = 0;
  ws = new WebSocket(`ws://127.0.0.1:${port}/xiaozhi/v1/`, {
    headers: { "device-id": "esp32-anger-e2e", authorization: "Bearer dev-secret" },
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.on("message", (raw, binary) => {
    if (binary) opusFrames++;
    else jsonMessages.push(JSON.parse(raw.toString()));
  });

  const waitFor = (predicate, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), timeoutMs);
      const onMsg = () => {
        const hit = jsonMessages.find(predicate);
        if (hit) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(hit);
        }
      };
      ws.on("message", onMsg);
      onMsg();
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

  const sendOpusBurst = (durationMs, amplitude) => {
    for (const pcm of makeFrames(durationMs, amplitude)) {
      ws.send(packAudio(Buffer.from(encoder.encode(pcm, 320)), 3));
    }
  };

  // Normal voice first -> 0 classifier calls
  sendOpusBurst(2400, 900);
  assert.equal(classifyCount, 0);

  // Two sustained angry bursts -> pending_confirmation then triggered + TTS Opus frames
  sendOpusBurst(2200, 16000);
  await waitFor(m => m.type === "anger_guard" && m.state === "pending_confirmation");
  sendOpusBurst(2200, 16500);
  const triggered = await waitFor(m => m.type === "anger_guard" && m.state === "triggered");
  await waitFor(m => m.type === "tts" && m.state === "stop" && !m.interrupted);

  assert.equal(classifyCount, 2);
  assert.ok(triggered.text.length > 0);
  assert.ok(jsonMessages.some(m => m.type === "llm" && m.emotion === "relaxed" && m.text === triggered.text));
  assert.ok(jsonMessages.some(m => m.type === "alert" && m.status === "降温小提醒" && m.message === triggered.text));
  assert.ok(jsonMessages.some(m => m.type === "tts" && m.state === "start"));
  assert.ok(opusFrames >= 12, `ESP32 should receive full paced Opus reminder stream (got ${opusFrames})`);
  assert.equal(app.store.sessions().length, 0, "ambient guard must never pollute chat history");
  const events = app.store.db.prepare("SELECT * FROM events WHERE kind='anger_guard_triggered'").all();
  assert.equal(events.length, 1);
  assert.equal(app.gateway.devices()[0].connection.angerGuard.state, "cooldown");
});

test("mock ESP32 ambient guard stays silent when disabled and gracefully falls back to screen cues when TTS is unconfigured", async (t) => {
  const dir = makeTempDir();
  const app = await createApplication({ dataDir: dir, gatewayPort: 0, adminPort: 0 });
  const encoder = codec(16000);
  let ws;
  t.after(async () => {
    try { ws?.close(); } catch {}
    encoder.delete();
    await app.close();
    removeTempDir(dir);
  });

  const s = app.store.settings();
  s.input.vad = "energy";
  s.angerGuard.enabled = false;
  s.angerGuard.sustainMs = 2000;
  s.angerGuard.confirmCount = 1;
  app.store.saveSettings(s);

  app.store.db
    .prepare("INSERT INTO devices (id,name,approved,token,firmware,last_seen,metadata) VALUES (?,?,?,?,?,?,?)")
    .run("esp32-anger-fallback", "卧室豆梨", 1, "dev-secret-2", "2.5.2.11", new Date().toISOString(), "{}");

  let classifyCount = 0;
  app.gateway.angerClassifier = async () => {
    classifyCount++;
    return { is_angry: true, confidence: 0.9, category: "anger", reason: "测试发火", source: "mock_dual" };
  };

  await app.device.listen({ host: "127.0.0.1", port: 0 });
  const port = app.device.server.address().port;

  const jsonMessages = [];
  ws = new WebSocket(`ws://127.0.0.1:${port}/xiaozhi/v1/`, {
    headers: { "device-id": "esp32-anger-fallback", authorization: "Bearer dev-secret-2" },
  });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  ws.on("message", (raw, binary) => { if (!binary) jsonMessages.push(JSON.parse(raw.toString())); });

  const waitFor = (predicate, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.off("message", onMsg); reject(new Error("timeout")); }, timeoutMs);
      const onMsg = () => {
        const hit = jsonMessages.find(predicate);
        if (hit) { clearTimeout(timer); ws.off("message", onMsg); resolve(hit); }
      };
      ws.on("message", onMsg);
      onMsg();
    });

  ws.send(JSON.stringify({
    type: "hello", version: 3, features: { persistent_connection: true, anger_guard: true },
    audio_params: { format: "opus", channels: 1, sample_rate: 16000, frame_duration: 20 },
  }));
  await waitFor(m => m.type === "hello");
  ws.send(JSON.stringify({ type: "session", state: "standby" }));
  ws.send(JSON.stringify({ type: "listen", state: "start", mode: "ambient" }));

  const sendOpusBurst = (durationMs, amplitude) => {
    for (const pcm of makeFrames(durationMs, amplitude)) {
      ws.send(packAudio(Buffer.from(encoder.encode(pcm, 320)), 3));
    }
  };

  // Disabled -> zero classifier calls, zero triggered alerts
  sendOpusBurst(2400, 17000);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(classifyCount, 0);
  assert.ok(!jsonMessages.some(m => m.type === "anger_guard" && m.state === "triggered"));

  // Enable without TTS configured -> delivers llm + alert + anger_guard cleanly, no tts/start
  const enabled = app.store.settings();
  enabled.angerGuard.enabled = true;
  app.store.saveSettings(enabled);
  app.gateway.refreshSettings();

  sendOpusBurst(2400, 17000);
  const triggered = await waitFor(m => m.type === "anger_guard" && m.state === "triggered");
  assert.equal(classifyCount, 1);
  assert.ok(jsonMessages.some(m => m.type === "llm" && m.emotion === "relaxed" && m.text === triggered.text));
  assert.ok(jsonMessages.some(m => m.type === "alert" && m.status === "降温小提醒"));
  assert.ok(!jsonMessages.some(m => m.type === "tts" && m.state === "start"));
});

