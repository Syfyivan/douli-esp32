import { rms, wav } from "./audio.mjs";
import { complete, transcribe } from "./providers.mjs";
import { chatProfile } from "./routing.mjs";
import { isQuietHours } from "./config.mjs";

export const SENSITIVITY_PRESETS = {
  low: { rmsThreshold: 0.14, sustainMs: 4500, minConfidence: 0.82 },
  medium: { rmsThreshold: 0.09, sustainMs: 3500, minConfidence: 0.75 },
  high: { rmsThreshold: 0.06, sustainMs: 3000, minConfidence: 0.68 },
};

export const DEFAULT_ANGER_PROMPTS = [
  "警报警报，屋里温度有点高啦，先喝口水降降温，别气坏身子呀。",
  "豆梨闻到一点点小火药味啦，先深呼吸三秒钟，咱们慢慢说好不好？",
  "哎呀，音量条快冲出屏幕啦，先歇十秒钟顺顺气，有话等下再讲。",
  "小小提醒一下，现在有点上头了哦，先暂停一下下，别让坏情绪替咱们说话。",
  "豆梨来送一阵凉风啦，先松松肩膀喝口水，事情咱们一会儿再慢慢理。",
];

const NON_ANGER_CATEGORIES = new Set(["calm", "laughter", "media", "cheering", "call_out"]);
const VALID_CATEGORIES = new Set(["anger", "calm", "laughter", "media", "cheering", "call_out", "other"]);

const CLASSIFIER_SYSTEM_PROMPT = `你是家庭语音助手的情绪与语境双重判定器。根据短时音频转写文本（或语音内容）和声学强度指标，判断是否真的发生了家庭成员发火、争吵、吼叫或情绪失控。
必须严格过滤以下常见误报，将其判定为 is_angry: false：
1. 电视/电影/短视频/广播里的吵架或台词（category: "media"）；
2. 大笑、开玩笑、玩闹打趣（category: "laughter"）；
3. 看球赛、打游戏时的呐喊助威或激动欢呼（category: "cheering"）；
4. 隔屋喊人吃饭、催出门、找东西等日常大嗓门呼喊（category: "call_out"）；
5. 普通对话或语气平静的表达（category: "calm"）。
只有当语气高强度且语义明显包含指责、暴躁、训斥、争执或发火时，才返回 is_angry: true 和 category: "anger"。
仅返回一个 JSON 对象，不要包含额外解释：
{"is_angry":false,"confidence":0.0,"category":"calm|anger|laughter|media|cheering|call_out|other","reason":"不超过30字的中文理由"}`;

export function rmsToDbfs(level) {
  const db = 20 * Math.log10(Math.max(Number(level) || 0, 1e-6));
  return Math.round(db * 10) / 10;
}

// Generate deterministic dry-run 16-bit mono PCM audio for Silent Test mode when no external TTS
// provider is configured, so the complete resampler -> Opus encoder -> AudioPacer -> WebSocket ->
// ESP32 Opus decoder pipeline can be verified end-to-end with the hardware amplifier muted.
export function synthesizeDryRunReminderPcm(text = "", sampleRate = 24000) {
  const chars = Math.max(1, String(text || "").trim().length);
  const durationMs = Math.max(1200, Math.min(3200, Math.round((chars * 70) / 20) * 20));
  const totalSamples = Math.round((durationMs / 1000) * sampleRate);
  const pcm = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const envelope = 0.65 + 0.35 * Math.sin(2 * Math.PI * 3.5 * t);
    const wave =
      0.7 * Math.sin(2 * Math.PI * 260 * t) +
      0.25 * Math.sin(2 * Math.PI * 520 * t) +
      0.05 * Math.sin(2 * Math.PI * 780 * t);
    const sample = Math.max(-32767, Math.min(32767, Math.round(wave * envelope * 4800)));
    pcm.writeInt16LE(sample, i * 2);
  }
  return { pcm, sampleRate, durationMs };
}

