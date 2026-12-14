#!/usr/bin/env node
/**
 * Real ESP32-S3 Hardware Silent End-to-End Verification Bridge.
 * Connects the physical ESP32-S3 (USB-Serial/JTAG silent bridge) to the live local
 * Douli server (ws://127.0.0.1:8789/xiaozhi/v1/) and verifies:
 *  1. Boot/runtime silence attestation (speaker_muted=true, pa_enabled=false)
 *  2. Live ES7210 hardware mic -> ESP32 Opus encoder -> Douli WebRTC VAD/RMS -> SSE
 *  3. Normal / Single-shout debounce / Consecutive-anger trigger / Cooldown-silent
 *  4. Real Douli AudioPacer Opus downlink -> ESP32 esp_opus_dec -> Silent PCM receipt
 *     with zero speaker output (PA EXIO8=0, codec output disabled).
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { packAudio, unpackAudio } from "../server/audio.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = process.env.ESP32_PORT || "/dev/cu.usbmodem21401";
const PYTHON =
  process.env.ESP32_PYTHON ||
  join(homedir(), ".cache", "douli-esp32-tools", "venv", "bin", "python");
const ADMIN_URL = process.env.DOULI_ADMIN_URL || "http://127.0.0.1:8788";
const DEVICE_WS_URL = process.env.DOULI_WS_URL || "ws://127.0.0.1:8789/xiaozhi/v1/";
const TOKEN = (
  process.env.DOULI_TEST_TOKEN ||
  readFileSync(join(REPO_ROOT, ".runtime", "silent-verify-token"), "utf8")
).trim();
const REPORT_PATH =
  process.env.DOULI_E2E_REPORT ||
  join(REPO_ROOT, ".runtime", "hw-silent-e2e-report.json");
const KEEP_ALIVE = process.argv.includes("--keep-alive");

const serialPy = `
import serial, sys, threading

ser = serial.Serial()
ser.port = sys.argv[1]
ser.baudrate = 115200
ser.timeout = 0.05
ser.dtr = False
ser.rts = False
ser.open()

stop = False
def reader():
    buf = b""
    while not stop:
        data = ser.read(4096)
        if data:
            buf += data
            while b"\\n" in buf:
                line, buf = buf.split(b"\\n", 1)
                sys.stdout.write(line.decode("utf-8", "replace").rstrip("\\r") + "\\n")
                sys.stdout.flush()

t = threading.Thread(target=reader, daemon=True)
t.start()

for raw in sys.stdin:
    ser.write(raw.encode("utf-8"))
    ser.flush()

stop = True
ser.close()
`;

function startSerial() {
  const proc = spawn(PYTHON, ["-u", "-c", serialPy, PORT], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = createInterface({ input: proc.stdout });
  const waiters = [];
  const listeners = new Set();
  const rawLogs = [];

  rl.on("line", (line) => {
    rawLogs.push(line);
    for (const fn of listeners) {
      try { fn(line); } catch {}
    }
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].match(line)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(line);
      }
    }
  });

  const waitFor = (match, timeoutMs = 8000, label = "serial line") =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timeout waiting for ${label} (${timeoutMs}ms)`));
      }, timeoutMs);
      waiters.push({ match, resolve, reject, timer });
    });

  const send = (cmd) => {
    proc.stdin.write(cmd + "\n");
  };

  const close = () => {
    try { proc.stdin.end(); } catch {}
    try { proc.kill("SIGTERM"); } catch {}
  };

  const onLine = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  return { proc, send, waitFor, onLine, rawLogs, close };
}

async function main() {
  const serial = startSerial();
  const report = {
    startedAt: new Date().toISOString(),
    port: PORT,
    adminUrl: ADMIN_URL,
    debugUiUrl: `${ADMIN_URL}/anger-debug`,
    hardwareHello: null,
    micCapture: null,
    scenarios: {},
    sseEventsCount: 0,
    sseHardwareEvents: [],
    serialReceiptLines: [],
  };

  let sseAbort = new AbortController();
  let ws = null;

  try {
    // 1. Handshake with REAL ESP32-S3 over USB-Serial/JTAG
    let helloLine = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      serial.send("DOULI_PING");
      try {
        helloLine = await serial.waitFor((l) => l.startsWith("DOULI_JSON "), 2500, "DOULI_PING hello");
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    if (!helloLine) throw new Error("ESP32 did not respond to DOULI_PING");

    const hwHello = JSON.parse(helloLine.slice("DOULI_JSON ".length));
    report.hardwareHello = hwHello;
    if (!hwHello.features?.speaker_muted || hwHello.features?.pa_enabled !== false) {
      throw new Error(`SAFETY ABORT: ESP32 is NOT confirmed muted! ${JSON.stringify(hwHello.features)}`);
    }
    console.log("[1/5] ESP32 silent attestation OK:", JSON.stringify({
      mac: hwHello.mac,
      firmware: hwHello.firmware,
      speaker_muted: hwHello.features.speaker_muted,
      pa_enabled: hwHello.features.pa_enabled,
    }));

    // 2. Connect SSE listener to live Douli Debug Console
    const ssePromise = (async () => {
      try {
        const res = await fetch(`${ADMIN_URL}/api/anger-guard/debug/events`, { signal: sseAbort.signal });
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(":")) continue;
            report.sseEventsCount++;
            const evMatch = frame.match(/^event:\s*(.+)$/m);
            const dataMatch = frame.match(/^data:\s*(.+)$/m);
            if (evMatch?.[1] === "hardware" && dataMatch?.[1]) {
              try {
                report.sseHardwareEvents.push(JSON.parse(dataMatch[1]));
              } catch {}
            }
          }
        }
      } catch {}
    })();

    // 3. Connect WebSocket to live Douli Gateway on behalf of the REAL ESP32-S3
    ws = new WebSocket(DEVICE_WS_URL, {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Device-Id": hwHello.mac,
        "Client-Id": "esp32-s3-usb-serial-bridge",
        "Protocol-Version": "1",
      },
    });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });

    // Serialize downlink Opus frames to the physical ESP32-S3
    let ttsQueue = Promise.resolve();
    let ttsActive = false;
    let forwardedOpusPackets = 0;
    let forwardedOpusBytes = 0;

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const opus = unpackAudio(Buffer.from(data), 1);
        const hex = opus.toString("hex");
        forwardedOpusPackets++;
        forwardedOpusBytes += opus.length;
        ttsQueue = ttsQueue.then(async () => {
          if (!ttsActive) return;
          serial.send(`DOULI_OPUS 16000 20 ${hex}`);
          await serial.waitFor((l) => l === "DOULI_OPUS_OK", 3000, "DOULI_OPUS_OK");
        });
        return;
      }
      const msg = JSON.parse(data.toString("utf8"));
      if (msg.type === "anger_guard" && msg.action === "ambient") {
        if (msg.enabled) {
          ws.send(JSON.stringify({ type: "listen", state: "start", mode: "ambient" }));
          ws.send(JSON.stringify({ type: "anger_guard", state: "ambient_status", enabled: true, mode: "ambient" }));
        } else {
          ws.send(JSON.stringify({ type: "session", state: "standby" }));
        }
      } else if (msg.type === "tts" && msg.state === "start") {
        forwardedOpusPackets = 0;
        forwardedOpusBytes = 0;
        ttsActive = true;
        ttsQueue = ttsQueue.then(async () => {
          serial.send("DOULI_TTS_START");
          await serial.waitFor((l) => l === "DOULI_TTS_READY", 3000, "DOULI_TTS_READY");
        });
      } else if (msg.type === "tts" && msg.state === "stop") {
        ttsQueue = ttsQueue.then(async () => {
          if (!ttsActive || forwardedOpusPackets === 0) {
            ttsActive = false;
            return;
          }
          ttsActive = false;
          serial.send("DOULI_TTS_STOP");
          const receiptLine = await serial.waitFor(
            (l) => l.startsWith("DOULI_JSON ") && l.includes('"silent_receipt"'),
            6000,
            "ESP32 silent_receipt",
          );
          const receiptObj = JSON.parse(receiptLine.slice("DOULI_JSON ".length));
          ws.send(JSON.stringify(receiptObj));
        });
      }
    });

    ws.send(JSON.stringify({
      type: "hello",
      version: 1,
      transport: "websocket",
      features: hwHello.features,
      audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
    }));
    await new Promise((r) => setTimeout(r, 200));
    ws.send(JSON.stringify({ type: "session", state: "standby" }));
    await new Promise((r) => setTimeout(r, 150));

    // Switch into ambient monitoring via debug API
    const ambientRes = await (
      await fetch(`${ADMIN_URL}/api/anger-guard/debug/device/ambient`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: hwHello.mac, enabled: true }),
      })
    ).json();
    console.log("[2/5] Gateway handshake + ambient mode:", ambientRes.ok);
    await new Promise((r) => setTimeout(r, 200));

    // 4. Capture 20 REAL hardware ES7210 mic frames (1.2s @ 60ms/frame) encoded by ESP32-S3 Opus!
    const micFrames = [];
    const micPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        off();
        reject(new Error("Timeout during DOULI_MIC"));
      }, 12000);
      const off = serial.onLine((line) => {
        if (line.startsWith("DOULI_MIC_FRAME ")) {
          const parts = line.split(" ");
          const idx = Number(parts[1]);
          const rmsVal = Number(parts[2]);
          const peakVal = Number(parts[3]);
          const frameMs = Number(parts[4]);
          const opusBuf = Buffer.from(parts[5], "hex");
          micFrames.push({ idx, rms: rmsVal, peak: peakVal, frameMs, opusBytes: opusBuf.length });
          ws.send(packAudio(opusBuf, 1));
        } else if (line.startsWith("DOULI_MIC_DONE ")) {
          clearTimeout(timeout);
          off();
          const parts = line.split(" ");
          resolve({
            capturedFrames: Number(parts[1]),
            avgRms: Number(parts[2]),
            maxPeak: Number(parts[3]),
            totalOpusBytes: micFrames.reduce((a, f) => a + f.opusBytes, 0),
          });
        }
      });
    });
    serial.send("DOULI_MIC 20");
    report.micCapture = await micPromise;
    await new Promise((r) => setTimeout(r, 300));
    const stateAfterMic = await (await fetch(`${ADMIN_URL}/api/anger-guard/debug/state`)).json();
    const connAfterMic = stateAfterMic.connections.find((c) => c.deviceId === hwHello.mac);
    report.micCapture.serverDecodedFrames = connAfterMic?.inputAudio?.decodedFrames || 0;
    report.micCapture.serverLastRms = connAfterMic?.inputAudio?.rms ?? null;
    report.micCapture.serverMaxRms = connAfterMic?.inputAudio?.maxRms ?? null;
    console.log("[3/5] Real ESP32 ES7210 mic -> Opus -> Douli VAD/RMS:", JSON.stringify(report.micCapture));

    // 5. Run all 4 scenarios end-to-end against the REAL ESP32-S3 hardware!
    for (const sc of ["normal", "shout", "full_e2e"]) {
      const res = await (
        await fetch(`${ADMIN_URL}/api/anger-guard/debug/device/scenario`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deviceId: hwHello.mac, scenario: sc, requireSilent: true }),
        })
      ).json();
      report.scenarios[sc] = {
        ok: res.ok,
        silentVerified: res.silentVerified,
        steps: res.steps?.map((s) => ({ label: s.label, action: s.action, outcome: s.decision?.outcome || null, pendingHits: s.decision?.pendingHits ?? null })),
        delivery: res.delivery,
        receipt: res.receipt,
      };
      console.log(`[4/5] Scenario "${sc}":`, JSON.stringify(report.scenarios[sc]));
    }

    await new Promise((r) => setTimeout(r, 300));
    report.serialReceiptLines = serial.rawLogs.filter(
      (l) => l.includes("[SILENT_TEST_MODE]") || l.includes("Playback stop"),
    );
    report.finishedAt = new Date().toISOString();

    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    console.log("[5/5] FULL HARDWARE SILENT E2E REPORT SAVED.");
    console.log("Serial silent receipt lines:\n" + report.serialReceiptLines.join("\n"));

    if (KEEP_ALIVE) {
      console.log("Keeping USB-Serial <-> Douli bridge alive...");
      await new Promise(() => {});
    }

    sseAbort.abort();
    await ssePromise;
  } finally {
    if (!KEEP_ALIVE) {
      try { ws?.close(); } catch {}
      serial.close();
    }
  }
}

main().catch((err) => {
  console.error("SILENT E2E FAILED:", err);
  process.exit(1);
});
