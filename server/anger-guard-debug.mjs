import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  AngerGuard,
  DEFAULT_ANGER_PROMPTS,
  SENSITIVITY_PRESETS,
  resolveAngerGuardConfig,
  rmsToDbfs,
  synthesizeDryRunReminderPcm,
} from "./anger-guard.mjs";
import {
  defaults,
  isQuietHours,
  mergeSettings,
  validateSettings,
} from "./config.mjs";
import { rms, wav } from "./audio.mjs";
import { speechProfile, synthesize } from "./providers.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = join(__dirname, "anger-debug-ui.html");
let cachedUiHtml = null;

export function getAngerDebugUiHtml() {
  if (!cachedUiHtml || process.env.DOULI_ANGER_DEBUG_RELOAD === "1") {
    cachedUiHtml = readFileSync(UI_HTML_PATH, "utf8");
  }
  return cachedUiHtml;
}

export const ANGER_DEBUG_SCENARIOS = [
  {
    id: "normal",
    name: "正常轻声对话",
    badge: "本地初筛丢弃",
    tone: "calm",
    description: "持续 4.2s 正常音量交谈（约 -32 dBFS），低于能量阈值，直接丢弃且 0 次上游调用。",
  },
  {
    id: "shout",
    name: "单次喊吃饭大嗓门防抖",
    badge: "二次确认拦截",
    tone: "warn",
    description: "先模拟 1.2s 短促「吃饭啦！」（被持续时长拦下），再模拟 1 次持续大嗓门，停在 1/N 待确认不误报。",
  },
  {
    id: "tv_laughter",
    name: "电视笑声误报",
    badge: "语义双重过滤",
    tone: "info",
    description: "模拟高音量家庭大笑与电视吵架声通过初筛，被情绪+语义判定识别为 laughter/media 并过滤。",
  },
  {
    id: "consecutive_anger",
    name: "连续发火触发温和提醒",
    badge: "确认触发 + 冷却",
    tone: "danger",
    description: "连续发送高能量且高置信度的发火争执片段，满足滑动窗二次确认后播报温和提醒并进入冷却。",
  },
  {
    id: "cooldown_silent",
    name: "冷却期内复发静默",
    badge: "冷却静默保护",
    tone: "muted",
    description: "若未在冷却则先触发进入冷却期，随后再次输入高能量发火片段，验证冷却期静默且 0 上游调用。",
  },
];

// Synthesize speech-like modulated 16 kHz mono 16-bit PCM frames (20 ms = 640 bytes each)
// scaled to achieve approximately the requested target RMS.
export function synthesizePcmFrames(durationMs, targetRms) {
  const clampedDuration = Math.max(100, Math.min(12000, Math.round(Number(durationMs) || 3500)));
  const clampedRms = Math.max(0, Math.min(0.65, Number(targetRms) || 0));
  const totalSamples = Math.round((clampedDuration / 1000) * 16000);
  const floats = new Float32Array(totalSamples);
  let sumSq = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / 16000;
    const envelope = 0.78 + 0.22 * Math.sin(2 * Math.PI * 4.5 * t);
    const wave =
      0.75 * Math.sin(2 * Math.PI * 220 * t) +
      0.2 * Math.sin(2 * Math.PI * 440 * t) +
      0.05 * Math.sin(2 * Math.PI * 880 * t);
    const sample = wave * envelope;
    floats[i] = sample;
    sumSq += sample * sample;
  }
  const baseRms = Math.sqrt(sumSq / Math.max(1, totalSamples)) || 1;
  const gain = (clampedRms / baseRms) * 32767;
  const pcm = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i++) {
    const v = Math.max(-32767, Math.min(32767, Math.round(floats[i] * gain)));
    pcm.writeInt16LE(v, i * 2);
  }
  const frames = [];
  for (let offset = 0; offset + 640 <= pcm.length; offset += 640) {
    frames.push(pcm.subarray(offset, offset + 640));
  }
  return frames;
}

export function inferHeuristicClassification(text, confidence = 0.86, mode = "asr_llm") {
  const trimmed = String(text || "").trim();
  const conf = Math.max(0, Math.min(1, Number.isFinite(Number(confidence)) ? Number(confidence) : 0.86));
  if (!trimmed) {
    return {
      is_angry: false,
      confidence: Math.min(conf, 0.2),
      category: "calm",
      reason: "未检测到明显愤怒语义",
      source: mode,
    };
  }
  if (/电视|电影|剧里|短视频|广告|台词|播放|广播|电视剧/.test(trimmed)) {
    return {
      is_angry: false,
      confidence: Math.max(0.75, conf),
      category: "media",
      reason: "识别为电视/媒体背景台词，已过滤误报",
      source: mode,
    };
  }
  if (/哈哈|笑死|好笑|逗死|开玩笑|太搞笑|嘻嘻|乐死/.test(trimmed)) {
    return {
      is_angry: false,
      confidence: Math.max(0.78, conf),
      category: "laughter",
      reason: "识别为家庭笑声或玩笑打闹，已过滤误报",
      source: mode,
    };
  }
  if (/进球|好球|加油|牛逼|赢了|冲啊|太棒了|绝杀/.test(trimmed)) {
    return {
      is_angry: false,
      confidence: Math.max(0.76, conf),
      category: "cheering",
      reason: "识别为看球或游戏欢呼呐喊，已过滤误报",
      source: mode,
    };
  }
  if (/吃饭啦|快出来|开饭|拿一下|帮我拿|关下门|外卖到了|出门了/.test(trimmed)) {
    return {
      is_angry: false,
      confidence: Math.max(0.74, conf),
      category: "call_out",
      reason: "识别为隔屋日常大嗓门呼喊，已过滤误报",
      source: mode,
    };
  }
  if (/烦死|受够|滚|闭嘴|说了多少遍|八百遍|气死|蠢|疯了|别说了|吵什么|干什么吃的|有完没完|别惹我|你到底|怎么又/.test(trimmed)) {
    return {
      is_angry: true,
      confidence: conf,
      category: "anger",
      reason: "高能量语音伴随明显指责或发火语义",
      source: mode,
    };
  }
  return {
    is_angry: false,
    confidence: Math.min(conf, 0.35),
    category: "calm",
    reason: "语义平和，未构成家庭发火冲突",
    source: mode,
  };
}