export function resolveAngerGuardConfig(settings) {
  const raw = settings?.angerGuard || {};
  const sensitivity = SENSITIVITY_PRESETS[raw.sensitivity] ? raw.sensitivity : "medium";
  const preset = SENSITIVITY_PRESETS[sensitivity];
  const prompts = Array.isArray(raw.prompts) && raw.prompts.length
    ? raw.prompts.map(p => String(p).trim()).filter(Boolean)
    : DEFAULT_ANGER_PROMPTS;
  return {
    enabled: raw.enabled === true,
    silentTest: raw.silentTest === true || process.env.DOULI_SILENT_TEST === "1",
    sensitivity,
    classifier: ["asr_llm", "multimodal", "sensevoice"].includes(raw.classifier) ? raw.classifier : "asr_llm",
    sustainMs: Number.isInteger(raw.sustainMs) ? raw.sustainMs : preset.sustainMs,
    rmsThreshold: Number.isFinite(raw.rmsThreshold) ? raw.rmsThreshold : preset.rmsThreshold,
    minConfidence: Number.isFinite(raw.minConfidence) ? raw.minConfidence : preset.minConfidence,
    confirmCount: Number.isInteger(raw.confirmCount) ? raw.confirmCount : 2,
    confirmWindowMs: (Number.isInteger(raw.confirmWindowSeconds) ? raw.confirmWindowSeconds : 45) * 1000,
    cooldownMs: (Number.isInteger(raw.cooldownSeconds) ? raw.cooldownSeconds : 240) * 1000,
    cooldownSeconds: Number.isInteger(raw.cooldownSeconds) ? raw.cooldownSeconds : 240,
    quietHours: raw.quietHours || { enabled: false, start: "23:00", end: "07:00" },
    classifierUrl: typeof raw.classifierUrl === "string" ? raw.classifierUrl.trim() : "",
    classifierModel: typeof raw.classifierModel === "string" ? raw.classifierModel.trim() : "",
    classifierApiKey: typeof raw.classifierApiKey === "string" ? raw.classifierApiKey : "",
    prompts: prompts.length ? prompts : DEFAULT_ANGER_PROMPTS,
  };
}

// Step 1: Lightweight RAM-only acoustic pre-screener.
// Keeps only a bounded short window in memory; discards calm/normal speech and brief shouts immediately.
export class AcousticPreScreener {
  constructor(options = {}) {
    this.update(options);
    this.reset();
  }

  update({
    rmsThreshold = SENSITIVITY_PRESETS.medium.rmsThreshold,
    sustainMs = SENSITIVITY_PRESETS.medium.sustainMs,
    maxGapMs = 500,
    maxWindowMs = 6000,
    preRollMs = 200,
  } = {}) {
    this.rmsThreshold = rmsThreshold;
    this.sustainMs = sustainMs;
    this.maxGapMs = maxGapMs;
    this.maxWindowMs = Math.max(maxWindowMs, sustainMs + 1000);
    this.preRollBytesMax = Math.max(0, Math.round(preRollMs * 32));
  }

  reset() {
    this.frames = [];
    this.preRoll = [];
    this.preRollBytes = 0;
    this.active = false;
    this.highEnergyMs = 0;
    this.gapMs = 0;
    this.totalMs = 0;
    this.rmsSum = 0;
    this.peakRms = 0;
    this.loudFrames = 0;
    this.totalFrames = 0;
    this.prevLoud = false;
    this.transitions = 0;
    this.startedAt = null;
  }

