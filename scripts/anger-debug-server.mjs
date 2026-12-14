#!/usr/bin/env node
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  AngerGuardDebugController,
  getAngerDebugUiHtml,
} from "../server/anger-guard-debug.mjs";
import { isLocalOrigin } from "../server/local-origin.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        rejectBody(Object.assign(new Error("请求体过大"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectBody(Object.assign(new Error("无效的 JSON 请求体"), { statusCode: 400 }));
      }
    });
    req.on("error", rejectBody);
  });
}

function sendJson(res, status, data) {
  const payload = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

export async function startAngerDebugServer({
  port = Number(process.env.DOULI_ANGER_DEBUG_PORT || 8799),
  host = "127.0.0.1",
  initialEnabled = true,
} = {}) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error("为保护家庭隐私，情绪守护调试台仅允许绑定本机地址 127.0.0.1");
  }

  const controller = new AngerGuardDebugController({ initialEnabled });
  const sseClients = new Set();

  const server = createServer(async (req, res) => {
    const remoteIp = req.socket?.remoteAddress || "";
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteIp)) {
      return sendJson(res, 403, { error: "调试台仅限本机访问" });
    }

    let reqHost = "";
    try {
      reqHost = new URL("http://" + (req.headers.host || "")).hostname;
    } catch {
      return sendJson(res, 403, { error: "无效主机名" });
    }
    if (!LOOPBACK_HOSTS.has(reqHost)) {
      return sendJson(res, 403, { error: "请使用本机地址访问" });
    }

    const boundPort = server.address()?.port || port;
    if (req.headers.origin && !isLocalOrigin(req.headers.origin, boundPort)) {
      return sendJson(res, 403, { error: "不允许跨站访问本地调试接口" });
    }
    if (req.url?.startsWith("/api/") && req.headers["sec-fetch-site"] === "cross-site") {
      return sendJson(res, 403, { error: "不允许跨站访问本地调试接口" });
    }

    const url = new URL(req.url || "/", `http://${reqHost}:${boundPort}`);
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();

    try {
      if ((method === "GET" || method === "HEAD") && (pathname === "/" || pathname === "/anger-debug" || pathname === "/anger-debug/")) {
        const html = Buffer.from(getAngerDebugUiHtml(), "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": html.length,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(method === "HEAD" ? undefined : html);
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, { ok: true, service: "douli-anger-debug", host: "127.0.0.1", port: boundPort });
      }

      if (method === "GET" && pathname === "/api/anger-guard/debug/state") {
        return sendJson(res, 200, controller.getState());
      }

      if (method === "GET" && pathname === "/api/anger-guard/debug/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store, no-transform",
          Connection: "keep-alive",
          "X-Content-Type-Options": "nosniff",
        });
        sseClients.add(res);
        const writeFrame = (event, data) => {
          if (res.destroyed || res.writableEnded) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        writeFrame("state", controller.getState());
        const unsubscribe = controller.subscribe(({ type, payload }) => {
          writeFrame(type, payload);
        });
        const ping = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(": ping\n\n");
        }, 15000);
        ping.unref();
        req.on("close", () => {
          clearInterval(ping);
          unsubscribe();
          sseClients.delete(res);
        });
        return;
      }

      if (method === "PUT" && pathname === "/api/anger-guard/debug/config") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, controller.updateConfig(body));
      }

      if (method === "POST" && pathname === "/api/anger-guard/debug/simulate/scenario") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await controller.runScenario(String(body?.scenario || "")));
      }

      if (method === "POST" && pathname === "/api/anger-guard/debug/simulate/custom") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await controller.simulateCustom(body || {}));
      }

      if (method === "POST" && pathname === "/api/anger-guard/debug/reset") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, controller.reset(body || {}));
      }

      if (method === "POST" && pathname === "/api/anger-guard/debug/tts-preview") {
        const body = await readJsonBody(req);
        const result = await controller.previewTts(body?.text);
        if (result.kind === "wav") {
          res.writeHead(200, {
            "Content-Type": "audio/wav",
            "Content-Length": result.buffer.length,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(result.buffer);
          return;
        }
        if (result.kind === "silent_dry_run") {
          return sendJson(res, 200, {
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
        return sendJson(res, 200, {
          ok: true,
          mode: "web_speech",
          text: result.text,
          reason: result.fallbackReason,
        });
      }

      return sendJson(res, 404, { error: "接口不存在" });
    } catch (error) {
      return sendJson(res, error?.statusCode || 400, { error: error?.message || "请求处理失败" });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const actualPort = server.address().port;
  const url = `http://127.0.0.1:${actualPort}/`;

  return {
    server,
    controller,
    port: actualPort,
    url,
    close: async () => {
      for (const client of sseClients) {
        try { client.end(); } catch {}
      }
      sseClients.clear();
      controller.close();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    port: Number(process.env.DOULI_ANGER_DEBUG_PORT || 8799),
    disabled: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (argv[i] === "--disabled") {
      opts.disabled = true;
    } else if (argv[i] === "-h" || argv[i] === "--help") {
      console.log(`用法: node scripts/anger-debug-server.mjs [选项]

启动豆梨「家庭发火检测（Anger Guard）」本地可视化调试台，仅监听 127.0.0.1，无需硬件与外部 API Key。

选项:
  --port <port>  监听端口（默认 8799，也可用环境变量 DOULI_ANGER_DEBUG_PORT）
  --disabled     以关闭开关的初始状态启动（默认沙箱开启以便直接演练场景）
  -h, --help     显示帮助`);
      process.exit(0);
    }
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const instance = await startAngerDebugServer({
    port: opts.port,
    host: "127.0.0.1",
    initialEnabled: !opts.disabled,
  });
  console.log(`豆梨情绪守护本地调试台已启动：${instance.url}`);
  console.log("仅绑定 127.0.0.1，内存运行不落盘；按 Ctrl+C 退出。");
  let closing = null;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      closing ||= instance.close().catch(() => {}).finally(() => process.exit(0));
    });
  }
}