function maskAngerGuardConfig(ag) {
  return {
    ...structuredClone(ag),
    hasClassifierApiKey: Boolean(ag.classifierApiKey),
    classifierApiKey: "",
  };
}

function parseSimulatedClock(baseNowMs, simulatedTime) {
  if (!simulatedTime || !/^([01]\d|2[0-3]):[0-5]\d$/.test(simulatedTime)) {
    return baseNowMs;
  }
  const [hours, minutes] = simulatedTime.split(":").map(Number);
  const d = new Date(baseNowMs);
  d.setHours(hours, minutes, d.getSeconds(), d.getMilliseconds());
  return d.getTime();
}

export class AngerGuardDebugController {
  constructor({
    store = null,
    gateway = null,
    initialEnabled = false,
    now = () => Date.now(),
    maxHistory = 60,
    maxEnergyPoints = 48,
  } = {}) {
    this.store = store;
    this.gateway = gateway;
    this.baseNow = now;
    this.clockOffsetMs = 0;
    this.simulatedTime = null; // Optional "HH:mm" override for testing overnight quiet hours
    this.maxHistory = maxHistory;
    this.maxEnergyPoints = maxEnergyPoints;
    this.standalone = !store;

    this.settings = mergeSettings(defaults, {
      angerGuard: {
        enabled: initialEnabled,
      },
    });

    this.history = [];
    this.energyHistory = [];
    this.listeners = new Set();
    this.pendingClassifierResult = null;
    this.classifyCalls = 0;
    this.screenedOutCount = 0;
    this.filteredCount = 0;
    this.lastScenario = null;
    this.lastReminder = null;
    this.hardwareReceipts = [];

    if (this.gateway) {
      const prevHook = this.gateway.onAngerGuardUpdate;
      this.gateway.onAngerGuardUpdate = (connection, update) => {
        prevHook?.(connection, update);
        this.handleGatewayUpdate(connection, update);
      };
    }

    this.telemetry = {
      currentRms: 0,
      currentDb: -120,
      peakRms: 0,
      peakDb: -120,
      voiced: false,
      loud: false,
      sustainProgressMs: 0,
      sustainTargetMs: SENSITIVITY_PRESETS.medium.sustainMs,
      sustainRatio: 0,
      rmsThreshold: SENSITIVITY_PRESETS.medium.rmsThreshold,
      updatedAt: new Date(this.now()).toISOString(),
    };

    this.guard = new AngerGuard({
      getSettings: () => this.getFullSettings(),
      now: () => this.now(),
      classify: async (_candidate, settings) => {
        this.classifyCalls++;
        const config = resolveAngerGuardConfig(settings);
        if (this.pendingClassifierResult) {
          const next = this.pendingClassifierResult;
          this.pendingClassifierResult = null;
          return {
            ...next,
            source: next.source || config.classifier,
          };
        }
        return {
          is_angry: false,
          confidence: 0.15,
          category: "calm",
          reason: "模拟判定默认平静",
          source: config.classifier,
        };
      },
      onTrigger: (event) => {
        this.lastReminder = {
          text: event.text,
          at: event.at,
          confidence: event.confidence,
          category: event.category,
          reason: event.reason,
          mode: event.source,
          cooldownSeconds: event.cooldownSeconds,
        };
      },
      onDecision: (decision) => {
        if (decision.outcome === "filtered") this.filteredCount++;
      },
    });

    // Periodic 1s tick to keep cooldown countdown & sliding window expiry live over SSE.
    this.ticker = setInterval(() => {
      if (this.listeners.size === 0) return;
      const snap = this.guard.snapshot();
      if (snap.cooldownRemainingMs > 0 || snap.pendingHits > 0) {
        this.broadcast("state", this.getState());
      }
    }, 1000);
    this.ticker.unref();
  }

  close() {
    clearInterval(this.ticker);
    this.guard.close();
    this.listeners.clear();
  }

  now() {
    const raw = this.baseNow() + this.clockOffsetMs;
    return this.simulatedTime ? parseSimulatedClock(raw, this.simulatedTime) : raw;
  }

  getFullSettings() {
    return this.store ? this.store.settings() : this.settings;
  }

  getPublicAngerGuardConfig() {
    return maskAngerGuardConfig(this.getFullSettings().angerGuard);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  broadcast(type, payload) {
    for (const listener of this.listeners) {
      try {
        listener({ type, payload });
      } catch {
        // Ignore broken subscriber callbacks.
      }
    }
  }

  recordHistory(entry) {
    const item = {
      id: randomUUID(),
      at: new Date(this.now()).toISOString(),
      ...entry,
    };
    this.history.unshift(item);
    if (this.history.length > this.maxHistory) {
      this.history.length = this.maxHistory;
    }
    this.broadcast("event", item);
    return item;
  }

  pushEnergyPoint(level, voiced, loud, threshold) {
    const point = {
      at: this.now(),
      rms: Math.round(level * 10000) / 10000,
      db: rmsToDbfs(level),
      voiced: Boolean(voiced),
      loud: Boolean(loud),
      threshold,
    };
    this.energyHistory.push(point);
    if (this.energyHistory.length > this.maxEnergyPoints) {
      this.energyHistory.shift();
    }
  }

  updateConfig(body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("无效的配置参数");
    }
    const patch = body.angerGuard && typeof body.angerGuard === "object"
      ? structuredClone(body.angerGuard)
      : structuredClone(body);

    const hasSimulatedTime = Object.hasOwn(body, "simulatedTime");
    const nextSimulatedTime = hasSimulatedTime ? body.simulatedTime : undefined;
    delete patch.simulatedTime;
    delete patch.hasClassifierApiKey;

    if (nextSimulatedTime !== undefined) {
      if (nextSimulatedTime === null || nextSimulatedTime === "") {
        this.simulatedTime = null;
      } else if (typeof nextSimulatedTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(nextSimulatedTime)) {
        this.simulatedTime = nextSimulatedTime;
      } else {
        throw new Error("模拟时间格式应为 HH:mm，或留空恢复实时时钟");
      }
    }

    const current = this.getFullSettings();
    if (!patch.classifierApiKey) {
      delete patch.classifierApiKey;
    }

    // Only validate & persist angerGuard keys if any were supplied.
    const angerPatchKeys = Object.keys(patch).filter((k) => k in defaults.angerGuard);
    if (angerPatchKeys.length > 0) {
      const sanitizedPatch = Object.fromEntries(angerPatchKeys.map((k) => [k, patch[k]]));
      const nextSettings = validateSettings(mergeSettings(current, { angerGuard: sanitizedPatch }));
      if (this.store) {
        this.store.saveSettings(nextSettings);
        this.gateway?.refreshSettings();
      } else {
        this.settings = nextSettings;
      }
      this.guard.refresh();
    }

    const resolved = resolveAngerGuardConfig(this.getFullSettings());
    this.telemetry.rmsThreshold = resolved.rmsThreshold;
    this.telemetry.sustainTargetMs = resolved.sustainMs;

    const state = this.getState();
    this.broadcast("state", state);
    return state;
  }