  push(pcm, { voiced = true, level = rms(pcm), now = Date.now() } = {}) {
    if (!pcm?.length) return null;
    const ms = pcm.length / 32;
    const loud = Boolean(voiced) && level >= this.rmsThreshold;

    if (!this.active) {
      if (this.preRollBytesMax > 0) {
        this.preRoll.push(pcm);
        this.preRollBytes += pcm.length;
        while (this.preRollBytes > this.preRollBytesMax && this.preRoll.length > 1) {
          this.preRollBytes -= this.preRoll.shift().length;
        }
      }
      if (!loud) return null;
      this.active = true;
      this.startedAt = now;
      this.frames = this.preRoll.length ? this.preRoll : [pcm];
      this.totalMs = this.preRoll.length ? this.preRollBytes / 32 : ms;
      this.preRoll = [];
      this.preRollBytes = 0;
      this.highEnergyMs = ms;
      this.gapMs = 0;
      this.rmsSum = level;
      this.peakRms = level;
      this.loudFrames = 1;
      this.totalFrames = 1;
      this.prevLoud = true;
      this.transitions = 1;
    } else {
      this.frames.push(pcm);
      this.totalMs += ms;
      this.totalFrames++;
      if (loud !== this.prevLoud) this.transitions++;
      this.prevLoud = loud;
      if (loud) {
        this.highEnergyMs += ms;
        this.gapMs = 0;
        this.rmsSum += level;
        this.peakRms = Math.max(this.peakRms, level);
        this.loudFrames++;
      } else {
        this.gapMs += ms;
        if (this.gapMs > this.maxGapMs) {
          this.reset();
          return null;
        }
      }
    }

    const reachedSustain = this.highEnergyMs >= this.sustainMs;
    const reachedCap = this.totalMs >= this.maxWindowMs;
    if (!reachedSustain && !reachedCap) return null;

    if (!reachedSustain && this.highEnergyMs < this.sustainMs * 0.85) {
      this.reset();
      return null;
    }

    const avgRms = this.rmsSum / Math.max(1, this.loudFrames);
    const durationMs = Math.round(this.totalMs);
    const highEnergyMs = Math.round(this.highEnergyMs);
    const candidate = {
      pcm: Buffer.concat(this.frames),
      startedAt: this.startedAt,
      endedAt: now,
      durationMs,
      highEnergyMs,
      avgRms: Math.round(avgRms * 10000) / 10000,
      peakRms: Math.round(this.peakRms * 10000) / 10000,
      avgDb: rmsToDbfs(avgRms),
      peakDb: rmsToDbfs(this.peakRms),
      voicedRatio: Math.round((this.loudFrames / Math.max(1, this.totalFrames)) * 100) / 100,
      burstRate: Math.round((this.transitions / Math.max(0.2, durationMs / 1000)) * 10) / 10,
    };
    this.reset();
    return candidate;
  }
}

export function parseClassifierResult(raw, source = "asr_llm") {
  const fallback = { is_angry: false, confidence: 0, reason: "判定结果无效，已忽略", category: "other", source };
  let parsed = raw;
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "");
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return fallback;
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      return fallback;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
  const confidence = Number(parsed.confidence);
  if (!Number.isFinite(confidence)) return fallback;
  const clamped = Math.max(0, Math.min(1, Math.round(confidence * 1000) / 1000));
  const category = VALID_CATEGORIES.has(parsed.category) ? parsed.category : (parsed.is_angry ? "anger" : "other");
  const isAngry = parsed.is_angry === true && !NON_ANGER_CATEGORIES.has(category);
  const reason = typeof parsed.reason === "string" && parsed.reason.trim()
    ? parsed.reason.trim().slice(0, 120)
    : (isAngry ? "检测到持续高强度愤怒语气与语义" : "未达到家庭发火触发条件");
  return { is_angry: isAngry, confidence: clamped, reason, category, source };
}

export function parseSenseVoiceOutput(raw) {
  const text = typeof raw === "string"
    ? raw
    : String(raw?.result?.[0]?.text ?? raw?.result?.[0]?.raw_text ?? raw?.text ?? "");
  const tags = [...text.matchAll(/<\|([^|>]+)\|>/g)].map(m => m[1].toUpperCase());
  const cleanText = text.replace(/<\|[^|>]+?\|>/g, "").trim();
  const hasAny = list => list.some(tag => tags.includes(tag));
  if (hasAny(["BGM", "MUSIC"])) {
    return { is_angry: false, confidence: 0.15, category: "media", reason: "SenseVoice 识别为背景媒体或音乐", transcript: cleanText, source: "sensevoice" };
  }
  if (hasAny(["LAUGHTER", "APPLAUSE"])) {
    return { is_angry: false, confidence: 0.12, category: "laughter", reason: "SenseVoice 识别为笑声或掌声", transcript: cleanText, source: "sensevoice" };
  }
  if (hasAny(["HAPPY"])) {
    return { is_angry: false, confidence: 0.1, category: "laughter", reason: "SenseVoice 识别为愉快语气", transcript: cleanText, source: "sensevoice" };
  }
  if (hasAny(["ANGRY"])) {
    return { is_angry: true, confidence: 0.84, category: "anger", reason: "SenseVoice 检测到愤怒声学情绪", transcript: cleanText, source: "sensevoice" };
  }
  return { is_angry: false, confidence: 0.2, category: "calm", reason: "SenseVoice 未检测到愤怒情绪", transcript: cleanText, source: "sensevoice" };
}

