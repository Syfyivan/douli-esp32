import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import {
  codec,
  packAudio,
  unpackAudio,
  resample,
  PcmResampler,
  rms,
  BargeInBuffer,
  UtteranceBuffer,
  wav,
} from "./audio.mjs";
import { LiveTranscriber, streamSpeech, speechProfile } from "./providers.mjs";
import { VolcengineTts } from "./volcengine-tts.mjs";
import { bufferSpeech } from "./buffered-speech.mjs";
import { correctAssistantAddress } from "./input.mjs";
import { VoiceState } from "./voice-state.mjs";
import { SpeechDetector } from "./speech-detector.mjs";
import { SpeechSegments } from "./voice-segments.mjs";
import { TurnDetector, isBackchannel, isExplicitInterruption, isPlaybackEcho } from "./turn-detector.mjs";
import { validateFrame } from "./vision.mjs";
import { isNight, deviceConfig } from "./config.mjs";
import { isFarewell, isWakeGreeting } from "./voice-commands.mjs";
import { conversationEndIntent } from "./conversation-intent.mjs";
import { controlSpeaker } from "./speaker-control.mjs";
import { isLocalOrigin } from "./local-origin.mjs";
import { RealtimeVoice } from "./realtime-voice.mjs";
import { StreamingPlayback } from "./streaming-playback.mjs";
import { GreetingAudio } from "./greeting-audio.mjs";
import { guestReply } from "./guest-chat.mjs";
import { Mediation, requestsMediation } from "./mediation.mjs";
import { AudioPacer } from "./audio-pacer.mjs";
import { audibleContext } from "./voice-state.mjs";
import { VoiceSample } from "./voice-sample.mjs";
import { AngerGuard, resolveAngerGuardConfig, rmsToDbfs, synthesizeDryRunReminderPcm } from "./anger-guard.mjs";

const DEVICE_STANDBY_MS = 30 * 60 * 1000;

function equalSecret(a, b) {
  const x = Buffer.from(a || ""),
    y = Buffer.from(b || "");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
export class Gateway {
  constructor(store, engine, { adminPort = 8788 } = {}) {
    this.store = store;
    this.engine = engine;
    this.connections = new Map();
    this.activeConnections = new Set();
    this.pairingUntil = 0;
    this.wsServers = [];
    this.activations = new Map();
    this.adminPort = adminPort;
    this.greetingAudio = new GreetingAudio();
  }
  warmGreeting() {
    if (this.connections.size) return this.greetingAudio.warm(this.store.settings());
    return Promise.resolve();
  }
  refreshSettings(deviceId, config) {
    if (deviceId) {
      this.connections.get(deviceId)?.refreshSettings(config);
      return;
    }
    for (const connection of this.activeConnections) connection.refreshSettings();
  }
  pair() {
    this.pairingUntil = Date.now() + 5 * 60 * 1000;
    return this.pairingUntil;
  }
  authorized(request) {
    const id = String(request.headers["device-id"] || "");
    const device = this.store.db
      .prepare("SELECT * FROM devices WHERE id=?")
      .get(id);
    return device?.approved &&
      equalSecret(
        String(request.headers.authorization || "").replace(/^Bearer /, ""),
        device.token,
      )
      ? device
      : null;
  }
  ota(request, gatewayPort, remoteOrigin = null) {
    const id = String(request.headers["device-id"] || "");
    if (!/^[A-Za-z0-9:_-]{5,100}$/.test(id))
      throw new Error("缺少有效 Device-Id");
    let device = this.store.db
      .prepare("SELECT * FROM devices WHERE id=?")
      .get(id);
    if (!device) {
      if (Date.now() > this.pairingUntil)
        return {
          activation: {
            code: "000000",
            message: "请先在豆梨的设备页面开启配对",
            challenge: "pairing-required",
            timeout_ms: 30000,
          },
        };
      if (this.store.db.prepare("SELECT count(*) AS n FROM devices WHERE approved=0").get().n >= 32)
        throw new Error("待确认设备过多，请先在设备页清理");
      this.store.db
        .prepare("INSERT INTO devices VALUES (?,?,0,?,?,?,?)")
        .run(
          id,
          `ESP32 ${id.slice(-5)}`,
          randomBytes(32).toString("hex"),
          String(request.body?.application?.version || "").slice(0, 80),
          new Date().toISOString(),
          "{}",
        );
      device = this.store.db
        .prepare("SELECT * FROM devices WHERE id=?")
        .get(id);
    }
    if (!device.approved) {
      for (const [key, value] of this.activations)
        if (value.expires < Date.now()) this.activations.delete(key);
      let pending = this.activations.get(id);
      if (!pending) {
        pending = {
          code: String(randomInt(100000, 1000000)),
          challenge: randomBytes(24).toString("hex"),
          clientId: String(request.headers["client-id"] || ""),
          expires: Date.now() + 5 * 60000,
        };
        this.activations.set(id, pending);
      }
      return {
        activation: {
          code: pending.code,
          challenge: pending.challenge,
          timeout_ms: 30000,
          message: "请在豆梨的设备页确认这块 ESP32",
        },
      };
    }
    const firmware = String(
      request.body?.application?.version || device.firmware || "",
    ).slice(0, 80);
    this.store.db
      .prepare("UPDATE devices SET firmware=?,last_seen=? WHERE id=?")
      .run(firmware, new Date().toISOString(), device.id);
    const host = this.serviceHostname?.() || String(request.headers.host || "").replace(/:\d+$/, "");
    if (!remoteOrigin && !/^[A-Za-z0-9.\-]+$/.test(host)) throw new Error("无效的设备服务地址");
    const websocketUrl = remoteOrigin
      ? `${remoteOrigin.replace(/^https:/, "wss:")}/xiaozhi/v1/`
      : `ws://${host}:${gatewayPort}/xiaozhi/v1/`;
    return {
      server_time: {
        timestamp: Date.now(),
        timezone_offset: -new Date().getTimezoneOffset(),
      },
      websocket: {
        url: websocketUrl,
        token: device.token,
        version: 1,
      },
      firmware: {
        version: String(
          request.body?.application?.version || device.firmware || "0.0.0",
        ),
        url: "",
      },
    };
  }
  activationStatus(request) {
    const id = String(request.headers["device-id"] || "");
    const device = this.store.db
      .prepare("SELECT approved FROM devices WHERE id=?")
      .get(id);
    const pending = this.activations.get(id);
    if (!device?.approved || !pending || pending.expires < Date.now())
      return false;
    if (pending.clientId && request.headers["client-id"] !== pending.clientId)
      return false;
    if (request.body?.challenge && request.body.challenge !== pending.challenge)
      return false;
    // Activation v1 sends {}, v2 includes a challenge/HMAC. Local approval is
    // our trust boundary; we do not claim to verify the manufacturer's eFuse key.
    return true;
  }
  attach(server, browser = false, { remote = false } = {}) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: (browser ? 768 : 128) * 1024 });
    this.wsServers.push(wss);
    server.on("upgrade", (request, socket, head) => {
      socket.on("error", () => socket.destroy());
      let url;
      try {
        url = new URL(request.url, "http://localhost");
      } catch {
        socket.destroy();
        return;
      }
      const allowedPath = browser ? "/api/voice" : "/xiaozhi/v1/";
      if (url.pathname !== allowedPath) {
        socket.destroy();
        return;
      }
      let device;
      if (browser) {
        if (!isLocalOrigin(request.headers.origin, this.adminPort)) {
          socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
          return;
        }
      } else {
        device = this.authorized(request);
        if (!device) {
          socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
          return;
        }
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        try {
          const previous = device && this.connections.get(device.id);
          previous?.saveConversation();
          const connection = new VoiceConnection(this, ws, {
            browser,
            remote,
            device,
            sessionId: browser ? url.searchParams.get("session") : null,
            personId: browser ? url.searchParams.get("person") || "" : "",
            route: url.searchParams.get("route") || "auto",
          });
          if (device) {
            if (previous) {
              previous.superseded = true;
              previous.abort();
            }
            this.connections.set(device.id, connection);
            previous?.close();
          }
        } catch {
          ws.close(1011, "Cannot open session");
        }
      });
    });
  }
  async call(id, tool, args, signal) {
    const connection = this.connections.get(id);
    if (!connection) throw new Error("设备未连接");
    if (!connection.tools.some((t) => t.name === tool))
      throw new Error("设备未提供这个工具");
    const result = await connection.rpc(
      "tools/call",
      { name: tool, arguments: args },
      signal,
    );
    if (result.isError) throw new Error("设备报告执行失败");
    return {
      acknowledged: true,
      verified: false,
      message: "设备已返回执行结果",
      result,
    };
  }
  devices() {
    return this.store.all("devices").map(({ token, ...d }) => ({
      ...d,
      online: this.connections.has(d.id),
      state: this.connections.get(d.id)?.state || "offline",
      connection: this.connections.has(d.id) ? {
        remote: !!this.connections.get(d.id).options.remote,
        persistent: this.connections.get(d.id).persistent,
        standby: this.connections.get(d.id).standby,
        standbyConfirmed: this.connections.get(d.id).standbyConfirmed,
        connectedAt: this.connections.get(d.id).connectedAt,
        audioFramesReceived: this.connections.get(d.id).audioFramesReceived,
        inputAudio: this.connections.get(d.id).inputAudio ?? null,
        lastError: this.connections.get(d.id).lastError ?? null,
        deviceAec: this.connections.get(d.id).features?.device_aec === true,
        bargeInCount: this.connections.get(d.id).bargeInCount,
        lastBargeInAt: this.connections.get(d.id).lastBargeInAt,
        lastBargeCandidate: this.connections.get(d.id).lastBargeCandidate ?? null,
        heartbeatRttMs: this.connections.get(d.id).heartbeatRttMs ?? null,
        lastWake: this.connections.get(d.id).lastWake ?? null,
        lastReply: this.connections.get(d.id).lastReply ?? null,
        lastSpeaker: this.connections.get(d.id).lastSpeaker ?? null,
        angerGuard: this.connections.get(d.id).angerGuard?.snapshot() ?? null,
        silentTest: this.connections.get(d.id).silentTestState ?? null,
        lastSilentReceipt: this.connections.get(d.id).lastSilentReceipt ?? null,
        lastAngerDelivery: this.connections.get(d.id).lastAngerDelivery ?? null,
        greetingAudio: this.greetingAudio.snapshot(),
        voice: this.connections.get(d.id).call.snapshot(),
      } : null,
      tools: this.connections.get(d.id)?.tools || [],
      config: deviceConfig(JSON.parse(d.metadata || "{}").config),
      activationCode: !d.approved
        ? this.activations.get(d.id)?.code
        : undefined,
    }));
  }
  close() {
    this.greetingAudio.close();
    // WebSocket close events may arrive after the application closes SQLite.
    for (const connection of this.activeConnections) {
      connection.saveConversation();
      clearInterval(connection.timer);
      clearTimeout(connection.standbyTimer);
      clearTimeout(connection.pauseTimer);
      connection.realtime?.close();
      connection.streamingTts?.close();
      connection.abort();
    }
    for (const wss of this.wsServers) {
      for (const ws of wss.clients) ws.close();
      wss.close();
    }
  }
}