  reset({ action = "reset", clearHistory = false } = {}) {
    if (action === "clear_cooldown") {
      this.guard.cooldownUntil = 0;
      this.recordHistory({
        type: "control",
        label: "手动结束冷却期",
        outcome: "monitoring",
        is_angry: false,
        confidence: 0,
        category: "other",
        mode: "debug",
        reason: "已手动清除冷却倒计时，恢复实时监测",
      });
    } else if (action === "reset_defaults") {
      const base = mergeSettings(this.getFullSettings(), {
        angerGuard: {
          ...structuredClone(defaults.angerGuard),
          enabled: this.standalone ? true : this.getFullSettings().angerGuard.enabled,
        },
      });
      const validated = validateSettings(base);
      if (this.store) {
        this.store.saveSettings(validated);
        this.gateway?.refreshSettings();
      } else {
        this.settings = validated;
      }
      this.simulatedTime = null;
      this.guard.reset();
      this.guard.refresh();
      this.recordHistory({
        type: "control",
        label: "恢复默认参数与话术",
        outcome: "monitoring",
        is_angry: false,
        confidence: 0,
        category: "other",
        mode: "debug",
        reason: "已恢复情绪守护默认灵敏度、防抖、冷却及 5 条温和话术",
      });
    } else {
      this.guard.reset();
      this.clockOffsetMs = 0;
      this.lastReminder = null;
      this.telemetry.currentRms = 0;
      this.telemetry.currentDb = -120;
      this.telemetry.peakRms = 0;
      this.telemetry.peakDb = -120;
      this.telemetry.voiced = false;
      this.telemetry.loud = false;
      this.telemetry.sustainProgressMs = 0;
      this.telemetry.sustainRatio = 0;
      this.telemetry.updatedAt = new Date(this.now()).toISOString();
      if (clearHistory) {
        this.history = [];
        this.energyHistory = [];
        this.classifyCalls = 0;
        this.screenedOutCount = 0;
        this.filteredCount = 0;
        this.guard.triggerCount = 0;
        this.guard.lastTriggeredAt = null;
        this.guard.lastCheck = null;
      }
    }
    const state = this.getState();
    this.broadcast("state", state);
    return state;
  }

  async feedBurst({
    label = "自定义片段",
    scenarioId = null,
    text = "",
    targetRms = 0.16,
    durationMs = 3600,
    voiced = true,
    classifierResult = null,
    mode = null,
    gapAfterMs = 0,
  }) {
    const config = resolveAngerGuardConfig(this.getFullSettings());
    const effectiveMode = mode || config.classifier;
    const frames = synthesizePcmFrames(durationMs, targetRms);
    const beforeCalls = this.classifyCalls;

    let lastAction = "screened_out";
    let pendingPromise = null;
    let peakLevel = 0;
    let avgSum = 0;
    let maxHighEnergyMs = 0;
    let blockedCooldownMs = 0;

    if (classifierResult) {
      this.pendingClassifierResult = {
        ...classifierResult,
        source: classifierResult.source || effectiveMode,
      };
    }

    const sampleStride = Math.max(1, Math.floor(frames.length / 8));
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const level = rms(frame);
      peakLevel = Math.max(peakLevel, level);
      avgSum += level;
      this.clockOffsetMs += 20;

      const step = this.guard.pushFrame(frame, { voiced, level });
      lastAction = step.action;
      if (step.cooldownRemainingMs) blockedCooldownMs = step.cooldownRemainingMs;

      const curHighMs = step.action === "evaluating"
        ? (step.candidate?.highEnergyMs ?? config.sustainMs)
        : this.guard.screener.highEnergyMs;
      maxHighEnergyMs = Math.max(maxHighEnergyMs, curHighMs);

      if (i % sampleStride === 0 || i === frames.length - 1) {
        const isLoud = Boolean(voiced) && level >= config.rmsThreshold;
        this.pushEnergyPoint(level, voiced, isLoud, config.rmsThreshold);
      }

      if (step.promise) {
        pendingPromise = step.promise;
        break;
      }
    }

    // Clear unused scripted classifier payload if pre-screener discarded or guard blocked it.
    if (!pendingPromise) {
      this.pendingClassifierResult = null;
    }

    const avgRms = frames.length ? avgSum / frames.length : targetRms;
    const isLoud = Boolean(voiced) && avgRms >= config.rmsThreshold;
    this.telemetry = {
      currentRms: Math.round(avgRms * 10000) / 10000,
      currentDb: rmsToDbfs(avgRms),
      peakRms: Math.round(peakLevel * 10000) / 10000,
      peakDb: rmsToDbfs(peakLevel),
      voiced: Boolean(voiced),
      loud: isLoud,
      sustainProgressMs: Math.round(Math.min(config.sustainMs, maxHighEnergyMs)),
      sustainTargetMs: config.sustainMs,
      sustainRatio: Math.round(Math.min(1, maxHighEnergyMs / Math.max(1, config.sustainMs)) * 1000) / 1000,
      rmsThreshold: config.rmsThreshold,
      updatedAt: new Date(this.now()).toISOString(),
    };