function classifierLlmProfile(settings, config) {
  const base = chatProfile(settings);
  return {
    ...base,
    baseUrl: config.classifierUrl || base.baseUrl,
    model: config.classifierModel || base.model,
    apiKey: config.classifierApiKey || base.apiKey,
    thinking: false,
  };
}

function acousticSummary(candidate) {
  return {
    durationMs: candidate.durationMs,
    highEnergyMs: candidate.highEnergyMs,
    avgDb: candidate.avgDb,
    peakDb: candidate.peakDb,
    voicedRatio: candidate.voicedRatio,
    burstRate: candidate.burstRate,
  };
}

// Step 2: Pluggable emotion + semantic dual classifier.
export async function classifyAngerWindow(candidate, settings, signal, deps = {}) {
  const config = resolveAngerGuardConfig(settings);
  const runTranscribe = deps.transcribe || transcribe;
  const runComplete = deps.complete || complete;
  const runFetch = deps.fetch || fetch;
  const acoustics = acousticSummary(candidate);

  if (config.classifier === "multimodal") {
    const profile = classifierLlmProfile(settings, config);
    const wavBase64 = wav(candidate.pcm).toString("base64");
    const raw = await runComplete(profile, [
      { role: "system", content: CLASSIFIER_SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `请结合这段音频的语气、情绪、环境背景和语义内容综合判断。声学摘要：${JSON.stringify(acoustics)}`,
          },
          { type: "input_audio", input_audio: { data: wavBase64, format: "wav" } },
        ],
      },
    ], signal, { max_tokens: 220, temperature: 0.1, timeoutMs: 15000 });
    return parseClassifierResult(raw, "multimodal");
  }

  if (config.classifier === "sensevoice") {
    const url = config.classifierUrl || "http://127.0.0.1:50000/api/v1/asr";
    const form = new FormData();
    form.set("file", new Blob([wav(candidate.pcm)], { type: "audio/wav" }), "window.wav");
    form.set("lang", "auto");
    const headers = config.classifierApiKey ? { Authorization: `Bearer ${config.classifierApiKey}` } : {};
    const response = await runFetch(url, {
      method: "POST",
      headers,
      body: form,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`SenseVoice 返回 ${response.status}`);
    const data = await response.json();
    const sv = parseSenseVoiceOutput(data);
    if (!sv.is_angry) {
      return { is_angry: false, confidence: sv.confidence, reason: sv.reason, category: sv.category, source: "sensevoice" };
    }
    const llm = chatProfile(settings);
    if (sv.transcript && llm.baseUrl && llm.model) {
      const raw = await runComplete(llm, [
        { role: "system", content: CLASSIFIER_SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify({ transcript: sv.transcript, toneHint: "SenseVoice:<|ANGRY|>", acoustics }) },
      ], signal, { max_tokens: 220, temperature: 0.1, timeoutMs: 12000 });
      return parseClassifierResult(raw, "sensevoice");
    }
    return { is_angry: sv.is_angry, confidence: sv.confidence, reason: sv.reason, category: sv.category, source: "sensevoice" };
  }

  // Default "asr_llm": reuse Douli's existing ASR + chat LLM without touching chat history or memory.
  const transcript = (await runTranscribe(settings.models.asr, candidate.pcm, "", signal)).trim();
  if (!transcript) {
    return { is_angry: false, confidence: 0, reason: "短音频未识别到清晰人声内容", category: "other", source: "asr_llm" };
  }
  const profile = classifierLlmProfile(settings, config);
  const raw = await runComplete(profile, [
    { role: "system", content: CLASSIFIER_SYSTEM_PROMPT },
    { role: "user", content: JSON.stringify({ transcript, acoustics }) },
  ], signal, { max_tokens: 220, temperature: 0.1, timeoutMs: 12000 });
  return parseClassifierResult(raw, "asr_llm");
}

// Step 4a: Gentle, humorous prompt rotation without immediate repetition.
export class PromptRotator {
  constructor(random = Math.random) {
    this.random = random;
    this.lastIndex = -1;
  }