export class VoiceConnection {
  constructor(gateway, socket, options) {
    this.gateway = gateway;
    gateway.activeConnections?.add(this);
    const bundle = options.browser && gateway.people ? gateway.people.bundle(options.personId) : null;
    this.store = bundle?.store || gateway.store;
    this.engine = bundle?.engine || gateway.engine;
    this.ws = socket;
    this.options = options;
    this.call = new VoiceState(state => { if (this.hello) this.send({ type: "voice_state", ...state }); });
    this.turns = new Map();
    this.outputWaiters = new Set();
    this.state = "connected";
    this.version = 1;
    this.format = options.browser ? "pcm" : "opus";
    this.inputRate = 16000;
    this.tools = [];
    this.pendingRpc = new Map();
    this.pendingBackend = new Map();
    this.rpcId = 10;
    const metadata = options.device
      ? JSON.parse(this.store.db.prepare("SELECT metadata FROM devices WHERE id=?").get(options.device.id)?.metadata || "{}")
      : {};
    this.config = deviceConfig(metadata.config);
    let previous = null;
    const saved = metadata.voiceSession;
    if (options.device && saved?.active === true && typeof saved.id === "string" && saved.id &&
        Number.isFinite(saved.lastActivity) && Date.now() - saved.lastActivity < DEVICE_STANDBY_MS) {
      const found = this.store.db.prepare("SELECT * FROM sessions WHERE id=?").get(saved.id);
      if (found?.source === options.device.id) previous = found;
      else if (!found && saved.persisted === false) previous = { id: saved.id, source: options.device.id };
    }
    // Reserve an ID for the wire protocol; save the row only after real speech.
    // Unmarked legacy sessions are history, not evidence of an ongoing chat.
    this.session = options.device
      ? previous || { id: randomUUID(), source: options.device.id }
      : this.store.session(options.sessionId, "browser-voice");
    this.sessionPersisted = !options.device || !!previous?.created_at;
    this.conversationStarted = !!previous;
    this.conversationEnded = false;
    this.buffer = new UtteranceBuffer(this.inputSettings());
    this.bargeIn = new BargeInBuffer();
    this.speechDetector = new SpeechDetector();
    this.turnDetector = new TurnDetector(this.store.settings());
    this.mediation = new Mediation();
    this.angerGuard = new AngerGuard({
      getSettings: () => this.store.settings(),
      ...(gateway.angerClassifier ? { classify: gateway.angerClassifier } : {}),
      onTrigger: (event) => { void this.deliverAngerReminder(event); },
      onDecision: (decision) => {
        if (decision.outcome !== "triggered" && (this.options.browser || this.features?.anger_guard === true))
          this.send({ type: "anger_guard", ...decision });
        this.gateway.onAngerGuardUpdate?.(this, { type: "decision", decision });
      },
    });
    this.silentTestState = {
      supported: false,
      speakerMuted: false,
      paEnabled: null,
      updatedAt: null,
    };
    this.lastSilentReceipt = null;
    this.lastAngerDelivery = null;
    this.lastMicTelemetryAt = 0;
    this.bargeInCount = 0;
    this.lastBargeInAt = null;
    this.decoder = codec();
    this.encoder = codec();
    this.generation = 0;
    this.alive = true;
    this.lastActivity = Date.now();
    this.connectedAt = new Date().toISOString();
    this.audioFramesReceived = 0;
    this.lastConversationActivity = previous ? saved.lastActivity : this.lastActivity;
    this.hello = false;
    this.persistent = false;
    this.standby = false;
    this.standbyConfirmed = false;
    this.timer = setInterval(() => {
      if (!this.alive || Date.now() - this.lastActivity > 180000)
        return this.close();
      // Transport traffic (including silent audio) does not extend a conversation.
      // Let recognition, generation and playback finish before entering standby.
      if (
        options.device && this.hello && !this.standby && !this.voiceSample &&
        !(this.mode === "ambient" && this.store.settings().angerGuard?.enabled) &&
        !["thinking", "speaking"].includes(this.state) &&
        Date.now() - this.lastConversationActivity >= DEVICE_STANDBY_MS
      ) {
        this.endConversation("inactivity");
        if (!this.persistent) return;
      }
      this.alive = false;
      if (this.persistent) {
        this.heartbeatSentAt = Date.now();
        this.send({ type: "ping" });
        void this.gateway.warmGreeting?.();
      }
      else this.ws.ping();
    }, 30000);
    this.timer.unref();
    socket.on("pong", () => {
      this.alive = true;
    });
    socket.on("message", (raw, binary) => {
      this.lastActivity = Date.now();
      try {
        if (binary) {
          this.audioFramesReceived++;
          this.audio(raw);
        }
        else this.message(JSON.parse(raw.toString()));
      } catch (e) {
        this.error(e);
      }
    });
    socket.on("error", () => this.close());
    socket.on("close", () => {
      this.clearMediation();
      this.angerGuard?.close();
      this.voiceSample?.cancel("设备连接已断开，请重新录入");
      this.saveConversation();
      this.realtime?.close();
      clearInterval(this.timer);
      clearTimeout(this.standbyTimer);
      this.abort();
      this.call.update({ connection: "closed" });
      this.speechDetector.close();
      this.turnDetector.close();
      clearTimeout(this.pauseTimer);
      this.streamingTts?.close();
      this.decoder.delete();
      this.encoder.delete();
      for (const p of this.pendingRpc.values())
        p.reject(new Error("设备连接已断开"));
      for (const p of this.pendingBackend.values()) p.reject(new Error("切换尚未确认，设备连接已断开"));
      gateway.activeConnections?.delete(this);
      if (options.device && gateway.connections.get(options.device.id) === this)
        gateway.connections.delete(options.device.id);
    });
  }
  get state() { return this.call.legacy; }
  set state(value) {
    if (value === "connected") return this.call.update({ connection: value });
    if (value === "idle") return this.call.update({ input: "off", output: "idle" });
    if (value === "listening") return this.call.update({ input: "listening", output: "idle" });
    if (["thinking", "speaking"].includes(value)) this.call.update({ input: "listening", output: value });
  }
  send(message) {
    if (this.ws.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify({ session_id: this.session.id, turn_id: this.call.turnId, ...message }));
  }
  startTurn(lastSpeechAt = this.lastSpeechAt || Date.now()) {
    const turn = { id: this.generation, startedAt: Date.now(), lastSpeechAt, segments: [], timings: {}, acknowledged: !!this.features?.playback_ack };
    this.turns.set(turn.id, turn);
    while (this.turns.size > 6) this.turns.delete(this.turns.keys().next().value);
    this.call.update({ turnId: turn.id });
    this.mark(turn, "endpointMs", Math.max(0, turn.startedAt - turn.lastSpeechAt));
    return turn;
  }
  mark(turn, name, value) {
    if (!turn || Object.hasOwn(turn.timings, name)) return;
    turn.timings[name] = value;
    this.send({ type: "metric", turn_id: turn.id, name, value });
  }
  savePlayback(turn) {
    const store = turn?.personalStore || this.store;
    if (!turn?.messageId || store.closed) return;
    const row = store.db.prepare("SELECT metadata FROM messages WHERE id=?").get(turn.messageId);
    if (!row) return;
    const metadata = JSON.parse(row.metadata || "{}");
    const segments = turn.segments;
    const playedMs = segments.reduce((n, s) => n + (s.playedMs || 0), 0);
    const totalMs = segments.reduce((n, s) => n + s.durationMs, 0);
    const complete = turn.generated && segments.length > 0 && segments.every(s => s.finished && s.playedMs >= s.durationMs);
    const playback = { turnId: turn.id, playedMs, totalMs, status: turn.interrupted ? "interrupted" : !turn.acknowledged ? "unverified" : complete ? "complete" : "playing", spokenText: metadata.healthPrivate ? "" : segments.filter(s => s.finished && s.playedMs >= s.durationMs).map(s => s.text).join(""), timings: turn.timings };
    if (turn.audioDelivery) playback.audioDelivery = turn.audioDelivery;
    // Health answers remain exclusively in the encrypted vault. Playback
    // accounting must never copy their words into ordinary message metadata.
    store.db.prepare("UPDATE messages SET metadata=? WHERE id=?").run(JSON.stringify({ ...metadata, voicePlayback: playback }), turn.messageId);
    this.send({ type: "playback", turn_id: turn.id, message_id: turn.messageId, ...playback });
    this.syncRealtimeContext(turn);
  }
  syncRealtimeContext(turn) {
    if (!turn?.remoteContext || this.store.closed) return;
    const { remote, remoteTurn, text } = turn.remoteContext;
    const row = turn.messageId && this.store.db.prepare("SELECT * FROM messages WHERE id=?").get(turn.messageId);
    const metadata = row ? JSON.parse(row.metadata || "{}") : {};
    const privateTurn = metadata.healthPrivate || metadata.memoryOperation || metadata.assistantControl || !row;
    const heard = privateTurn ? "" : audibleContext({ ...row, metadata });
    if (turn.cloudContext === heard) return;
    turn.cloudContext = heard;
    remote.replaceContext(remoteTurn, privateTurn ? "" : text, heard);
  }
  playback(m) {
    const turn = this.turns.get(m.turn_id);
    if (!turn?.acknowledged || !Number.isInteger(m.segment_id)) return;
    const segment = turn.segments[m.segment_id];
    if (!segment || !Number.isFinite(m.played_ms) || m.played_ms < 0) return;
    segment.playedMs = Math.max(segment.playedMs || 0, Math.min(m.played_ms, segment.durationMs));
    if (m.state === "started") this.mark(turn, "firstPlaybackMs", Date.now() - turn.lastSpeechAt);
    if (m.state === "interrupted" && turn.interruptedAt) this.mark(turn, "stopPlaybackMs", Date.now() - turn.interruptedAt);
    this.savePlayback(turn);
    if (!turn.interrupted && turn.id === this.call.turnId && turn.generated && turn.segments.every(s => s.finished && s.playedMs >= s.durationMs))
      this.call.update({ output: "idle" });
  }
  releaseOutput() { for (const release of this.outputWaiters) release(); this.outputWaiters.clear(); }
  async waitOutput(signal) {
    while (this.call.holdingPlayback && !signal.aborted) {
      await new Promise((resolve, reject) => {
        const abort = () => { this.outputWaiters.delete(done); reject(signal.reason); };
        const done = () => { signal.removeEventListener("abort", abort); resolve(); };
        this.outputWaiters.add(done);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    }
    signal.throwIfAborted();
  }
  async paceOutput(turn, signal, drain = false) {
    const pacer = turn.pacer ||= new AudioPacer({ leadMs: this.options.browser ? 0 : 200 });
    do {
      if (this.call.holdingPlayback) {
        const started = performance.now();
        await this.waitOutput(signal);
        pacer.postpone(performance.now() - started);
      }
      if (drain) await pacer.drain(signal);
      else await pacer.wait(signal);
    } while (this.call.holdingPlayback);
    return pacer;
  }
  recordAudioSent(turn, pacer) {
    if (!turn) return;
    const now = Date.now();
    const delivery = turn.wake || (turn.audioDelivery ??= {
      receivedAt: new Date(turn.startedAt).toISOString(), turnId: turn.id,
      firstAudioSentMs: now - turn.startedAt,
      timings: turn.timings,
    });
    delivery.audioFramesSent = (delivery.audioFramesSent || 0) + 1;
    delivery.maxAudioSendGapMs = Math.max(delivery.maxAudioSendGapMs || 0,
      turn.lastAudioSentAt == null ? 0 : now - turn.lastAudioSentAt);
    turn.lastAudioSentAt = now;
    delivery.audioSendSpanMs = now - (turn.firstAudioSentAt ??= now);
    delivery.audioDurationMs = delivery.audioFramesSent * 20;
    delivery.bufferLeadMs = pacer.leadMs;
    if (!turn.wake) this.lastReply = delivery;
  }
  control(m) {
    if (!this.options.browser && !this.features?.voice_controls) return;
    if (!["pause", "resume", "mute", "playback_pause", "playback_resume"].includes(m.action)) return;
    if (m.action === "mute") this.call.update({ muted: m.enabled === true });
    if (m.action === "pause") this.call.update({ paused: true });
    if (m.action === "resume") this.call.update({ paused: false });
    if (m.action === "playback_pause") this.call.update({ playbackPaused: true });
    if (m.action === "playback_resume") this.call.update({ playbackPaused: false });
    if (!this.call.acceptingAudio) {
      this.buffer.reset(); this.live?.close(); this.live = null;
      this.turnDetector.reset(); this.cancelBarge();
    }
    this.realtime?.setMuted(!this.call.acceptingAudio);
    clearTimeout(this.pauseTimer);
    if (this.call.paused) {
      this.pauseTimer = setTimeout(() => this.endConversation("pause_timeout"), 10 * 60000);
      this.pauseTimer.unref();
    }
    this.releaseOutput();
    this.send({ type: "voice_state", ...this.call.snapshot() });
  }
  configureBackend(plan) {
    if (this.features?.backend_selection !== 1 || this.pendingBackend.size)
      throw new Error("设备不支持切换或已有切换正在进行");
    this.endConversation("manual");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("板子未在规定时间内确认切换")), 10000);
      timer.unref?.();
      const finish = (error, value) => {
        clearTimeout(timer);
        this.pendingBackend.delete(plan.revision);
        if (error) reject(error); else resolve(value);
      };
      this.pendingBackend.set(plan.revision, { resolve: value => finish(null, value), reject: error => finish(error) });
      this.send({ type: "backend", action: "configure", request_id: plan.revision, plan });
    });
  }
  recordBackend(m) {
    if (!this.options.device || this.features?.backend_selection !== 1) return;
    const backend = m.backend;
    if (!backend || !["computer", "phone", "auto"].includes(backend.mode) ||
        !["applied", "trial", "legacy"].includes(backend.phase)) return;
    const clean = { mode: backend.mode, phase: backend.phase };
    for (const key of ["revision", "targetId", "failedRevision"])
      clean[key] = typeof backend[key] === "string" ? backend[key].slice(0, 64) : "";
    this.backendStatus = clean;
    const d = this.store.db.prepare("SELECT metadata FROM devices WHERE id=?").get(this.options.device.id);
    if (d) this.store.db.prepare("UPDATE devices SET metadata=? WHERE id=?")
      .run(JSON.stringify({ ...JSON.parse(d.metadata || "{}"), backendStatus: clean }), this.options.device.id);
  }
  inputSettings() {
    const input = this.store.settings().input;
    if (this.config.rmsThreshold !== null)
      input.rmsThreshold = this.config.rmsThreshold;
    return input;
  }
  refreshSettings(configPatch) {
    if (this.store.closed) return;
    if (configPatch) this.config = configPatch;
    else if (this.options.device) {
      const row = this.store.db.prepare("SELECT metadata FROM devices WHERE id=?").get(this.options.device.id);
      if (row) this.config = deviceConfig(JSON.parse(row.metadata || "{}").config);
    }
    this.buffer.config = this.inputSettings();
    this.turnDetector.settings = this.store.settings();
    this.angerGuard?.refresh();
  }
  error(e) {
    this.lastError = { at: new Date().toISOString(), message: String(e.message).slice(0, 500) };
    this.send({
      type: "alert",
      status: "暂时无法完成",
      message: e.message,
      emotion: "neutral",
    });
    if (this.options.browser) this.send({ type: "error", message: e.message });
  }
  abort(cancelRealtime = true) {
    if (cancelRealtime) this.realtime?.cancel();
    this.pendingVision?.resolve(null);
    this.pendingVision = null;
    const turn = this.turns.get(this.call.turnId);
    if (turn && !turn.interrupted && (!turn.generated || turn.segments.some(s => !s.finished || (turn.acknowledged && s.playedMs < s.durationMs)))) {
      turn.interrupted = true;
      turn.interruptedAt = Date.now();
      if (turn.wake) turn.wake.interrupted = true;
      this.savePlayback(turn);
    }
    this.generation++;
    this.greetingGeneration = null;
    this.detectGeneration = null;
    this.controller?.abort();
    // This connection owns its controller; a stale connection must not abort a
    // new connection or a text request that happens to share the same session.
    this.live?.close();
    this.live = null;
    this.buffer.reset();
    this.bargeIn.reset();
    this.cancelBarge();
    this.turnDetector.reset();
    this.releaseOutput();
    this.send({ type: "tts", state: "stop", interrupted: true });
    this.state = "idle";
  }
  close() {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
    else if (this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
  }
  recordVoiceSample(onProgress) {
    if (!this.options.device || !this.hello || !this.persistent || this.ws.readyState !== WebSocket.OPEN)
      throw new Error("请先连接支持持续连接的音箱");
    if (this.voiceSample) throw new Error("音箱正在录入声纹");
    // End ordinary capture first. Enrollment starts only after the next wake.
    if (!this.standby) this.endConversation("voice_enrollment");
    const sample = new VoiceSample({ onProgress });
    this.voiceSample = sample;
    return sample.promise.finally(() => {
      if (this.voiceSample === sample) {
        this.voiceSample = null;
        if (this.ws.readyState === WebSocket.OPEN) this.endConversation("voice_enrollment_finished");
      }
    });
  }
  saveConversation() {
    const id = this.options.device?.id;
    if (!id || this.store.closed || this.superseded || (!this.conversationStarted && !this.conversationEnded)) return;
    const owner = this.gateway.connections.get(id);
    if (owner && owner !== this) return;
    const device = this.store.db.prepare("SELECT metadata FROM devices WHERE id=?").get(id);
    if (!device) return;
    // Read the latest metadata so a session checkpoint cannot undo settings or pairing changes.
    const metadata = JSON.parse(device.metadata || "{}");
    metadata.voiceSession = { id: this.session.id, active: !this.conversationEnded,
      persisted: this.sessionPersisted, lastActivity: this.lastConversationActivity };
    this.store.db.prepare("UPDATE devices SET metadata=? WHERE id=?").run(JSON.stringify(metadata), id);
  }
  ensureSession() {
    if (this.sessionPersisted && this.store.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(this.session.id)) return;
    if (this.sessionPersisted && this.options.device) this.session = { id: randomUUID(), source: this.options.device.id };
    this.session = this.store.createSession(this.options.device ? this.options.device.id : "browser-voice", this.session.id);
    this.sessionPersisted = true;
    this.conversationStarted = true;
  }
  clearMediation() {
    this.mediation.reset();
    for (const turn of this.turns.values()) {
      if (turn.mediation) for (const segment of turn.segments) segment.text = "";
    }
  }
  finishConversation() {
    this.clearMediation();
    if (this.voiceSample?.started) this.voiceSample.cancel("录音被中断，请重新录入");
    this.conversationEnded = true;
    this.saveConversation();
    this.realtime?.close(); this.realtime = null;
    this.abort();
  }
  awaitStandby() {
    clearTimeout(this.standbyTimer);
    // Fall back to disconnection if the device cannot confirm microphone stop.
    this.standbyTimer = setTimeout(() => this.close(), 5000);
    this.standbyTimer.unref();
  }
  endConversation(reason = "farewell") {
    this.finishConversation();
    if (this.persistent) {
      this.standby = true;
      this.standbyConfirmed = false;
      this.awaitStandby();
      this.send({ type: "session", state: "standby", reason });
    } else {
      if (this.options.browser) this.send({ type: "farewell" });
      this.close();
    }
  }
  resumeConversation() {
    clearTimeout(this.standbyTimer);
    this.initialStandby = false;
    if (this.options.device) {
      if (this.conversationEnded || (this.standby && this.conversationStarted &&
          Date.now() - this.lastConversationActivity >= DEVICE_STANDBY_MS)) {
        this.session = { id: randomUUID(), source: this.options.device.id };
        this.sessionPersisted = false;
        this.conversationEnded = false;
      }
      this.conversationStarted = true;
    }
    if (this.standby) this.lastConversationActivity = Date.now();
    this.standby = false;
    this.standbyConfirmed = false;
    this.saveConversation();
  }
  message(m) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (m.type === "hello") {
      if (this.hello) return;
      this.version = Number(m.version || 1);
      if (
        ![1, 2, 3].includes(this.version) ||
        m.audio_params?.channels !== 1 ||
        ![8000, 16000, 24000, 48000].includes(m.audio_params?.sample_rate)
      )
        throw new Error("音频协议或采样率不支持");
      if (!this.options.browser && m.audio_params.format !== "opus")
        throw new Error("ESP32 需要 Opus 音频");
      this.format = m.audio_params.format;
      this.inputRate = m.audio_params.sample_rate;
      this.decoder.delete();
      this.decoder = codec(this.inputRate);
      this.hello = true;
      this.features = m.features || {};
      this.silentTestState = {
        supported: this.features.silent_test_mode === true,
        speakerMuted: this.features.speaker_muted === true,
        paEnabled: typeof this.features.pa_enabled === "boolean" ? this.features.pa_enabled : null,
        updatedAt: new Date().toISOString(),
      };
      this.recordBackend(m);
      this.persistent = !!this.options.device && this.features.persistent_connection === true;
      if (this.persistent) {
        this.initialStandby = true;
        this.standby = true;
        this.state = "idle";
        this.awaitStandby();
      }
      const agCfg = resolveAngerGuardConfig(this.store.settings());
      this.send({
        type: "hello",
        transport: "websocket",
        version: this.version,
        features: {
          persistent_connection: this.persistent,
          voice_controls: true,
          playback_ack: true,
          turn_ids: true,
          anger_guard: true,
          silent_test_mode: agCfg.silentTest,
        },
        backend: this.options.device ? this.gateway.backendIdentity?.() : undefined,
        server_time: { timestamp: Date.now(), timezone_offset: -new Date().getTimezoneOffset() },
        audio_params: {
          format: this.options.browser ? "pcm" : "opus",
          sample_rate: 16000,
          channels: 1,
          frame_duration: 20,
        },
      });
      if (this.options.device)
        this.store.db
          .prepare("UPDATE devices SET last_seen=? WHERE id=?")
          .run(new Date().toISOString(), this.options.device.id);
      if (this.features.mcp) void this.discover();
      if (this.options.device) void this.gateway.warmGreeting?.();
      this.gateway.onAngerGuardUpdate?.(this, { type: "device_hello" });
      return;
    }
    if (!this.hello) throw new Error("需要先发送 hello");
    if (m.type === "backend" && this.options.device) {
      if (m.action === "status") this.recordBackend(m);
      if (m.action === "ack") {
        const pending = this.pendingBackend.get(m.request_id);
        if (m.accepted === true) pending?.resolve({ accepted: true });
        else pending?.reject(new Error("板子拒绝切换，可能正在连接或无法保存配置"));
      }
      return;
    }
    if (m.type === "pong") {
      this.alive = true;
      if (this.heartbeatSentAt != null) {
        this.heartbeatRttMs = Date.now() - this.heartbeatSentAt;
        this.heartbeatSentAt = null;
      }
      return;
    }
    if (m.type === "voice_control") { this.control(m); return; }
    if (m.type === "anger_guard") {
      if (m.action === "status") {
        this.send({ type: "anger_guard", state: "status", ...this.angerGuard.snapshot() });
        return;
      }
      if (m.state === "silent_status") {
        this.silentTestState = {
          supported: true,
          speakerMuted: m.speaker_muted === true,
          paEnabled: typeof m.pa_enabled === "boolean" ? m.pa_enabled : null,
          updatedAt: new Date().toISOString(),
        };
        this.gateway.onAngerGuardUpdate?.(this, { type: "silent_status", status: this.silentTestState });
        return;
      }
      if (m.state === "silent_receipt") {
        const receipt = {
          at: new Date().toISOString(),
          phase: String(m.phase || "stop"),
          speakerMuted: m.speaker_muted === true,
          paEnabled: typeof m.pa_enabled === "boolean" ? m.pa_enabled : false,
          rxPackets: Number(m.rx_packets || 0),
          opusBytes: Number(m.opus_bytes || 0),
          decoded: Number(m.decoded || 0),
          decodeErrors: Number(m.decode_errors || 0),
          pcmFrames: Number(m.pcm_frames || 0),
          pcmBytes: Number(m.pcm_bytes || 0),
          pcmMs: Number(m.pcm_ms || 0),
          elapsedMs: Number(m.elapsed_ms || 0),
        };
        this.lastSilentReceipt = receipt;
        this.silentTestState = {
          ...this.silentTestState,
          supported: true,
          speakerMuted: receipt.speakerMuted,
          paEnabled: receipt.paEnabled,
          updatedAt: receipt.at,
        };
        this.gateway.onAngerGuardUpdate?.(this, { type: "silent_receipt", receipt });
        return;
      }
      if (m.state === "ambient_status") {
        this.gateway.onAngerGuardUpdate?.(this, {
          type: "ambient_status",
          enabled: m.enabled === true,
          mode: String(m.mode || this.mode || "idle"),
        });
        return;
      }
      return;
    }
    if (m.type === "playback") { this.playback(m); return; }
    if (m.type === "avatar_metric") {
      const turn = this.turns.get(m.turn_id);
      if (this.options.browser && this.features?.avatar_audio === true && turn && !turn.interrupted &&
          turn.id === this.call.turnId && m.name === "avatarAudioMs" &&
          Number.isFinite(m.value) && m.value >= 0 && m.value <= 30000 && turn.firstAudioSentAt != null) {
        this.mark(turn, m.name, Math.round(m.value));
        this.savePlayback(turn);
      }
      return;
    }
    if (m.type === "vision" && this.options.browser) {
      if (m.action === "start" && ["camera", "screen"].includes(m.source)) this.visionSource = m.source;
      if (m.action === "stop") { this.visionSource = null; this.pendingVision?.resolve(null); this.pendingVision = null; }
      return;
    }
    if (m.type === "vision_frame" && this.options.browser && this.pendingVision?.turnId === m.turn_id) {
      const pending = this.pendingVision;
      this.pendingVision = null;
      try { pending.resolve(m.unavailable ? null : validateFrame(m)); }
      catch (e) { pending.resolve(null); this.error(e); }
      return;
    }
    if (m.type === "session" && m.state === "standby" && this.persistent) {
      clearTimeout(this.standbyTimer);
      // Reconnection starts with a transport standby acknowledgement. It must
      // not end an ongoing chat; subsequent device-initiated standby does.
      if (this.initialStandby) this.abort();
      else this.finishConversation();
      this.initialStandby = false;
      this.standby = true;
      this.standbyConfirmed = true;
      return;
    }
    if (m.type === "abort") {
      this.abort();
      return;
    }
    if (m.type === "ping") {
      this.send({ type: "pong" });
      return;
    }
    if (m.type === "listen") {
      this.mode = m.mode || this.mode || "auto";
      if (m.state === "start") {
        this.resumeConversation();
        if (this.voiceSample) {
          this.abort(); this.state = "listening"; this.voiceSample.begin(); return;
        }
        // ESP32 sends detect then start for the same wake-up. Starting capture
        // is not an interruption of the greeting or utterance triggered by that detect.
        // Explicit abort/standby and actual speech interruption still cancel it.
        if (this.options.device && (this.greetingGeneration === this.generation || this.detectGeneration === this.generation)) {
          this.detectGeneration = null;
          return;
        }
        this.abort();
        this.state = "listening";
        this.startedAt = Date.now();
        if (this.mode === "ambient") return;
        if (this.store.settings().input.voiceMode === "realtime") void this.startRealtime();
      }
      if (m.state === "stop") {
        if (this.standby) return;
        if (this.mode === "ambient") {
          this.angerGuard.screener.reset();
          return;
        }
        if (this.voiceSample) { this.voiceSample.finish(); return; }
        if (this.realtime) { this.realtime.commit(); return; }
        const pcm = this.buffer.finish();
        if (pcm?.length) void this.process(pcm);
        else {
          this.live?.close();
          this.live = null;
          this.send({ type: "tts", state: "stop" });
          this.startedAt = Date.now();
        }
      }
      if (m.state === "detect" && m.text) {
        this.resumeConversation();
        if (this.voiceSample) {
          this.abort(); this.state = "listening"; this.voiceSample.begin(); return;
        }
        const words = this.store.settings().assistant.wakeWords;
        if (words.some((w) => m.text.replace(/[，。！？\s]/g, "").includes(w)))
          void this.greet();
        else {
          this.detectGeneration = this.generation + 1;
          void this.process(null, m.text);
        }
      }
    }
    if (m.type === "text" && this.options.browser) {
      // Typed input has no acoustic endpoint; do not reuse a previous utterance's
      // timestamp when reporting this turn's latency.
      this.lastSpeechAt = Date.now();
      void this.process(null, String(m.text || "").slice(0, 16000));
    }
    if (
      m.type === "mcp" &&
      m.payload?.id &&
      this.pendingRpc.has(m.payload.id)
    ) {
      const p = this.pendingRpc.get(m.payload.id);
      this.pendingRpc.delete(m.payload.id);
      if (m.payload.error) p.reject(new Error("设备工具返回错误"));
      else p.resolve(m.payload.result);
    }
  }
  audio(raw) {
    if (!this.hello || this.standby || !this.call.acceptingAudio || this.ws.readyState !== WebSocket.OPEN) return;
    const frame = unpackAudio(raw, this.version);
    if (!frame.length || (this.format === "opus" && frame.length > 3828)) throw new Error("无效音频帧");
    const decoded =
      this.format === "pcm"
        ? frame
        : this.decoder.decode(frame);
    if (decoded.length % 2) throw new Error("无效 PCM 数据");
    const pcm = resample(decoded, this.inputRate);
    // Keep levels and counters in RAM, never microphone audio or transcripts.
    const level = rms(pcm);
    this.inputAudio = {
      at: new Date().toISOString(), format: this.format, sampleRate: this.inputRate,
      decodedFrames: (this.inputAudio?.decodedFrames || 0) + 1,
      frameMs: pcm.length / 32, rms: level,
      maxRms: Math.max(this.inputAudio?.maxRms || 0, level),
      voicedFrames: this.inputAudio?.voicedFrames || 0,
      lastVoicedAt: this.inputAudio?.lastVoicedAt || null,
    };
    if (this.realtime) {
      if (["speaking", "thinking"].includes(this.call.output) &&
          !(this.options.browser || this.features?.aec === true || this.features?.device_aec === true)) return;
      this.realtime.push(pcm);
      return;
    }
    const input = this.buffer.config;
    const voiced = input.vad === "energy" ? level >= input.rmsThreshold : this.speechDetector.detect(pcm, input.rmsThreshold, level);
    Object.assign(this.inputAudio, { vad: input.vad, threshold: input.rmsThreshold, voiced });
    if (voiced) {
      this.inputAudio.voicedFrames++;
      this.inputAudio.lastVoicedAt = this.inputAudio.at;
    }
    if (voiced) this.lastSpeechAt = Date.now();
    if (this.voiceSample) { this.voiceSample.push(pcm, voiced); return; }
    if (this.mode === "ambient") {
      if (["speaking", "thinking"].includes(this.call.output)) return;
      this.angerGuard.pushFrame(pcm, { voiced, level });
      const nowMs = Date.now();
      if (nowMs - this.lastMicTelemetryAt >= 200) {
        this.lastMicTelemetryAt = nowMs;
        this.gateway.onAngerGuardUpdate?.(this, {
          type: "mic_telemetry",
          telemetry: {
            at: new Date(nowMs).toISOString(),
            rms: Math.round(level * 10000) / 10000,
            db: rmsToDbfs(level),
            voiced: Boolean(voiced),
            decodedFrames: this.inputAudio?.decodedFrames || 0,
            voicedFrames: this.inputAudio?.voicedFrames || 0,
            sustainProgressMs: Math.round(this.angerGuard.screener.highEnergyMs || 0),
          },
        });
      }
      return;
    }
    if (this.bargeCandidate) { this.captureBarge(pcm, voiced); return; }
    if (
      ["speaking", "thinking"].includes(this.call.output) &&
      (this.options.browser || this.features.aec === true || this.features.device_aec === true)
    ) {
      const frames = this.bargeIn.push(pcm, input.rmsThreshold, voiced);
      if (!frames) return;
      if (input.interruptionMode === "intent") {
        this.beginBarge(frames);
        return;
      }
      this.abort();
      this.bargeInCount++;
      this.lastBargeInAt = new Date().toISOString();
      this.state = "listening";
      this.startedAt = Date.now();
      // Feed separately so quiet pre-roll cannot dilute the first syllable's
      // energy or cause the utterance detector to drop the start of a correction.
      const threshold = Math.min(input.rmsThreshold, 0.004);
      for (let i = 0; i < frames.length; i++)
        this.capture(frames[i], rms(frames[i]) >= threshold, i === frames.length - 1);
      return;
    }
    if (!this.mediation.active && this.call.output === "idle" && this.store.settings().angerGuard?.enabled) {
      this.angerGuard.pushFrame(pcm, { voiced, level });
    }
    this.capture(pcm, voiced);
  }
  cancelBarge(reason = "cancelled") {
    const candidate = this.bargeCandidate;
    this.bargeCandidate = null;
    candidate?.control.abort(); candidate?.live.close();
    if (candidate) {
      Object.assign(candidate.diagnostic, { state: "dismissed", reason, elapsedMs: Date.now() - candidate.startedAt });
      this.send({ type: "barge", state: "resume", turn_id: candidate.turnId });
    }
    this.releaseOutput();
  }
  beginBarge(frames) {
    const candidate = { turnId: this.call.turnId, startedAt: Date.now(), frames: [], continuation: [],
      totalMs: 0, speechMs: 0, silenceMs: 0, control: new AbortController() };
    candidate.diagnostic = this.lastBargeCandidate = {
      at: new Date(candidate.startedAt).toISOString(), turnId: candidate.turnId, state: "checking", elapsedMs: 0,
    };
    const turn = this.turns.get(candidate.turnId);
    if (turn?.wake) turn.wake.bargeCandidates = (turn.wake.bargeCandidates || 0) + 1;
    candidate.live = new LiveTranscriber(this.store.settings(), this.asrContext(), text => {
      if (this.bargeCandidate !== candidate || candidate.finishing) return;
      candidate.text = text;
      this.checkBargeText(candidate);
    });
    this.bargeCandidate = candidate;
    // A short sound may be a backchannel, noise or residual echo. Continue
    // playback while classifying it; only a confirmed interruption may stop
    // the sentence. Holding here inserts an ASR-length gap into ordinary speech.
    this.send({ type: "barge", state: "candidate", turn_id: candidate.turnId });
    const threshold = Math.min(this.buffer.config.rmsThreshold, 0.004);
    for (const frame of frames) this.captureBarge(frame, rms(frame) >= threshold);
  }
  bargePlayback(candidate) {
    // Only compare with segments that have actually started sending audio.
    const spoken = this.turns.get(candidate.turnId)?.segments.filter(s => s.durationMs > 0).slice(-3).map(s => s.text).join("") || "";
    candidate.echoGuard ||= !this.options.browser && !!spoken;
    candidate.diagnostic.echoGuard = !!candidate.echoGuard;
    return spoken;
  }
  checkBargeText(candidate) {
    const spoken = this.bargePlayback(candidate), text = candidate.text || "";
    if (candidate.echoGuard && isPlaybackEcho(text, spoken)) {
      candidate.diagnostic.textDecision = "playback_echo";
      return;
    }
    if (isExplicitInterruption(text)) this.confirmBarge(candidate, true, "explicit_request");
    else if (candidate.echoGuard && candidate.speechMs >= 240 && !isBackchannel(text) &&
        text.replace(/[^\p{L}\p{N}]/gu, "").length >= 4)
      this.confirmBarge(candidate, true, "distinct_speech");
  }
  dismissBarge(candidate, reason) {
    if (this.bargeCandidate !== candidate) return;
    const continuation = candidate.continued ? candidate.continuation : [];
    this.cancelBarge(reason);
    // An echo result describes the old phrase, not speech that arrived while
    // its final recognition was pending. Recognize that continuation afresh.
    if (continuation.length) this.beginBarge(continuation);
  }
  captureBarge(pcm, voiced) {
    const candidate = this.bargeCandidate;
    if (!candidate) return;
    candidate.totalMs += pcm.length / 32;
    if (candidate.totalMs > 6000) { this.cancelBarge("input_limit"); return; }
    this.bargePlayback(candidate);
    // Keep continuation bounded while awaiting recognition. Residual playback
    // can also continue; duration alone cannot confirm an ESP32 interruption.
    if (candidate.finishing) {
      candidate.frames.push(pcm);
      candidate.continuation.push(pcm);
      if (voiced) {
        candidate.continued = true;
        if (!candidate.echoGuard) this.confirmBarge(candidate, true, "continued_speech");
      }
      return;
    }
    candidate.frames.push(pcm);
    candidate.live.push(pcm, voiced);
    if (voiced) { candidate.speechMs += pcm.length / 32; candidate.silenceMs = 0; }
    else candidate.silenceMs += pcm.length / 32;
    candidate.diagnostic.speechMs = candidate.speechMs;
    this.checkBargeText(candidate);
    if (this.bargeCandidate !== candidate) return;
    if (candidate.speechMs >= 600 && !candidate.echoGuard) { this.confirmBarge(candidate, true, "sustained_speech"); return; }
    if (candidate.silenceMs >= 240) {
      candidate.finishing = true;
      void candidate.live.finish(AbortSignal.any([candidate.control.signal, AbortSignal.timeout(3500)])).then(text => {
        if (this.bargeCandidate !== candidate) return;
        const echo = candidate.echoGuard && isPlaybackEcho(text, this.bargePlayback(candidate));
        if (!text.trim() || isBackchannel(text) || echo)
          this.dismissBarge(candidate, echo ? "playback_echo" : "no_interruption");
        else if (candidate.continued) this.confirmBarge(candidate, true, "distinct_continuation");
        else {
          const pcm = Buffer.concat(candidate.frames);
          this.confirmBarge(candidate, false, "recognized_speech");
          void this.process(pcm, text, null, candidate.live.speaker);
        }
      }).catch(() => this.dismissBarge(candidate, "recognition_failed"));
    }
  }
  confirmBarge(candidate, capture = true, reason = "speech") {
    if (this.bargeCandidate !== candidate) return;
    Object.assign(candidate.diagnostic, { state: "confirmed", reason, elapsedMs: Date.now() - candidate.startedAt });
    const frames = candidate.frames;
    this.bargeCandidate = null;
    candidate.control.abort(); candidate.live.close();
    this.abort();
    this.bargeInCount++;
    this.lastBargeInAt = new Date().toISOString();
    this.state = "listening";
    this.startedAt = Date.now();
    if (capture) {
      const threshold = Math.min(this.inputSettings().rmsThreshold, 0.004);
      for (let i = 0; i < frames.length; i++)
        this.capture(frames[i], rms(frames[i]) >= threshold, i === frames.length - 1 && !candidate.continued);
    }
  }
  capture(pcm, voiced = rms(pcm) >= this.inputSettings().rmsThreshold, allowEndpoint = true) {
    if (!this.call.acceptingAudio || this.call.output !== "idle") return;
    const input = this.buffer.config;
    if (
      voiced &&
      this.buffer.speechMs + pcm.length / 32 >= input.minSpeechMs
    ) {
      // Use the same level and minimum duration as utterance detection. A lone
      // short click or below-threshold background sound must not reset standby.
      this.lastConversationActivity = Date.now();
    }
    if (voiced) this.turnDetector.speech();
    else if (!this.mediation.active) this.turnDetector.observeSilence(this.buffer.silenceMs);
    const finished = this.buffer.push(pcm, this.mode !== "manual" && allowEndpoint, voiced, this.turnDetector.threshold());
    this.call.update({ input: this.buffer.started ? "recognizing" : "listening" });
    if (!this.live && (this.buffer.started || finished)) {
      this.live = new LiveTranscriber(
        this.store.settings(),
        this.asrContext(),
        (text) => { this.turnDetector.partial(text); this.send({ type: "partial", text }); },
      );
      // Include only bounded pre-roll and this utterance, not the idle minutes.
      this.live.push(finished || Buffer.concat(this.buffer.frames));
      this.startedAt = Date.now();
    } else if (this.live) this.live.push(pcm, voiced);
    if (finished) {
      void this.process(finished);
      return;
    }
    if (!this.buffer.started && this.live) {
      this.live.close();
      this.live = null;
    }
    if (
      Date.now() - this.startedAt >
      input.maxRecordingSeconds * 1000
    ) {
      const rest = this.buffer.finish();
      if (rest) void this.process(rest);
      else {
        this.live?.close();
        this.live = null;
        this.startedAt = Date.now();
      }
    }
  }
  async startRealtime() {
    if (this.mediation.active) return;
    if (this.gateway.people?.active() && !this.options.browser) {
      this.send({ type: "voice_mode", mode: "cascade", reason: "多人档案使用逐句声纹识别" }); return;
    }
    if (this.realtime) { this.realtime.setMuted(!this.call.acceptingAudio); return; }
    let remote;
    try {
      const settings = this.store.settings();
      const tools = this.engine.voiceTools();
      const instructions = this.engine.systemPrompt({ settings,
        model: settings.models.realtime.model, outputMode: "voice", nativeAudio: true,
        tools, memoryContext: JSON.parse(this.engine.context(this.session.id)) });
      const excluded = this.store.excludedIds(this.session.id);
      const recent = this.store.messages(this.session.id).filter(m => !m.metadata?.healthPrivate && !m.metadata?.memoryOperation && !m.metadata?.assistantControl &&
        !excluded.has(m.id)).slice(-20);
      const history = [];
      let user;
      for (const m of recent) {
        if (m.role === "user") user = m;
        else if (m.role === "assistant" && user) {
          for (const entry of [user, m]) history.push({ id: entry.id, type: "message", role: entry.role, content: [{ type: "input_text", text: audibleContext(entry).slice(0, 1600) }] });
          user = null;
        }
      }
      remote = this.realtime = new RealtimeVoice(settings.models.realtime, {
        instructions, history, tools,
        onStart: () => { this.abort(false); this.state = "listening"; this.lastSpeechAt = Date.now(); },
        onPartial: text => { this.call.update({ input: "recognizing" }); this.lastSpeechAt = Date.now(); this.send({ type: "partial", text }); },
        onTranscript: (text, turn) => { this.lastSpeechAt = Date.now(); void this.process(null, text, turn); },
        onError: error => { if (this.realtime === remote) this.realtime = null; this.abort(); this.error(error); this.close(); },
      });
      remote.setMuted(!this.call.acceptingAudio);
      await remote.open();
      if (this.realtime === remote) this.send({ type: "voice_mode", mode: "realtime", reason: "实时语音已连接" });
    } catch (error) {
      if (!remote || this.realtime === remote) { this.realtime = null; this.error(error); this.close(); }
    }
  }
  asrContext() {
    if (this.mediation.active) return "";
    return this.gateway.people?.active() && !this.options.browser
      ? this.gateway.people.voiceContext() : this.engine.context(this.session.id);
  }
  async process(pcm, text, remoteTurn, speaker) {
    const remote = this.realtime;
    const live = this.live;
    this.live = null;
    this.controller?.abort();
    const control = (this.controller = new AbortController());
    const signal = control.signal;
    const generation = ++this.generation;
    const turn = this.startTurn();
    this.bargeIn.reset();
    this.state = "thinking";
    this.buffer.reset();
    let speech = Promise.resolve();
    let preparation = Promise.resolve();
    let speechError = null;
    let speaking = false;
    let nativeUsed = false, nativePlayback = null;
    let streamingSpeech = null, streamingText = "", streamingStartedAt = null;
    let endIntent = Promise.resolve(null);
    const active = () =>
      !signal.aborted &&
      generation === this.generation &&
      this.ws.readyState === WebSocket.OPEN;
    const enqueue = (value) => {
      if (!value.trim()) return;
      const previousPlayback = speech;
      const settings = this.store.settings();
      const profile = speechProfile(settings);
      this.mark(turn, "firstSegmentMs", Date.now() - turn.lastSpeechAt);
      // A fast source can start after a small reserve; a slow source waits for
      // the whole clause. Download is independent of paced device playback.
      // Only one TTS request and one following clause may be prefetched.
      const ready = preparation.then(async () => {
        if (!active() || speechError) return null;
        const started = Date.now();
        const connection = this;
        async function* measured() {
          for await (const bytes of streamSpeech(profile, value, signal)) {
            connection.mark(turn, "ttsFirstByteWaitMs", Date.now() - started);
            yield bytes;
          }
        }
        const audio = bufferSpeech(measured(), {
          sampleRate: profile.pcmSampleRate || 24000, signal,
        });
        audio.completion.then(() => {
          turn.timings.ttsPreparationMaxMs = Math.max(turn.timings.ttsPreparationMaxMs || 0, Date.now() - started);
        }, e => { speechError ||= e; });
        await audio.ready;
        this.mark(turn, "ttsFirstReadyMs", Date.now() - turn.startedAt);
        return audio;
      });
      // Observe failures immediately even when the preceding clause is paused.
      ready.catch(e => { speechError ||= e; });
      preparation = ready.then(audio => audio?.completion).catch(() => {}).then(() => previousPlayback);
      speech = previousPlayback
        .then(async () => {
          const audio = await ready;
          if (!audio || !active() || speechError) return;
          if (!speaking) {
            speaking = true;
            this.send({ type: "tts", state: "start" });
          }
          await this.speak(value, signal, active, turn, audio.audio, settings);
        })
        .catch((e) => {
          speechError ||= e;
        });
    };
    const segments = new SpeechSegments({ onSegment: enqueue, isActive: active });
    try {
      const asrStarted = Date.now();
      if (text == null) {
        if (live) { text = await live.finish(signal); speaker = live.speaker; }
        else {
          const transcriber = new LiveTranscriber(
            this.store.settings(),
            this.asrContext(),
          );
          transcriber.push(pcm);
          text = await transcriber.finish(signal);
          speaker = transcriber.speaker;
        }
        if (active())
          this.send({
            type: "metric",
            name: "asrMs",
            value: Date.now() - asrStarted,
          });
      }
      if (!active()) return;
      this.mark(turn, "asrMs", Date.now() - turn.startedAt);
      this.turnDetector.reset();
      if (!text.trim()) {
        this.send({ type: "tts", state: "stop" });
        this.state = "listening";
        this.startedAt = Date.now();
        return;
      }
      this.lastConversationActivity = Date.now();
      const addressed = this.mediation.active ? text.trim() : correctAssistantAddress(text, this.store.settings());
      if (this.options.device && isWakeGreeting(addressed, this.store.settings().assistant.wakeWords)) {
        // A wake phrase can also arrive through ASR while already listening.
        // Give the same greeting as local wake detection, without using these
        // few syllables to select a personal profile or starting a chat turn.
        await this.greet(); return;
      }
      turn.mediation = this.mediation.active || requestsMediation(addressed, this.store.settings().assistant.name);
      let turnEngine = this.engine, turnStore = this.store, sessionId = this.session.id;
      let mediationReply;
      if (turn.mediation) {
        // Case audio uses the ordinary ASR/TTS path, never the realtime session
        // seeded with private history. Discard old callbacks before collecting statements.
        if (remote) { this.realtime = null; remote.close(); }
        if (isFarewell(addressed, this.store.settings().assistant.name)) { this.endConversation(); return; }
        mediationReply = await this.mediation.reply(addressed, this.store.settings(), speaker, signal);
        if (!active()) return;
        if (!this.mediation.active) this.clearMediation();
        if (this.options.browser) this.send({ type: "mediation", active: this.mediation.active });
      } else if (this.gateway.people?.active() && !this.options.browser) {
        const bundle = this.gateway.people.voiceBundle(speaker);
        // Keep only the last attribution in RAM: no transcript, raw audio or
        // provider voice identifiers are needed to diagnose an unknown turn.
        this.lastSpeaker = { at: new Date().toISOString(), status: bundle ? "matched" : "unknown",
          ...(bundle ? { personId: bundle.person.id, name: bundle.person.name } : { reason: speaker?.reason || "no_identity_result" }),
          ...(speaker?.diagnostic ? { diagnostic: speaker.diagnostic } : {}) };
        if (!bundle) {
          if (isFarewell(addressed, this.store.settings().assistant.name)) { this.endConversation(); return; }
          turn.guest = true;
          this.lastSpeaker.responseMode = "guest";
          this.send({ type: "speaker", status: "unknown", mode: "guest" });
        } else {
          turnEngine = bundle.engine; turnStore = bundle.store;
          sessionId = this.gateway.people.voiceSession(bundle, this.session.id, this.options.device.id).id;
          this.send({ type: "speaker", status: "matched", personId: bundle.person.id, name: bundle.person.name });
        }
      }
      if (!turn.guest && !turn.mediation) {
        turn.personalStore = turnStore;
        if (turnStore === this.store) {
          this.ensureSession();
          sessionId = this.session.id;
        } else this.conversationStarted = true;
        this.saveConversation();
      }
      this.send({ type: "stt", text: addressed });
      if (isFarewell(addressed, this.store.settings().assistant.name)) {
        // End before refinement, routing, memory, chat or speech generation.
        // Cancel outstanding work and stop any audio already queued by clients.
        turn.farewell = true;
        if (!turnStore.closed && turnStore.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) {
          const message = turnStore.message(sessionId, "user", addressed, {
            rawText: text,
            metadata: { voiceCommand: "farewell" },
          });
          if (this.options.browser) this.send({ type: "user", message });
        }
        this.endConversation();
        return;
      }
      // Start independently of replying and TTS, so normal first audio does not
      // wait for this short classification. Guest input stays stateless.
      if (!turn.mediation) endIntent = conversationEndIntent(this.store.settings(), addressed, signal);
      const visual = turn.guest || turn.mediation ? null : await this.requestVision(turn, signal);
      if (!active()) return;
      const speechSettings = this.store.settings();
      const useStreamingTts = speechSettings.input.ttsProvider === "volcengine" && !remoteTurn;
      let streamingProfile = null;
      const startStreamingSpeech = () => {
        streamingSpeech = this.streamingTts.session(signal);
        const connection = this;
        async function* measured() {
          for await (const bytes of streamingSpeech.audio) {
            if (streamingStartedAt != null) connection.mark(turn, "ttsFirstByteWaitMs", Date.now() - streamingStartedAt);
            yield bytes;
          }
          await streamingSpeech.completion;
        }
        const audio = bufferSpeech(measured(), { sampleRate: streamingProfile.pcmSampleRate || 24000, signal, continuous: true });
        speech = (async () => {
          await audio.ready;
          if (!active()) return;
          this.mark(turn, "ttsFirstReadyMs", Date.now() - turn.startedAt);
          speaking = true;
          this.send({ type: "tts", state: "start" });
          await this.speak(() => streamingText, signal, active, turn, audio.audio, speechSettings);
          await audio.completion;
        })().catch(error => {
          speechError ||= error;
          // A failed consumer must release its upstream session immediately;
          // otherwise the next turn can remain blocked by unfinished synthesis.
          streamingSpeech.cancel();
        });
      };
      if (useStreamingTts) {
        streamingProfile = speechProfile(speechSettings);
        const key = JSON.stringify(streamingProfile);
        if (!this.streamingTts || this.streamingTtsKey !== key) {
          this.streamingTts?.close();
          this.streamingTts = new VolcengineTts(streamingProfile);
          this.streamingTtsKey = key;
        }
        // Warm the socket ahead of time, but start the synthesis session only
        // when text arrives so slow search/vision/tool turns cannot hit the 20s idle timeout.
        void this.streamingTts.open?.().catch(() => {});
      }
      const emit = (event) => {
        if (["done", "interrupted"].includes(event.type) && event.message) {
          turn.messageId = event.message.id;
          this.savePlayback(turn);
        }
        if (!active()) return;
        if (event.type === "audio") {
          if (!speaking) { speaking = true; this.send({ type: "tts", state: "start" }); }
          nativePlayback ||= new StreamingPlayback(this, turn, signal, active);
          return nativePlayback.push(event.audio);
        }
        if (event.type === "audio_end") return nativePlayback?.finish(remoteTurn.text);
        if (this.options.browser) this.send(event);
        if (event.type === "delta") {
          this.mark(turn, "firstTextMs", Date.now() - turn.lastSpeechAt);
          if (!nativeUsed) {
            if (!turn.mediation) remote?.cancel(remoteTurn);
            if (useStreamingTts && !streamingSpeech && !speechError && event.text.trim()) {
              try { startStreamingSpeech(); } catch (error) { speechError ||= error; }
            }
            if (streamingSpeech) {
              streamingText += event.text;
              streamingStartedAt ??= Date.now();
              this.mark(turn, "firstSegmentMs", Date.now() - turn.lastSpeechAt);
              streamingSpeech.write(event.text);
            } else if (!useStreamingTts) segments.push(event.text);
          }
        }
      };
      let result;
      if (turn.mediation) {
        emit({ type: "delta", text: mediationReply });
        result = { farewell: false };
      } else result = turn.guest
        ? await guestReply(this.store.settings(), addressed, signal, emit)
        : await turnEngine.run({
        sessionId,
        speaker: this.options.browser ? { method: "manual", personId: this.options.personId } : speaker,
        text,
        source: this.options.browser ? "browser-voice" : this.options.device.id,
        outputMode: "voice",
        volumeControl: this.options.device ? (operation, controlSignal) => controlSpeaker(this, operation, controlSignal) : undefined,
        route: this.options.browser ? this.options.route : this.config.route,
        signal,
        visual,
        rawAudio: pcm ? wav(pcm) : null,
        realtime: remoteTurn && remote ? {
          model: remote.profile.model,
          cancel: () => { remote.cancel(remoteTurn); if (active()) this.send({ type: "voice_mode", mode: "cascade", reason: "本轮使用现有场景模型与确认流程" }); },
          stream: (...args) => { nativeUsed = true; return remote.stream(remoteTurn, ...args); },
        } : undefined,
        emit,
      });
      if (streamingSpeech) void streamingSpeech.finish().catch(error => { speechError ||= error; });
      else segments.finish();
      turn.farewell = (await endIntent) === true || result.farewell;
      await speech;
      turn.generated = true;
      this.savePlayback(turn);
      if (active() && turn.pacer) await this.paceOutput(turn, signal, true);
      if (speechError && active()) {
        turn.interrupted = true;
        this.savePlayback(turn);
        this.error(
          new Error(turn.mediation ? "评理语音播放失败，请检查合成服务后重听。" : "文字已生成，但语音播放失败：" + speechError.message),
        );
      }
      if (active()) {
        this.send({ type: "tts", state: "stop", ...(speechError ? { interrupted: true } : {}) });
        if (turn.mediation && this.options.browser) this.send({ type: "done", mediation: true });
        if (speechError || !turn.acknowledged || turn.segments.every(s => s.finished && s.playedMs >= s.durationMs))
          this.state = turn.farewell ? "idle" : "listening";
        this.startedAt = Date.now();
        this.lastConversationActivity = this.startedAt;
        this.saveConversation();
        if (turn.farewell) {
          this.endConversation();
        }
      }
    } catch (e) {
      streamingSpeech?.cancel();
      turn.farewell ||= (await endIntent) === true;
      if (active()) {
        // Cancel queued and in-flight audio before returning to listening.
        // Otherwise a slow synthesis can start playing after the error stop.
        control.abort();
        await speech;
        if (
          generation === this.generation &&
          this.ws.readyState === WebSocket.OPEN
        ) {
          this.error(turn.mediation || this.mediation.active ? new Error("评理语音服务暂不可用，请重试。") : e);
          this.send({ type: "tts", state: "stop", interrupted: true });
          if (turn.farewell) this.endConversation();
          else this.state = "listening";
          this.startedAt = Date.now();
        }
      }
    } finally {
      segments.close();
      live?.close();
      if (!turn.guest && !turn.mediation && remoteTurn && remote && !this.store.closed) {
        // Cloud context must follow what was actually heard. Health details and
        // memory/settings operation transcripts are never seeded as chat history.
        turn.remoteContext = { remote, remoteTurn, text };
        this.syncRealtimeContext(turn);
      }
    }
  }
  async requestVision(turn, signal) {
    if (!this.visionSource || this.call.paused) return null;
    return await new Promise(resolve => {
      let timer;
      const done = value => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (this.pendingVision?.turnId === turn.id) this.pendingVision = null;
        resolve(value);
      };
      const abort = () => done(null);
      this.pendingVision = { turnId: turn.id, resolve: done };
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => { this.send({ type: "vision_status", message: "本轮没有收到新画面，按语音内容回答" }); done(null); }, 1800);
      this.send({ type: "vision_request", turn_id: turn.id });
      if (signal.aborted) abort();
    });
  }
  outputVolume(settings = this.store.settings()) {
    const gain = this.config.volume * (isNight(settings) ? settings.assistant.night.volume : 1);
    // Lip-sync generation needs the original signal. Apply listening preferences
    // after the avatar returns its synchronized media, not to its driving PCM.
    return this.options.browser && this.features?.avatar_audio === true
      ? { pcmGain: 1, playbackGain: gain }
      : { pcmGain: gain };
  }
  async speak(text, signal, active, turn = this.turns.get(this.call.turnId), source = null, settings = this.store.settings()) {
    const currentText = () => typeof text === "function" ? text() : text;
    const segment = { id: turn?.segments.length || 0, text: currentText(), durationMs: 0, playedMs: 0, finished: false };
    turn?.segments.push(segment);
    const profile = speechProfile(settings);
    const converter = new PcmResampler(profile.pcmSampleRate || 24000);
    const { pcmGain: gain, playbackGain } = this.outputVolume(settings);
    let pending = Buffer.alloc(0), first = true;
    const sendFrames = async (bytes, final = false) => {
      pending = pending.length ? (bytes.length ? Buffer.concat([pending, bytes]) : pending) : bytes;
      while (pending.length >= 640 || (final && pending.length)) {
        const pacer = await this.paceOutput(turn, signal);
        if (!active()) return;
        if (this.call.holdingPlayback) continue;
        const frame = Buffer.alloc(640);
        pending.copy(frame, 0, 0, 640);
        pending = pending.subarray(Math.min(640, pending.length));
        if (gain !== 1) for (let i = 0; i < frame.length; i += 2)
          frame.writeInt16LE(Math.round(frame.readInt16LE(i) * gain), i);
        if (first) {
          first = false;
          this.state = "speaking";
          this.mark(turn, "firstAudioMs", Date.now() - (turn?.lastSpeechAt || Date.now()));
          if (turn?.wake) turn.wake.firstAudioSentMs = Date.now() - turn.startedAt;
          this.send({ type: "tts", state: "sentence_start", text: currentText(), segment_id: segment.id, turn_id: turn?.id ?? this.call.turnId,
            ...(playbackGain != null ? { playback_gain: playbackGain } : {}) });
        }
        segment.text = currentText();
        segment.durationMs += 20;
        if ((this.ws.readyState ?? WebSocket.OPEN) !== WebSocket.OPEN) return;
        const data = this.options.browser ? frame : this.encoder.encode(frame, 320);
        const packet = packAudio(data, this.version);
        this.ws.send(packet);
        if (turn) {
          turn.txPackets = (turn.txPackets || 0) + 1;
          turn.txOpusBytes = (turn.txOpusBytes || 0) + data.length;
          turn.txPcmBytes = (turn.txPcmBytes || 0) + frame.length;
        }
        pacer.sent();
        this.recordAudioSent(turn, pacer);
      }
    };
    for await (const bytes of source || streamSpeech(profile, currentText(), signal)) {
      if (!active()) return;
      await sendFrames(converter.push(bytes));
    }
    await sendFrames(converter.push(Buffer.alloc(0), true), true);
    if (!active()) return;
    segment.text = currentText();
    segment.finished = true;
    this.send({ type: "tts", state: "sentence_end", text: segment.text, segment_id: segment.id, duration_ms: segment.durationMs, turn_id: turn?.id ?? this.call.turnId });
  }
  async greet() {
    this.abort();
    this.inputAudio = null;
    this.lastConversationActivity = Date.now();
    this.state = "thinking";
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const generation = this.generation;
    const turn = this.startTurn(Date.now());
    const settings = this.store.settings();
    const prepared = this.gateway.greetingAudio?.source(settings, signal);
    turn.wake = this.lastWake = { receivedAt: new Date(turn.startedAt).toISOString(),
      cacheHit: prepared?.cacheHit ?? false, firstAudioSentMs: null };
    this.greetingGeneration = generation;
    this.send({ type: "tts", state: "start" });
    let greetError = null;
    try {
      await this.speak(
        settings.assistant.greeting,
        signal,
        () => !signal.aborted && generation === this.generation && this.ws.readyState === WebSocket.OPEN,
        turn,
        prepared?.audio,
        settings,
      );
      if (!signal.aborted && turn.pacer) await this.paceOutput(turn, signal, true);
    } catch (e) {
      greetError = e;
      if (!signal.aborted) this.error(e);
    }
    if (this.greetingGeneration === generation) this.greetingGeneration = null;
    if (!signal.aborted && generation === this.generation && this.ws.readyState === WebSocket.OPEN) {
      if (greetError) {
        turn.interrupted = true;
        turn.wake.interrupted = true;
      } else {
        turn.generated = true;
        turn.wake.completed = true;
      }
      this.send({ type: "tts", state: "stop", ...(greetError ? { interrupted: true } : {}) });
      if (greetError || !turn.acknowledged || turn.segments.every(s => s.finished && s.playedMs >= s.durationMs)) this.state = "listening";
      this.startedAt = Date.now();
      this.lastConversationActivity = this.startedAt;
      this.saveConversation();
      if (this.store.settings().input.voiceMode === "realtime" && !this.standby) await this.startRealtime();
    }
  }
  setSilentTest(enabled, { persist = false } = {}) {
    if (this.ws.readyState !== WebSocket.OPEN) throw new Error("设备未连接");
    this.send({
      type: "anger_guard",
      action: "silent_test",
      enabled: Boolean(enabled),
      persist: Boolean(persist),
    });
    return { requested: true, enabled: Boolean(enabled), persist: Boolean(persist) };
  }
  setAmbientMonitoring(enabled) {
    if (this.ws.readyState !== WebSocket.OPEN) throw new Error("设备未连接");
    this.send({
      type: "anger_guard",
      action: "ambient",
      enabled: Boolean(enabled),
    });
    return { requested: true, enabled: Boolean(enabled) };
  }
  async deliverAngerReminder(event) {
    if (this.ws.readyState !== WebSocket.OPEN || this.standby) return;
    const settings = this.store.settings();
    const agConfig = resolveAngerGuardConfig(settings);
    if (!agConfig.enabled) return;
    const silentDryRun = Boolean(agConfig.silentTest || this.silentTestState.speakerMuted);
    this.abort();
    this.state = "thinking";
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const generation = this.generation;
    const turn = this.startTurn(Date.now());
    turn.angerGuard = true;
    turn.silentTest = silentDryRun;
    const deliveryStartedAt = Date.now();
    const active = () =>
      !signal.aborted &&
      generation === this.generation &&
      this.ws.readyState === WebSocket.OPEN;

    // Gentle visual/emotion cue for ESP32 screen/LED and browser UI.
    this.send({ type: "llm", emotion: "relaxed", text: event.text });
    this.send({ type: "alert", status: "降温小提醒", message: event.text, emotion: "relaxed" });
    this.send({
      type: "anger_guard",
      state: "triggered",
      text: event.text,
      confidence: event.confidence,
      reason: event.reason,
      category: event.category,
      cooldown_until: event.cooldownUntil,
      cooldown_seconds: event.cooldownSeconds,
      silent_test: silentDryRun,
    });
    if (!this.store.closed) {
      try {
        this.store.event("anger_guard_triggered", {
          deviceId: this.options.device?.id || "browser-voice",
          confidence: event.confidence,
          category: event.category,
          source: event.source,
          silentTest: silentDryRun,
        });
      } catch {
        // Ignore transient event log errors during shutdown.
      }
    }

    const profile = speechProfile(settings);
    const hasTts = settings.input.ttsProvider === "volcengine"
      ? Boolean(profile.model && profile.voice && profile.apiKey)
      : Boolean(profile.baseUrl && profile.model);
    if (!hasTts && !silentDryRun) {
      if (active()) {
        turn.generated = true;
        this.state = "listening";
        this.startedAt = Date.now();
      }
      return;
    }

    let reminderError = null;
    this.send({ type: "tts", state: "start", ...(silentDryRun ? { silent_test: true } : {}) });
    try {
      if (hasTts) {
        const audio = bufferSpeech(streamSpeech(profile, event.text, signal), {
          sampleRate: profile.pcmSampleRate || 24000,
          signal,
        });
        await audio.ready;
        if (!active()) return;
        await this.speak(event.text, signal, active, turn, audio.audio, settings);
        await audio.completion;
      } else {
        // Silent Test / Dry-Run Audio: synthesize deterministic PCM locally so the full
        // resampler -> Opus encoder -> AudioPacer -> WebSocket -> ESP32 decoder path runs
        // end-to-end without cloud TTS or physical speaker output.
        const dryRun = synthesizeDryRunReminderPcm(event.text, profile.pcmSampleRate || 24000);
        const dryRunStream = (async function* () {
          const chunkBytes = 1920; // 40 ms @ 24 kHz 16-bit mono
          for (let off = 0; off < dryRun.pcm.length; off += chunkBytes) {
            if (signal.aborted) return;
            yield dryRun.pcm.subarray(off, Math.min(dryRun.pcm.length, off + chunkBytes));
          }
        })();
        await this.speak(event.text, signal, active, turn, dryRunStream, settings);
      }
      if (active() && turn.pacer) await this.paceOutput(turn, signal, true);
    } catch (e) {
      reminderError = e;
      if (!signal.aborted && active()) this.error(e);
    }
    if (active()) {
      if (reminderError) turn.interrupted = true;
      else turn.generated = true;
      this.lastAngerDelivery = {
        at: new Date().toISOString(),
        text: event.text,
        silentTest: silentDryRun,
        source: hasTts ? "tts" : "dry_run_pcm",
        txPackets: turn.txPackets || 0,
        txOpusBytes: turn.txOpusBytes || 0,
        txPcmBytes: turn.txPcmBytes || 0,
        txDurationMs: (turn.txPackets || 0) * 20,
        elapsedMs: Date.now() - deliveryStartedAt,
        interrupted: Boolean(reminderError),
      };
      this.send({ type: "tts", state: "stop", ...(reminderError ? { interrupted: true } : {}), ...(silentDryRun ? { silent_test: true } : {}) });
      this.gateway.onAngerGuardUpdate?.(this, { type: "anger_delivery", delivery: this.lastAngerDelivery });
      if (reminderError || !turn.acknowledged || turn.segments.every(s => s.finished && s.playedMs >= s.durationMs)) {
        this.state = "listening";
      }
      this.startedAt = Date.now();
    }
  }
  rpc(method, params, signal) {
    const id = ++this.rpcId;
    return new Promise((resolve, reject) => {
      let timer;
      const done = (fn) => (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        fn(value);
      };
      timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        done(reject)(new Error("设备响应超时"));
      }, 10000);
      timer.unref?.();
      const abort = () => {
        this.pendingRpc.delete(id);
        done(reject)(new Error("设备操作已取消"));
      };
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      this.pendingRpc.set(id, { resolve: done(resolve), reject: done(reject) });
      this.send({
        type: "mcp",
        payload: { jsonrpc: "2.0", id, method, params },
      });
    });
  }
  async discover() {
    try {
      await this.rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "douli", version: "0.1.0" },
      });
      this.send({
        type: "mcp",
        payload: { jsonrpc: "2.0", method: "notifications/initialized" },
      });
      const tools = new Map(),
        seen = new Set();
      let cursor;
      do {
        const page = await this.rpc("tools/list", cursor ? { cursor } : {});
        if (!Array.isArray(page?.tools))
          throw new Error("Invalid device tools");
        for (const tool of page.tools)
          if (typeof tool.name === "string") tools.set(tool.name, tool);
        cursor = page.nextCursor;
        if (cursor) {
          if (seen.has(cursor) || tools.size > 256 || seen.size >= 32)
            throw new Error("Device tool pagination limit");
          seen.add(cursor);
        }
      } while (cursor);
      this.tools = [...tools.values()];
    } catch {
      this.error(new Error("设备已连接，但工具发现尚未完成"));
    }
  }
}