    let decision = null;
    if (pendingPromise) {
      decision = await pendingPromise;
    }

    if (gapAfterMs > 0) {
      // Feed quiet gap frames or advance clock so the screener resets cleanly between bursts.
      const gapFrames = synthesizePcmFrames(Math.min(gapAfterMs, 800), 0);
      for (const gf of gapFrames) {
        this.clockOffsetMs += 20;
        this.guard.pushFrame(gf, { voiced: false, level: 0 });
      }
      if (gapAfterMs > 800) this.clockOffsetMs += gapAfterMs - 800;
    }

    const callsUsed = this.classifyCalls - beforeCalls;
    const snap = this.guard.snapshot();
    let entry;

    if (decision) {
      entry = this.recordHistory({
        type: "decision",
        scenarioId,
        label,
        text: String(text || "").trim(),
        outcome: decision.outcome,
        is_angry: Boolean(decision.is_angry),
        confidence: Number(decision.confidence || 0),
        category: decision.category || "other",
        reason: decision.reason || "",
        mode: decision.source || effectiveMode,
        pendingHits: decision.pendingHits ?? snap.pendingHits,
        confirmCount: decision.confirmCount ?? snap.confirmCount,
        reminderText: decision.text || null,
        classifyCalls: callsUsed,
        acoustics: decision.acoustics || {
          avgRms: this.telemetry.currentRms,
          peakRms: this.telemetry.peakRms,
          avgDb: this.telemetry.currentDb,
          peakDb: this.telemetry.peakDb,
          durationMs: Math.round(durationMs),
          highEnergyMs: Math.round(maxHighEnergyMs),
        },
      });
    } else {
      if (lastAction === "screened_out") this.screenedOutCount++;
      const reasonMap = {
        disabled: "情绪守护总开关已关闭（0 上游调用）",
        quiet_hours: `当前处于静音免打扰时段 ${config.quietHours.start}–${config.quietHours.end}（0 上游调用）`,
        cooldown: `冷却期内保持静默，剩余 ${Math.ceil(blockedCooldownMs / 1000)} 秒（0 上游调用）`,
        busy: "已有判定任务进行中，跳过重叠片段",
        screened_out: !voiced
          ? "VAD 未检测到人声，本地初筛丢弃（0 上游调用）"
          : avgRms < config.rmsThreshold
            ? `音量 ${rmsToDbfs(avgRms)} dBFS 低于阈值 ${rmsToDbfs(config.rmsThreshold)} dBFS，本地初筛丢弃（0 上游调用）`
            : `持续高能量 ${Math.round(maxHighEnergyMs)} ms 短于阈值 ${config.sustainMs} ms，本地初筛丢弃（0 上游调用）`,
      };
      entry = this.recordHistory({
        type: lastAction === "screened_out" ? "screened_out" : "blocked",
        scenarioId,
        label,
        text: String(text || "").trim(),
        outcome: lastAction,
        is_angry: false,
        confidence: 0,
        category: "calm",
        reason: reasonMap[lastAction] || "本地拦截",
        mode: "local_vad",
        pendingHits: snap.pendingHits,
        confirmCount: snap.confirmCount,
        reminderText: null,
        classifyCalls: callsUsed,
        acoustics: {
          avgRms: this.telemetry.currentRms,
          peakRms: this.telemetry.peakRms,
          avgDb: this.telemetry.currentDb,
          peakDb: this.telemetry.peakDb,
          durationMs: Math.round(durationMs),
          highEnergyMs: Math.round(maxHighEnergyMs),
        },
      });
    }