  next(prompts = DEFAULT_ANGER_PROMPTS) {
    const list = Array.isArray(prompts) && prompts.length ? prompts : DEFAULT_ANGER_PROMPTS;
    if (list.length === 1) {
      this.lastIndex = 0;
      return list[0];
    }
    let idx = Math.floor(this.random() * list.length);
    if (idx >= list.length) idx = list.length - 1;
    if (idx === this.lastIndex) idx = (idx + 1) % list.length;
    this.lastIndex = idx;
    return list[idx];
  }
}

// Step 3 + Full 4-Step Orchestrator: Pre-screen -> Classify -> Debounce -> Cooldown -> Trigger
export class AngerGuard {
  constructor({
    getSettings,
    classify = classifyAngerWindow,
    onTrigger = () => {},
    onDecision = () => {},
    now = () => Date.now(),
    random = Math.random,
  }) {
    this.getSettings = getSettings;
    this.classify = classify;
    this.onTrigger = onTrigger;
    this.onDecision = onDecision;
    this.now = now;
    this.rotator = new PromptRotator(random);
    this.screener = new AcousticPreScreener();
    this.hits = [];
    this.cooldownUntil = 0;
    this.pending = null;
    this.controller = null;
    this.generation = 0;
    this.triggerCount = 0;
    this.lastTriggeredAt = null;
    this.lastCheck = null;
    this.syncScreener();
  }

  config() {
    return resolveAngerGuardConfig(this.getSettings());
  }

  syncScreener(config = this.config()) {
    this.screener.update({
      rmsThreshold: config.rmsThreshold,
      sustainMs: config.sustainMs,
    });
  }

  refresh() {
    const config = this.config();
    this.syncScreener(config);
    if (!config.enabled) {
      this.generation++;
      this.controller?.abort();
      this.controller = null;
      this.pending = null;
      this.screener.reset();
      this.hits = [];
    }
  }

  reset() {
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    this.pending = null;
    this.screener.reset();
    this.hits = [];
    this.cooldownUntil = 0;
  }

  close() {
    this.reset();
  }

  isQuiet(config = this.config(), now = this.now()) {
    return isQuietHours(config.quietHours, new Date(now));
  }

  cooldownRemainingMs(now = this.now()) {
    return Math.max(0, this.cooldownUntil - now);
  }

  pushFrame(pcm, { voiced = true, level = rms(pcm) } = {}) {
    const now = this.now();
    const config = this.config();
    this.syncScreener(config);

    if (!config.enabled) {
      this.screener.reset();
      return { action: "disabled" };
    }
    if (this.isQuiet(config, now)) {
      this.screener.reset();
      return { action: "quiet_hours" };
    }
    const cooldownRemainingMs = this.cooldownRemainingMs(now);
    if (cooldownRemainingMs > 0) {
      this.screener.reset();
      return { action: "cooldown", cooldownRemainingMs };
    }
    if (this.pending) {
      return { action: "busy" };
    }

    const candidate = this.screener.push(pcm, { voiced, level, now });
    if (!candidate) return { action: "screened_out" };

    const promise = this.evaluateCandidate(candidate);
    return { action: "evaluating", candidate: acousticSummary(candidate), promise };
  }

  async evaluateCandidate(candidate) {
    const startedAt = this.now();
    const settings = this.getSettings();
    const config = resolveAngerGuardConfig(settings);
    if (!config.enabled) return { outcome: "disabled" };
    if (this.isQuiet(config, startedAt)) return { outcome: "quiet_hours" };
    if (this.cooldownRemainingMs(startedAt) > 0) {
      return { outcome: "cooldown", cooldownRemainingMs: this.cooldownRemainingMs(startedAt) };
    }

    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    let task;
    task = (async () => {
      try {
        const raw = await this.classify(candidate, settings, controller.signal);
        if (controller.signal.aborted || generation !== this.generation) {
          return { outcome: "cancelled" };
        }
        const result = parseClassifierResult(raw, raw?.source || config.classifier);
        return this.applyDecision(result, acousticSummary(candidate));
      } catch (error) {
        if (controller.signal.aborted || generation !== this.generation) {
          return { outcome: "cancelled" };
        }
        const decision = {
          state: "error",
          outcome: "error",
          at: new Date(this.now()).toISOString(),
          reason: String(error?.message || "情绪判定失败").slice(0, 120),
        };
        this.lastCheck = decision;
        this.onDecision(decision);
        return decision;
      } finally {
        if (this.controller === controller) this.controller = null;
        if (this.pending === task) this.pending = null;
      }
    })();
    this.pending = task;
    return task;
  }

