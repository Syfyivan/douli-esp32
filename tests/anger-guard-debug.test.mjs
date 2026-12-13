import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createApplication } from "../server/app.mjs";
import { startAngerDebugServer } from "../scripts/anger-debug-server.mjs";
import {
  ANGER_DEBUG_SCENARIOS,
  inferHeuristicClassification,
  synthesizePcmFrames,
} from "../server/anger-guard-debug.mjs";
import { rms } from "../server/audio.mjs";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "douli-anger-debug-test-"));
}

function removeTempDir(dir) {
  if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe cleanup");
  rmSync(dir, { recursive: true, force: true });
}

test("standalone anger-debug server enforces 127.0.0.1 privacy boundary and serves UI + health + SSE", async (t) => {
  await assert.rejects(
    () => startAngerDebugServer({ port: 0, host: "0.0.0.0" }),
    /127\.0\.0\.1/,
  );

  const srv = await startAngerDebugServer({ port: 0, host: "127.0.0.1" });
  t.after(() => srv.close());

  const htmlRes = await fetch(srv.url);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
  assert.equal(htmlRes.headers.get("cache-control"), "no-store");
  assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
  const html = await htmlRes.text();
  assert.match(html, /情绪守护本地调试台/);
  assert.match(html, /无硬件一键场景模拟器/);

  // Cross-site origin rejection
  const blocked = await fetch(`${srv.url}api/anger-guard/debug/state`, {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(blocked.status, 403);

  // Initial state check
  const stateRes = await fetch(`${srv.url}api/anger-guard/debug/state`);
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.standalone, true);
  assert.equal(state.guard.enabled, true);
  assert.equal(state.guard.state, "monitoring");
  assert.equal(state.scenarios.length, 5);
  assert.deepEqual(
    state.scenarios.map((s) => s.id),
    ANGER_DEBUG_SCENARIOS.map((s) => s.id),
  );

  // SSE stream delivers initial state and live updates on config change
  const abort = new AbortController();
  const sseRes = await fetch(`${srv.url}api/anger-guard/debug/events`, {
    signal: abort.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const readUntil = async (predicate) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (predicate(buffer)) return buffer;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    throw new Error("SSE wait timed out");
  };

  await readUntil((text) => text.includes("event: state") && text.includes('"monitoring"'));

  // Trigger a config update and verify SSE pushes the updated sensitivity
  const putRes = await fetch(`${srv.url}api/anger-guard/debug/config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ angerGuard: { sensitivity: "high" } }),
  });
  assert.equal(putRes.status, 200);
  await readUntil((text) => text.includes('"sensitivity":"high"'));

  abort.abort();
  await reader.cancel().catch(() => {});
});

test("all 5 one-click scenarios exercise real pre-screener, dual filter, debounce, trigger and cooldown", async (t) => {
  const srv = await startAngerDebugServer({ port: 0, host: "127.0.0.1" });
  t.after(() => srv.close());

  const runScenario = async (scenario) => {
    const res = await fetch(`${srv.url}api/anger-guard/debug/simulate/scenario`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenario }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  // 1) normal soft talk -> screened out locally with 0 classify calls
  const s1 = await runScenario("normal");
  assert.equal(s1.events.length, 1);
  assert.equal(s1.events[0].outcome, "screened_out");
  assert.equal(s1.state.stats.classifyCalls, 0);
  assert.equal(s1.state.stats.triggerCount, 0);

  // 2) shout ("吃饭啦！") -> brief shout screened out + single sustained hit pending confirmation (1/2)
  const s2 = await runScenario("shout");
  assert.equal(s2.events.length, 2);
  assert.equal(s2.events[0].outcome, "screened_out");
  assert.equal(s2.events[1].outcome, "pending_confirmation");
  assert.equal(s2.state.guard.pendingHits, 1);
  assert.equal(s2.state.guard.confirmCount, 2);
  assert.equal(s2.state.stats.triggerCount, 0);

  // 3) tv_laughter -> laughter + media both filtered out
  const s3 = await runScenario("tv_laughter");
  assert.equal(s3.events.length, 2);
  assert.equal(s3.events[0].outcome, "filtered");
  assert.equal(s3.events[0].category, "laughter");
  assert.equal(s3.events[1].outcome, "filtered");
  assert.equal(s3.events[1].category, "media");
  assert.equal(s3.events[1].is_angry, false);
  assert.equal(s3.state.stats.triggerCount, 0);

  // 4) consecutive_anger -> hits confirmCount and triggers gentle prompt + enters cooldown
  const s4 = await runScenario("consecutive_anger");
  assert.equal(s4.events.length, 2);
  assert.equal(s4.events[0].outcome, "pending_confirmation");
  assert.equal(s4.events[1].outcome, "triggered");
  assert.ok(s4.events[1].reminderText && s4.events[1].reminderText.length > 0);
  assert.equal(s4.state.guard.state, "cooldown");
  assert.ok(s4.state.guard.cooldownRemainingMs > 0);
  assert.equal(s4.state.stats.triggerCount, 1);
  assert.equal(s4.state.lastReminder.text, s4.events[1].reminderText);

  // 5) cooldown_silent -> recurrence during cooldown stays silent with 0 additional classifier calls
  const callsBefore = s4.state.stats.classifyCalls;
  const s5 = await runScenario("cooldown_silent");
  const lastEvt = s5.events[s5.events.length - 1];
  assert.equal(lastEvt.outcome, "cooldown");
  assert.equal(lastEvt.classifyCalls, 0);
  assert.equal(s5.state.stats.classifyCalls, callsBefore);
  assert.equal(s5.state.stats.triggerCount, 1);
});

test("custom input simulator, overnight quiet hours, config tuning, reset and TTS preview fallback", async (t) => {
  const frames = synthesizePcmFrames(1000, 0.15);
  assert.equal(frames.length, 50);
  const measured = rms(Buffer.concat(frames));
  assert.ok(measured > 0.12 && measured < 0.18, `expected RMS ~0.15, got ${measured}`);

  assert.equal(inferHeuristicClassification("吃饭啦！快出来！").category, "call_out");
  assert.equal(inferHeuristicClassification("哈哈哈太好笑了").category, "laughter");
  assert.equal(inferHeuristicClassification("电视剧里吵架台词").category, "media");
  assert.equal(inferHeuristicClassification("烦死了说了多少遍还这样！").is_angry, true);

  const srv = await startAngerDebugServer({ port: 0, host: "127.0.0.1" });
  t.after(() => srv.close());

  // Custom low-volume -> local screen out
  const lowRes = await fetch(`${srv.url}api/anger-guard/debug/simulate/custom`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: "烦死了别说了！",
      rms: 0.02,
      durationMs: 4000,
      confidence: 0.95,
      voiced: true,
    }),
  });
  assert.equal(lowRes.status, 200);
  const lowBody = await lowRes.json();
  assert.equal(lowBody.events[0].outcome, "screened_out");

  // Custom high-volume repeat=2 -> triggers gentle reminder
  const angryRes = await fetch(`${srv.url}api/anger-guard/debug/simulate/custom`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: "你怎么又乱扔东西，烦死了！",
      rms: 0.2,
      durationMs: 3800,
      confidence: 0.91,
      mode: "multimodal",
      repeat: 2,
    }),
  });
  assert.equal(angryRes.status, 200);
  const angryBody = await angryRes.json();
  assert.equal(angryBody.events[0].outcome, "pending_confirmation");
  assert.equal(angryBody.events[1].outcome, "triggered");
  assert.equal(angryBody.events[1].mode, "multimodal");

  // Clear cooldown action restores monitoring
  const clearRes = await fetch(`${srv.url}api/anger-guard/debug/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "clear_cooldown" }),
  });
  assert.equal(clearRes.status, 200);
  const cleared = await clearRes.json();
  assert.equal(cleared.guard.state, "monitoring");
  assert.equal(cleared.guard.cooldownRemainingMs, 0);

  // Overnight quiet hours (23:00–07:00) verified with simulatedTime
  const quietPut = await fetch(`${srv.url}api/anger-guard/debug/config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      simulatedTime: "02:15",
      angerGuard: {
        quietHours: { enabled: true, start: "23:00", end: "07:00" },
        prompts: ["自定义温柔提示一：先喝口温水。"],
      },
    }),
  });
  assert.equal(quietPut.status, 200);
  const quietState = await quietPut.json();
  assert.equal(quietState.quiet.isOvernight, true);
  assert.equal(quietState.quiet.active, true);
  assert.equal(quietState.guard.state, "quiet_hours");
  assert.deepEqual(quietState.resolved.prompts, ["自定义温柔提示一：先喝口温水。"]);

  const quietSim = await fetch(`${srv.url}api/anger-guard/debug/simulate/custom`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "烦死了！", rms: 0.25, durationMs: 4000, confidence: 0.95 }),
  });
  assert.equal((await quietSim.json()).events[0].outcome, "quiet_hours");

  // Invalid config rejected with 400
  const badCfg = await fetch(`${srv.url}api/anger-guard/debug/config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ angerGuard: { prompts: [] } }),
  });
  assert.equal(badCfg.status, 400);

  // TTS preview falls back cleanly to web_speech when standalone
  const ttsRes = await fetch(`${srv.url}api/anger-guard/debug/tts-preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "先喝口水降降温吧。" }),
  });
  assert.equal(ttsRes.status, 200);
  const ttsBody = await ttsRes.json();
  assert.equal(ttsBody.mode, "web_speech");
  assert.equal(ttsBody.text, "先喝口水降降温吧。");
});

test("debug UI mounted on main Douli admin app persists settings, masks secrets, and previews configured TTS", async (t) => {
  const dir = makeTempDir();
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/audio/speech")) {
      return new Response(Buffer.alloc(24000 * 2 * 0.1, 0x05), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const app = await createApplication({ dataDir: dir, gatewayPort: 0, adminPort: 0 });
  t.after(async () => {
    await app.close();
    removeTempDir(dir);
  });

  // Seed secret + mock TTS
  const s = app.store.settings();
  s.angerGuard.classifierApiKey = "top-secret-key";
  s.models.tts = { baseUrl: "http://mock-tts.local/v1", apiKey: "", model: "mock-tts", voice: "gentle", pcmSampleRate: 24000, thinking: false };
  app.store.saveSettings(s);

  const pageRes = await app.admin.inject({
    method: "GET",
    url: "/anger-debug",
    headers: { host: "127.0.0.1:8788" },
  });
  assert.equal(pageRes.statusCode, 200);
  assert.match(pageRes.headers["content-type"] || "", /text\/html/);

  const stateRes = await app.admin.inject({
    method: "GET",
    url: "/api/anger-guard/debug/state",
    headers: { host: "127.0.0.1:8788" },
  });
  assert.equal(stateRes.statusCode, 200);
  const state = stateRes.json();
  assert.equal(state.standalone, false);
  assert.equal(state.config.enabled, false);
  assert.equal(state.config.hasClassifierApiKey, true);
  assert.equal(state.config.classifierApiKey, "");

  // Update via debug API persists to store while keeping existing secret
  const cfgRes = await app.admin.inject({
    method: "PUT",
    url: "/api/anger-guard/debug/config",
    headers: { host: "127.0.0.1:8788" },
    payload: {
      angerGuard: {
        enabled: true,
        cooldownSeconds: 180,
      },
    },
  });
  assert.equal(cfgRes.statusCode, 200);
  assert.equal(app.store.settings().angerGuard.enabled, true);
  assert.equal(app.store.settings().angerGuard.cooldownSeconds, 180);
  assert.equal(app.store.settings().angerGuard.classifierApiKey, "top-secret-key");

  // Configured TTS returns real WAV audio
  const previewRes = await app.admin.inject({
    method: "POST",
    url: "/api/anger-guard/debug/tts-preview",
    headers: { host: "127.0.0.1:8788" },
    payload: { text: "豆梨来送一阵凉风啦。" },
  });
  assert.equal(previewRes.statusCode, 200);
  assert.match(previewRes.headers["content-type"] || "", /audio\/wav/);
  assert.equal(previewRes.rawPayload.subarray(0, 4).toString("ascii"), "RIFF");
});