    const state = this.getState();
    this.broadcast("state", state);
    return { entry, decision, state };
  }

  async runScenario(scenarioId) {
    const scenario = ANGER_DEBUG_SCENARIOS.find((s) => s.id === scenarioId);
    if (!scenario) {
      throw new Error(`未知场景：${scenarioId}`);
    }
    const config = resolveAngerGuardConfig(this.getFullSettings());
    const loudRms = Math.max(config.rmsThreshold * 1.9, 0.16);
    const sustainDuration = config.sustainMs + 300;
    const events = [];

    if (scenarioId === "normal") {
      const res = await this.feedBurst({
        scenarioId,
        label: "场景 · 正常轻声对话",
        text: "今天晚饭想吃点清淡的，番茄炒蛋配米饭怎么样？",
        targetRms: Math.min(0.025, config.rmsThreshold * 0.35),
        durationMs: Math.max(4200, sustainDuration),
        voiced: true,
        gapAfterMs: 700,
      });
      events.push(res.entry);
    } else if (scenarioId === "shout") {
      // Ensure fresh confirmation window if not in cooldown.
      this.guard.hits = [];
      this.guard.screener.reset();
      const brief = await this.feedBurst({
        scenarioId,
        label: "场景 · 短促喊吃饭（1.2s）",
        text: "吃饭啦！菜都要凉了！",
        targetRms: loudRms,
        durationMs: 1200,
        voiced: true,
        gapAfterMs: 800,
      });
      events.push(brief.entry);

      const sustained = await this.feedBurst({
        scenarioId,
        label: "场景 · 单次持续大嗓门",
        text: "快点过来吃饭啦，喊你半天听不见吗！",
        targetRms: loudRms,
        durationMs: sustainDuration,
        voiced: true,
        classifierResult: {
          is_angry: true,
          confidence: Math.max(config.minConfidence + 0.08, 0.86),
          category: "anger",
          reason: "单次大嗓门命中，等待滑动窗二次确认防抖",
          source: config.classifier,
        },
        gapAfterMs: 700,
      });
      events.push(sustained.entry);
    } else if (scenarioId === "tv_laughter") {
      const laugh = await this.feedBurst({
        scenarioId,
        label: "场景 · 家庭大笑误报测试",
        text: "哈哈哈哈笑死我了，这段综艺也太搞笑了吧！",
        targetRms: loudRms,
        durationMs: sustainDuration,
        voiced: true,
        classifierResult: {
          is_angry: false,
          confidence: 0.88,
          category: "laughter",
          reason: "识别为家庭大笑打闹，非真实发火，已过滤",
          source: config.classifier,
        },
        gapAfterMs: 700,
      });
      events.push(laugh.entry);

      const tv = await this.feedBurst({
        scenarioId,
        label: "场景 · 电视吵架误报测试",
        text: "（电视剧情台词）你为什么背叛我！快滚出去！",
        targetRms: loudRms,
        durationMs: sustainDuration,
        voiced: true,
        classifierResult: {
          is_angry: true,
          confidence: 0.91,
          category: "media",
          reason: "识别为电视/媒体剧情台词，强制过滤误报",
          source: config.classifier,
        },
        gapAfterMs: 700,
      });
      events.push(tv.entry);
    } else if (scenarioId === "consecutive_anger") {
      // Clear cooldown if needed so one-click demo reliably triggers full confirmation flow.
      if (this.guard.cooldownRemainingMs() > 0) {
        this.guard.cooldownUntil = 0;
      }
      this.guard.hits = [];
      this.guard.screener.reset();

      const stepsNeeded = Math.max(1, config.confirmCount);
      const sampleTexts = [
        "你怎么又把东西乱扔，我都说过八百遍了！",
        "烦死了别再找借口了，天天这样受够了！",
        "有完没完啊，大声吼什么吼！",
        "每次都这样，你到底听不听人说话！",
        "别说了，我现在火气很大！",
      ];
      for (let i = 0; i < stepsNeeded; i++) {
        const res = await this.feedBurst({
          scenarioId,
          label: `场景 · 连续发火 (${i + 1}/${stepsNeeded})`,
          text: sampleTexts[i % sampleTexts.length],
          targetRms: loudRms + i * 0.015,
          durationMs: sustainDuration,
          voiced: true,
          classifierResult: {
            is_angry: true,
            confidence: Math.min(0.97, Math.max(config.minConfidence + 0.1 + i * 0.03, 0.89)),
            category: "anger",
            reason: i + 1 < stepsNeeded ? "高强度愤怒语义，进入二次确认窗口" : "连续高置信度发火确认，触发温和提醒",
            source: config.classifier,
          },
          gapAfterMs: 1200,
        });
        events.push(res.entry);
      }
    } else if (scenarioId === "cooldown_silent") {
      // If not currently in cooldown and guard is active, first trigger once to enter cooldown.
      const snap = this.guard.snapshot();
      if (snap.state !== "cooldown" && snap.enabled && !this.guard.isQuiet()) {
        this.guard.hits = [];
        this.guard.screener.reset();
        const stepsNeeded = Math.max(1, config.confirmCount);
        for (let i = 0; i < stepsNeeded; i++) {
          const setupRes = await this.feedBurst({
            scenarioId,
            label: `场景前置 · 触发进入冷却 (${i + 1}/${stepsNeeded})`,
            text: i === 0 ? "说了多少遍了怎么还这样！" : "真是气死我了别说了！",
            targetRms: loudRms,
            durationMs: sustainDuration,
            voiced: true,
            classifierResult: {
              is_angry: true,
              confidence: 0.92,
              category: "anger",
              reason: "触发温和提醒以进入冷却期",
              source: config.classifier,
            },
            gapAfterMs: 900,
          });
          events.push(setupRes.entry);
        }
      }

      // Now push another high-energy angry burst inside cooldown.
      const duringCooldown = await this.feedBurst({
        scenarioId,
        label: "场景 · 冷却期内复发测试",
        text: "怎么还在吵，烦死了！",
        targetRms: loudRms * 1.1,
        durationMs: sustainDuration,
        voiced: true,
        classifierResult: {
          is_angry: true,
          confidence: 0.95,
          category: "anger",
          reason: "冷却期内不应调用判定器",
          source: config.classifier,
        },
        gapAfterMs: 600,
      });
      events.push(duringCooldown.entry);
    }

    this.lastScenario = {
      id: scenario.id,
      name: scenario.name,
      at: new Date(this.now()).toISOString(),
      steps: events.length,
      lastOutcome: events[events.length - 1]?.outcome || null,
    };
    const state = this.getState();
    this.broadcast("state", state);
    return { scenario, events, state };
  }

  async simulateCustom(input = {}) {
    const config = resolveAngerGuardConfig(this.getFullSettings());
    const text = String(input.text ?? "").trim().slice(0, 400);
    const targetRms = Number.isFinite(Number(input.rms))
      ? Math.max(0, Math.min(0.5, Number(input.rms)))
      : 0.16;
    const durationMs = Number.isFinite(Number(input.durationMs))
      ? Math.max(200, Math.min(10000, Math.round(Number(input.durationMs))))
      : config.sustainMs + 200;
    const confidence = Number.isFinite(Number(input.confidence))
      ? Math.max(0, Math.min(1, Number(input.confidence)))
      : 0.88;
    const voiced = input.voiced !== false;
    const mode = ["asr_llm", "multimodal", "sensevoice"].includes(input.mode)
      ? input.mode
      : config.classifier;
    const repeat = Math.max(1, Math.min(5, Number.isInteger(input.repeat) ? input.repeat : 1));

    const buildClassifierPayload = () => {
      if (input.category && input.category !== "auto") {
        const cat = String(input.category);
        const explicitAngry = typeof input.isAngry === "boolean"
          ? input.isAngry
          : cat === "anger";
        return {
          is_angry: explicitAngry,
          confidence,
          category: cat,
          reason: String(input.reason || "").trim() || `自定义测试（类别: ${cat}，文本: ${text || "无文本"}）`,
          source: mode,
        };
      }
      const inferred = inferHeuristicClassification(text, confidence, mode);
      if (typeof input.isAngry === "boolean") {
        inferred.is_angry = input.isAngry;
        if (input.isAngry && inferred.category !== "anger") inferred.category = "anger";
      }
      if (typeof input.reason === "string" && input.reason.trim()) {
        inferred.reason = input.reason.trim().slice(0, 120);
      }
      return inferred;
    };

    const events = [];
    for (let i = 0; i < repeat; i++) {
      const res = await this.feedBurst({
        scenarioId: "custom",
        label: repeat > 1 ? `自定义测试 (${i + 1}/${repeat})` : "自定义测试",
        text,
        targetRms,
        durationMs,
        voiced,
        mode,
        classifierResult: buildClassifierPayload(),
        gapAfterMs: 800,
      });
      events.push(res.entry);
    }

    const state = this.getState();
    return { events, state };
  }

  handleGatewayUpdate(connection, update) {
    if (!update) return;
    const deviceId = connection?.options?.device?.id || "browser-voice";
    if (update.type === "mic_telemetry" && update.telemetry) {
      const resolved = resolveAngerGuardConfig(this.getFullSettings());
      const t = update.telemetry;
      const loud = Boolean(t.voiced) && t.rms >= resolved.rmsThreshold;
      this.telemetry = {
        ...this.telemetry,
        currentRms: t.rms,
        currentDb: t.db,
        peakRms: Math.max(this.telemetry.peakRms || 0, t.rms),
        peakDb: rmsToDbfs(Math.max(this.telemetry.peakRms || 0, t.rms)),
        voiced: Boolean(t.voiced),
        loud,
        sustainProgressMs: Math.min(resolved.sustainMs, t.sustainProgressMs || 0),
        sustainTargetMs: resolved.sustainMs,
        sustainRatio: Math.round(Math.min(1, (t.sustainProgressMs || 0) / Math.max(1, resolved.sustainMs)) * 1000) / 1000,
        rmsThreshold: resolved.rmsThreshold,
        updatedAt: t.at || new Date(this.now()).toISOString(),
        source: deviceId,
      };
      this.pushEnergyPoint(t.rms, t.voiced, loud, resolved.rmsThreshold);
      this.broadcast("state", this.getState());
      return;
    }
    if (update.type === "silent_receipt" && update.receipt) {
      const item = {
        id: randomUUID(),
        deviceId,
        ...update.receipt,
        delivery: connection.lastAngerDelivery || null,
      };
      this.hardwareReceipts.unshift(item);
      if (this.hardwareReceipts.length > 20) this.hardwareReceipts.length = 20;
      this.recordHistory({
        type: "hardware_receipt",
        label: `ESP32 静音音频回执 (${deviceId})`,
        outcome: update.receipt.speakerMuted ? "silent_receipt" : "warning",
        is_angry: false,
        confidence: 1,
        category: "other",
        mode: "esp32_silent_test",
        reason: `收到 ${update.receipt.rxPackets} 包 Opus (${update.receipt.opusBytes} B) → 解码 ${update.receipt.pcmFrames} 帧 PCM (${update.receipt.pcmBytes} B / ${update.receipt.pcmMs} ms)，功放=${update.receipt.paEnabled ? "开" : "关"}，喇叭静音=${update.receipt.speakerMuted ? "是" : "否"}`,
      });
      this.broadcast("hardware", { type: "silent_receipt", item });
      this.broadcast("state", this.getState());
      return;
    }
    if (update.type === "anger_delivery" && update.delivery) {
      this.lastReminder = {
        text: update.delivery.text,
        at: update.delivery.at,
        confidence: connection.angerGuard?.lastCheck?.confidence ?? 0.95,
        category: connection.angerGuard?.lastCheck?.category ?? "anger",
        reason: connection.angerGuard?.lastCheck?.reason ?? "ESP32 静音链路触发提醒",
        mode: update.delivery.source,
        cooldownSeconds: resolveAngerGuardConfig(this.getFullSettings()).cooldownSeconds,
        silentTest: update.delivery.silentTest,
        txPackets: update.delivery.txPackets,
        txOpusBytes: update.delivery.txOpusBytes,
      };
      this.broadcast("state", this.getState());
      return;
    }
    this.broadcast("state", this.getState());
  }

  resolveDeviceConnection(deviceId) {
    if (!this.gateway) throw new Error("当前为独立调试模式，未挂载设备网关");
    if (deviceId) {
      const conn = this.gateway.connections.get(deviceId);
      if (!conn) throw new Error(`设备 ${deviceId} 未在线`);
      return conn;
    }
    const first = [...this.gateway.connections.values()][0];
    if (!first) throw new Error("当前没有在线的 ESP32 设备");
    return first;
  }

  controlDeviceSilentTest({ deviceId = null, enabled = true, persist = false } = {}) {
    const conn = this.resolveDeviceConnection(deviceId);
    const res = conn.setSilentTest(enabled, { persist });
    return { ok: true, deviceId: conn.options.device?.id, ...res, state: this.getState() };
  }

  controlDeviceAmbient({ deviceId = null, enabled = true } = {}) {
    const conn = this.resolveDeviceConnection(deviceId);
    const res = conn.setAmbientMonitoring(enabled);
    return { ok: true, deviceId: conn.options.device?.id, ...res, state: this.getState() };
  }

  async runHardwareSilentScenario({
    deviceId = null,
    scenario = "consecutive_anger",
    requireSilent = true,
  } = {}) {
    const conn = this.resolveDeviceConnection(deviceId);
    const resolved = resolveAngerGuardConfig(this.getFullSettings());
    if (requireSilent && (!resolved.silentTest || !conn.silentTestState?.speakerMuted)) {
      throw new Error("静音验收保护：需先确认服务端 silentTest 与 ESP32 speaker_muted 均为 true");
    }
    if (!resolved.enabled) {
      throw new Error("请先开启情绪守护总开关（angerGuard.enabled）");
    }
    if (conn.standby) {
      throw new Error("ESP32 当前处于待机状态，请先开启 ambient 环境监护后再执行硬件联动测试");
    }

    const loudRms = Math.max(resolved.rmsThreshold * 2.0, 0.18);
    const sustainDuration = resolved.sustainMs + 300;
    const prevClassify = conn.angerGuard.classify;
    const prevReceiptAt = conn.lastSilentReceipt?.at || null;
    const prevDeliveryAt = conn.lastAngerDelivery?.at || null;
    const stepResults = [];

    const pushToConnectionGuard = async (label, frames, scriptedDecision = null) => {
      conn.angerGuard.classify = async () => scriptedDecision || {
        is_angry: false,
        confidence: 0.15,
        category: "calm",
        reason: "平静对话",
        source: resolved.classifier,
      };
      let lastStep = null;
      let decision = null;
      for (const frame of frames) {
        lastStep = conn.angerGuard.pushFrame(frame, { voiced: true, level: rms(frame) });
        if (lastStep.promise) {
          decision = await lastStep.promise;
          break;
        }
      }
      stepResults.push({ label, action: lastStep?.action || "screened_out", decision });
      return { action: lastStep?.action, decision };
    };

    try {
      if (scenario === "normal") {
        await pushToConnectionGuard(
          "正常对话",
          synthesizePcmFrames(sustainDuration, Math.min(0.025, resolved.rmsThreshold * 0.35)),
        );
      } else if (scenario === "shout") {
        conn.angerGuard.hits = [];
        conn.angerGuard.screener.reset();
        await pushToConnectionGuard("短促喊话(1.2s)", synthesizePcmFrames(1200, loudRms));
        await pushToConnectionGuard("单次大嗓门(待二次确认)", synthesizePcmFrames(sustainDuration, loudRms), {
          is_angry: true,
          confidence: 0.91,
          category: "anger",
          reason: "单次大嗓门，等待二次确认防抖",
          source: resolved.classifier,
        });
      } else if (scenario === "consecutive_anger" || scenario === "full_e2e") {
        conn.angerGuard.cooldownUntil = 0;
        conn.angerGuard.hits = [];
        conn.angerGuard.screener.reset();
        const needed = Math.max(1, resolved.confirmCount);
        for (let i = 0; i < needed; i++) {
          await pushToConnectionGuard(
            `连续发火(${i + 1}/${needed})`,
            synthesizePcmFrames(sustainDuration, loudRms),
            {
              is_angry: true,
              confidence: 0.94,
              category: "anger",
              reason: i + 1 < needed ? "第1次高置信度发火命中" : "连续发火确认触发静音提醒",
              source: resolved.classifier,
            },
          );
          conn.angerGuard.screener.reset();
        }
        // Wait up to 10s for both server Opus delivery completion AND ESP32 hardware silent_receipt
        const waitStart = Date.now();
        while (Date.now() - waitStart < 10000) {
          const deliveryDone = Boolean(conn.lastAngerDelivery && conn.lastAngerDelivery.at !== prevDeliveryAt);
          const receiptDone = Boolean(
            conn.lastSilentReceipt &&
            conn.lastSilentReceipt.at !== prevReceiptAt &&
            conn.lastSilentReceipt.rxPackets > 0,
          );
          if (deliveryDone && receiptDone) break;
          await new Promise((r) => setTimeout(r, 120));
        }
        if (scenario === "full_e2e") {
          await pushToConnectionGuard("冷却期内复发静默", synthesizePcmFrames(sustainDuration, loudRms), {
            is_angry: true,
            confidence: 0.96,
            category: "anger",
            reason: "冷却期内不应调用判定器",
            source: resolved.classifier,
          });
        }
      } else if (scenario === "cooldown_silent") {
        await pushToConnectionGuard("冷却期内复发静默", synthesizePcmFrames(sustainDuration, loudRms), {
          is_angry: true,
          confidence: 0.96,
          category: "anger",
          reason: "冷却期内不应调用判定器",
          source: resolved.classifier,
        });
      } else {
        throw new Error(`未知硬件测试场景：${scenario}`);
      }
    } finally {
      conn.angerGuard.classify = prevClassify;
    }

    const state = this.getState();
    this.broadcast("state", state);
    return {
      ok: true,
      deviceId: conn.options.device?.id,
      scenario,
      steps: stepResults,
      delivery: conn.lastAngerDelivery,
      receipt: conn.lastSilentReceipt,
      silentVerified: Boolean(
        conn.lastSilentReceipt &&
        conn.lastSilentReceipt.speakerMuted === true &&
        conn.lastSilentReceipt.paEnabled === false,
      ),
      state,
    };
  }

  async previewTts(rawText) {
    const promptText = String(rawText || "").trim().slice(0, 300) || DEFAULT_ANGER_PROMPTS[0];
    const resolved = resolveAngerGuardConfig(this.getFullSettings());
    if (resolved.silentTest) {
      const dryRun = synthesizeDryRunReminderPcm(promptText, 24000);
      return {
        kind: "silent_dry_run",
        muted: true,
        text: promptText,
        pcmBytes: dryRun.pcm.length,
        durationMs: dryRun.durationMs,
        sampleRate: dryRun.sampleRate,
        fallbackReason: "静音验收模式已开启：仅生成干跑 PCM 缓冲区用于校验，不发声",
      };
    }
    if (this.store) {
      const settings = this.store.settings();
      const profile = speechProfile(settings);
      const configured = profile?.baseUrl && profile?.model;
      if (configured) {
        try {
          const audio = await synthesize(profile, promptText, AbortSignal.timeout(15000));
          return {
            kind: "wav",
            buffer: wav(audio.pcm, audio.sampleRate),
            text: promptText,
          };
        } catch (error) {
          return {
            kind: "web_speech",
            text: promptText,
            fallbackReason: error?.message || "云端 TTS 不可用，已自动切换浏览器语音预览",
          };
        }
      }
    }
    return {
      kind: "web_speech",
      text: promptText,
      fallbackReason: "当前未配置云端 TTS，使用浏览器 Web Speech 本地试听",
    };
  }

  getState() {
    const now = this.now();
    const rawConfig = this.getPublicAngerGuardConfig();
    const resolved = resolveAngerGuardConfig(this.getFullSettings());
    const guardSnap = this.guard.snapshot();
    const quietActive = isQuietHours(resolved.quietHours, new Date(now));
    const isOvernight = resolved.quietHours.start > resolved.quietHours.end;
    const cooldownTotalMs = resolved.cooldownMs;
    const cooldownRemainingMs = guardSnap.cooldownRemainingMs;

    const hits = this.guard.hits.map((hit, idx) => {
      const expiresAt = hit.at + resolved.confirmWindowMs;
      return {
        index: idx + 1,
        at: new Date(hit.at).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        remainingMs: Math.max(0, expiresAt - now),
        confidence: hit.confidence,
        reason: hit.reason,
      };
    });

    const connections = this.gateway
      ? [...this.gateway.activeConnections].map((connection) => ({
          deviceId: connection.options.device?.id || null,
          firmware: connection.options.device?.firmware || null,
          browser: !!connection.options.browser,
          mode: connection.mode || "auto",
          standby: !!connection.standby,
          audioFramesReceived: connection.audioFramesReceived || 0,
          inputAudio: connection.inputAudio || null,
          silentTest: connection.silentTestState || null,
          lastAngerDelivery: connection.lastAngerDelivery || null,
          lastSilentReceipt: connection.lastSilentReceipt || null,
          angerGuard: connection.angerGuard?.snapshot() ?? null,
        }))
      : [];

    return {
      standalone: this.standalone,
      now: new Date(now).toISOString(),
      localTime: `${String(new Date(now).getHours()).padStart(2, "0")}:${String(new Date(now).getMinutes()).padStart(2, "0")}`,
      simulatedTime: this.simulatedTime,
      config: rawConfig,
      resolved: {
        enabled: resolved.enabled,
        silentTest: resolved.silentTest,
        sensitivity: resolved.sensitivity,
        classifier: resolved.classifier,
        sustainMs: resolved.sustainMs,
        rmsThreshold: resolved.rmsThreshold,
        rmsThresholdDb: rmsToDbfs(resolved.rmsThreshold),
        minConfidence: resolved.minConfidence,
        confirmCount: resolved.confirmCount,
        confirmWindowSeconds: Math.round(resolved.confirmWindowMs / 1000),
        cooldownSeconds: resolved.cooldownSeconds,
        quietHours: resolved.quietHours,
        prompts: resolved.prompts,
      },
      presets: SENSITIVITY_PRESETS,
      defaultPrompts: DEFAULT_ANGER_PROMPTS,
      guard: {
        ...guardSnap,
        confirmWindowSeconds: Math.round(resolved.confirmWindowMs / 1000),
        cooldownSeconds: resolved.cooldownSeconds,
        cooldownRatio: cooldownTotalMs > 0
          ? Math.round((cooldownRemainingMs / cooldownTotalMs) * 1000) / 1000
          : 0,
        quietHoursActive: quietActive,
      },
      quiet: {
        enabled: Boolean(resolved.quietHours?.enabled),
        start: resolved.quietHours?.start || "23:00",
        end: resolved.quietHours?.end || "07:00",
        isOvernight,
        active: quietActive,
      },
      hits,
      telemetry: {
        ...this.telemetry,
        rmsThreshold: resolved.rmsThreshold,
        rmsThresholdDb: rmsToDbfs(resolved.rmsThreshold),
        sustainTargetMs: resolved.sustainMs,
      },
      energyHistory: this.energyHistory,
      lastReminder: this.lastReminder,
      lastScenario: this.lastScenario,
      stats: {
        classifyCalls: this.classifyCalls,
        screenedOutCount: this.screenedOutCount,
        filteredCount: this.filteredCount,
        triggerCount: guardSnap.triggerCount,
      },
      history: this.history,
      hardwareReceipts: this.hardwareReceipts,
      scenarios: ANGER_DEBUG_SCENARIOS,
      connections,
    };
  }
}