  // Can also be driven directly in tests/simulator for deterministic state machine checks.
  applyDecision(rawResult, acoustics = null) {
    const now = this.now();
    const config = this.config();
    if (!config.enabled) return { outcome: "disabled" };
    if (this.isQuiet(config, now)) return { outcome: "quiet_hours" };
    if (this.cooldownRemainingMs(now) > 0) {
      return { outcome: "cooldown", cooldownRemainingMs: this.cooldownRemainingMs(now) };
    }

    const result = parseClassifierResult(rawResult, rawResult?.source || config.classifier);
    this.hits = this.hits.filter(hit => now - hit.at <= config.confirmWindowMs);

    const qualified = result.is_angry &&
      result.confidence >= config.minConfidence &&
      !NON_ANGER_CATEGORIES.has(result.category);

    if (!qualified) {
      const decision = {
        state: "filtered",
        outcome: "filtered",
        at: new Date(now).toISOString(),
        is_angry: result.is_angry,
        confidence: result.confidence,
        category: result.category,
        reason: result.reason,
        source: result.source,
        pendingHits: this.hits.length,
        confirmCount: config.confirmCount,
        ...(acoustics ? { acoustics } : {}),
      };
      this.lastCheck = decision;
      this.onDecision(decision);
      return decision;
    }

    this.hits.push({ at: now, confidence: result.confidence, reason: result.reason });
    if (this.hits.length < config.confirmCount) {
      const decision = {
        state: "pending_confirmation",
        outcome: "pending_confirmation",
        at: new Date(now).toISOString(),
        is_angry: true,
        confidence: result.confidence,
        category: result.category,
        reason: result.reason,
        source: result.source,
        pendingHits: this.hits.length,
        confirmCount: config.confirmCount,
        ...(acoustics ? { acoustics } : {}),
      };
      this.lastCheck = decision;
      this.onDecision(decision);
      return decision;
    }

    const hitCount = this.hits.length;
    this.hits = [];
    this.cooldownUntil = now + config.cooldownMs;
    this.triggerCount++;
    this.lastTriggeredAt = new Date(now).toISOString();
    const text = this.rotator.next(config.prompts);
    const event = {
      state: "triggered",
      outcome: "triggered",
      at: this.lastTriggeredAt,
      text,
      is_angry: true,
      confidence: result.confidence,
      category: result.category,
      reason: result.reason,
      source: result.source,
      hitCount,
      cooldownUntil: this.cooldownUntil,
      cooldownSeconds: config.cooldownSeconds,
      ...(acoustics ? { acoustics } : {}),
    };
    this.lastCheck = event;
    this.onDecision(event);
    this.onTrigger(event);
    return event;
  }

  snapshot() {
    const now = this.now();
    const config = this.config();
    this.hits = this.hits.filter(hit => now - hit.at <= config.confirmWindowMs);
    const cooldownRemainingMs = this.cooldownRemainingMs(now);
    const state = !config.enabled
      ? "disabled"
      : this.isQuiet(config, now)
        ? "quiet_hours"
        : cooldownRemainingMs > 0
          ? "cooldown"
          : this.pending
            ? "evaluating"
            : "monitoring";
    return {
      enabled: config.enabled,
      silentTest: config.silentTest,
      state,
      sensitivity: config.sensitivity,
      classifier: config.classifier,
      sustainMs: config.sustainMs,
      rmsThreshold: config.rmsThreshold,
      minConfidence: config.minConfidence,
      pendingHits: this.hits.length,
      confirmCount: config.confirmCount,
      cooldownRemainingMs,
      cooldownUntil: cooldownRemainingMs > 0 ? new Date(this.cooldownUntil).toISOString() : null,
      triggerCount: this.triggerCount,
      lastTriggeredAt: this.lastTriggeredAt,
      lastCheck: this.lastCheck,
    };
  }
}
