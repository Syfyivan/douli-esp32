import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { createApplication } from "../server/app.mjs";
import { codec, packAudio, unpackAudio } from "../server/audio.mjs";
import { synthesizeDryRunReminderPcm } from "../server/anger-guard.mjs";

function makeLoudPcmFrame(amplitude = 10000) {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) {
    buf.writeInt16LE(Math.round(Math.sin((i / 320) * Math.PI * 12) * amplitude), i * 2);
  }
  return buf;
}

test("silent test mode runs full ESP32 ambient mic -> anger guard -> dry-run Opus -> silent receipt loop with zero speaker output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "douli-silent-hw-"));
  const app = await createApplication({ dataDir: dir, gatewayPort: 0, adminPort: 0 });
  const deviceUrl = await app.device.listen({ port: 0, host: "127.0.0.1" });
  const adminUrl = await app.admin.listen({ port: 0, host: "127.0.0.1" });

  try {
    // Enable Anger Guard + Silent Test Mode (no external TTS/ASR keys configured)
    const putRes = await fetch(`${adminUrl}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        angerGuard: {
          enabled: true,
          silentTest: true,
          sustainMs: 2000,
          rmsThreshold: 0.08,
          confirmCount: 2,
          confirmWindowSeconds: 45,
          cooldownSeconds: 240,
        },
      }),
    });
    assert.equal(putRes.status, 200);

    // Register an approved ESP32 device in the test store
    const deviceId = "90:70:69:eb:1b:f8";
    const token = "silent-verify-test-token-0123456789abcdef";
    app.store.db
      .prepare("INSERT INTO devices (id,name,approved,token,firmware,last_seen,metadata) VALUES (?,?,?,?,?,?,?)")
      .run(deviceId, "ESP32 静音测试板", 1, token, "2.5.2.12", new Date().toISOString(), "{}");

    // Preview TTS must stay in silent dry-run mode (never return playable audio/web_speech)
    const previewRes = await (
      await fetch(`${adminUrl}/api/anger-guard/debug/tts-preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "先喝口水降降温" }),
      })
    ).json();
    assert.equal(previewRes.ok, true);
    assert.equal(previewRes.mode, "silent_dry_run");
    assert.equal(previewRes.muted, true);
    assert.ok(previewRes.pcmBytes > 0);
    assert.ok(previewRes.durationMs >= 1200);

    // Connect mock ESP32 firmware with silent_test_mode + speaker_muted + pa_enabled=false
    const ws = new WebSocket(`${deviceUrl.replace(/^http/, "ws")}/xiaozhi/v1/`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Device-Id": deviceId,
        "Client-Id": "test-client",
        "Protocol-Version": "1",
      },
    });
    const encoder = codec(16000);
    const decoder = codec(16000);
    const incomingJson = [];
    let rxPackets = 0;
    let rxOpusBytes = 0;
    let rxPcmBytes = 0;
    let rxPcmFrames = 0;
    let rxStartedAt = 0;

    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const opus = unpackAudio(Buffer.from(data), 1);
        if (rxPackets === 0) rxStartedAt = Date.now();
        rxPackets++;
        rxOpusBytes += opus.length;
        const pcm = decoder.decode(opus);
        rxPcmFrames++;
        rxPcmBytes += pcm.length;
        return;
      }
      const msg = JSON.parse(data.toString("utf8"));
      incomingJson.push(msg);
      if (msg.type === "anger_guard" && msg.action === "ambient" && msg.enabled) {
        ws.send(JSON.stringify({ type: "listen", state: "start", mode: "ambient" }));
        ws.send(JSON.stringify({ type: "anger_guard", state: "ambient_status", enabled: true, mode: "ambient" }));
      } else if (msg.type === "tts" && msg.state === "start") {
        rxPackets = 0;
        rxOpusBytes = 0;
        rxPcmBytes = 0;
        rxPcmFrames = 0;
        rxStartedAt = Date.now();
      } else if (msg.type === "tts" && msg.state === "stop" && rxPackets > 0) {
        ws.send(JSON.stringify({
          type: "anger_guard",
          state: "silent_receipt",
          phase: "stop",
          speaker_muted: true,
          pa_enabled: false,
          rx_packets: rxPackets,
          opus_bytes: rxOpusBytes,
          decoded: rxPcmFrames,
          decode_errors: 0,
          pcm_frames: rxPcmFrames,
          pcm_bytes: rxPcmBytes,
          pcm_ms: rxPcmFrames * 20,
          elapsed_ms: Date.now() - rxStartedAt,
        }));
      }
    });

    // Send hello with silent hardware attestation
    ws.send(JSON.stringify({
      type: "hello",
      version: 1,
      transport: "websocket",
      features: {
        persistent_connection: true,
        anger_guard: true,
        silent_test_mode: true,
        speaker_muted: true,
        pa_enabled: false,
      },
      audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 20 },
    }));
    await new Promise((r) => setTimeout(r, 120));
    ws.send(JSON.stringify({ type: "session", state: "standby" }));
    await new Promise((r) => setTimeout(r, 80));

    // Switch ESP32 into ambient mic monitoring via debug API
    const ambientRes = await (
      await fetch(`${adminUrl}/api/anger-guard/debug/device/ambient`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId, enabled: true }),
      })
    ).json();
    assert.equal(ambientRes.ok, true);
    await new Promise((r) => setTimeout(r, 120));

    // Stream 15 live Opus mic frames from ESP32 to server and verify VAD/RMS ingestion
    const frame = makeLoudPcmFrame(900);
    for (let i = 0; i < 15; i++) {
      ws.send(packAudio(encoder.encode(frame, 320), 1));
    }
    await new Promise((r) => setTimeout(r, 150));

    const stateBefore = await (await fetch(`${adminUrl}/api/anger-guard/debug/state`)).json();
    const connSnap = stateBefore.connections.find((c) => c.deviceId === deviceId);
    assert.ok(connSnap);
    assert.equal(connSnap.mode, "ambient");
    assert.equal(connSnap.silentTest.speakerMuted, true);
    assert.equal(connSnap.silentTest.paEnabled, false);
    assert.ok(connSnap.inputAudio.decodedFrames >= 15);

    // Run full hardware silent E2E scenario (consecutive anger -> dry-run Opus -> ESP32 silent receipt -> cooldown silent)
    const e2eRes = await (
      await fetch(`${adminUrl}/api/anger-guard/debug/device/scenario`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId, scenario: "full_e2e", requireSilent: true }),
      })
    ).json();

    assert.equal(e2eRes.ok, true);
    assert.equal(e2eRes.silentVerified, true);
    assert.ok(e2eRes.delivery);
    assert.equal(e2eRes.delivery.silentTest, true);
    assert.equal(e2eRes.delivery.source, "dry_run_pcm");
    assert.ok(e2eRes.delivery.txPackets >= 60);
    assert.ok(e2eRes.receipt);
    assert.equal(e2eRes.receipt.speakerMuted, true);
    assert.equal(e2eRes.receipt.paEnabled, false);
    assert.equal(e2eRes.receipt.rxPackets, e2eRes.delivery.txPackets);
    assert.equal(e2eRes.receipt.opusBytes, e2eRes.delivery.txOpusBytes);
    assert.equal(e2eRes.receipt.decodeErrors, 0);
    assert.ok(e2eRes.receipt.pcmBytes > 0);
    assert.equal(e2eRes.steps[e2eRes.steps.length - 1].action, "cooldown");

    const ttsStart = incomingJson.find((m) => m.type === "tts" && m.state === "start");
    assert.equal(ttsStart?.silent_test, true);

    ws.close();
    encoder.delete();
    decoder.delete();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("synthesizeDryRunReminderPcm produces bounded non-empty 16-bit PCM", () => {
  const out = synthesizeDryRunReminderPcm("警报警报，屋里温度有点高啦", 24000);
  assert.equal(out.sampleRate, 24000);
  assert.ok(out.durationMs >= 1200 && out.durationMs <= 3200);
  assert.equal(out.pcm.length, (out.durationMs / 1000) * 24000 * 2);
});