// Register routes onto Douli's Fastify admin app (localhost-only enforced by admin onRequest hook).
export function registerAngerDebugRoutes(admin, controller) {
  admin.get("/anger-debug", async (_req, reply) =>
    reply.type("text/html; charset=utf-8").send(getAngerDebugUiHtml()),
  );
  admin.get("/anger-debug/", async (_req, reply) =>
    reply.type("text/html; charset=utf-8").send(getAngerDebugUiHtml()),
  );

  admin.get("/api/anger-guard/debug/state", async () => controller.getState());

  admin.get("/api/anger-guard/debug/events", async (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
    });

    const writeFrame = (event, data) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeFrame("state", controller.getState());
    const unsubscribe = controller.subscribe(({ type, payload }) => {
      writeFrame(type, payload);
    });
    const ping = setInterval(() => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(": ping\n\n");
      }
    }, 15000);
    ping.unref();

    req.raw.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  admin.put("/api/anger-guard/debug/config", async (req) => controller.updateConfig(req.body));

  admin.post("/api/anger-guard/debug/simulate/scenario", async (req) =>
    controller.runScenario(String(req.body?.scenario || "")),
  );

  admin.post("/api/anger-guard/debug/simulate/custom", async (req) =>
    controller.simulateCustom(req.body || {}),
  );

  admin.post("/api/anger-guard/debug/reset", async (req) =>
    controller.reset(req.body || {}),
  );

  admin.post("/api/anger-guard/debug/device/silent-test", async (req) =>
    controller.controlDeviceSilentTest(req.body || {}),
  );

  admin.post("/api/anger-guard/debug/device/ambient", async (req) =>
    controller.controlDeviceAmbient(req.body || {}),
  );

  admin.post("/api/anger-guard/debug/device/scenario", async (req) =>
    controller.runHardwareSilentScenario(req.body || {}),
  );

  admin.post("/api/anger-guard/debug/tts-preview", async (req, reply) => {
    const result = await controller.previewTts(req.body?.text);
    if (result.kind === "wav") {
      return reply.type("audio/wav").send(result.buffer);
    }
    if (result.kind === "silent_dry_run") {
      return reply.send({
        ok: true,
        mode: "silent_dry_run",
        muted: true,
        text: result.text,
        pcmBytes: result.pcmBytes,
        durationMs: result.durationMs,
        sampleRate: result.sampleRate,
        reason: result.fallbackReason,
      });
    }
    return reply.send({
      ok: true,
      mode: "web_speech",
      text: result.text,
      reason: result.fallbackReason,
    });
  });
}
