#!/usr/bin/env node
// 小学 AI 做题助手 后端入口
import "./env.js"; // 必须最先导入：加载 .env 文件到 process.env
// 可观测性：结构化日志 + OTel trace。必须尽早初始化，之后的 console.* 都会进结构化日志。
// （ESM 的静态 import 会先于这里的语句执行，所以其它模块顶层日志进不了 app.jsonl —— 无妨，
//   业务日志都在请求/会话运行期。）
import {
  initObservability,
  bridgeConsole,
  logger,
  shutdownObservability,
  dumpIncident,
  exporterStats,
} from "./observability/index.js";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { PORT } from "./config.js";
import { getVisionApiConfig, resolveApiFormat } from "./vision.js";
import { sessions, destroySession } from "./session.js";
import { createApp } from "./app.js";
import { runStartupChecks } from "./startup-check.js";
import { initSettings } from "./settings.js";
import {
  loadTlsOptions,
  listAccessHosts,
  getCaCertPath,
  getCaDownloadCopy,
  checkCertCoverage,
} from "./tls.js";

// 把管理页保存的配置（DB settings 表）覆盖到 process.env，须在创建 app / 惰性读取前执行
initSettings();

import { appendLog } from "./startup-logs.js";

initObservability();
bridgeConsole();

// 保留旧的启动日志缓冲（/api/logs 与启动自检页依赖它的 {ts,level,msg} 结构），
// 与结构化日志并行：appendLog 给老接口，logger 给 app.jsonl，原生输出给终端/Docker。
const _fmt = (a) => a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
const _log = console.log, _err = console.error, _warn = console.warn;
console.log = (...a) => { appendLog("info", _fmt(a)); _log(...a); };
console.error = (...a) => { appendLog("error", _fmt(a)); _err(...a); };
console.warn = (...a) => { appendLog("warn", _fmt(a)); _warn(...a); };

// ---------- 进程级兜底：任何漏网的异常都要留下现场 ----------
process.on("unhandledRejection", (reason) => {
  logger.error("unhandled_rejection", { err: reason });
  dumpIncident("unhandled_rejection", { err: reason });
});
process.on("uncaughtException", (err) => {
  logger.fatal("uncaught_exception", { err });
  dumpIncident("uncaught_exception", { err });
  // 保持「崩溃」语义（不 swallow），但要先让现场落盘再退出；
  // 直接 rethrow 会在 handler 里再触发一次 uncaughtException。
  shutdownObservability().finally(() => process.exit(1));
});

// ---------- 启动配置校验 ----------
function validateConfig() {
  const warnings = [];
  const errors = [];

  // 主对话的 Key / 地址既可能配在 ANTHROPIC_*（SDK 原生名），也可能配在 CLAUDE_*
  // （本项目文档与 .env 里用的名字）。之前只认 ANTHROPIC_*，于是在「CLAUDE_API_KEY +
  // CLAUDE_BASE_URL 接第三方」这种部署上会误报「未找到 API Key / 需要修复后才能正常使用」，
  // 而紧随其后的启动自检其实全是 200 —— 属于吓人的假警报。
  const apiKey =
    process.env.ANTHROPIC_API_KEY ||
    process.env.ANTHROPIC_AUTH_TOKEN ||
    process.env.CLAUDE_API_KEY;
  const baseUrl =
    process.env.ANTHROPIC_BASE_URL || process.env.CLAUDE_BASE_URL || "";
  const isCustomBase = (() => {
    if (!baseUrl) return false;
    try {
      const u = new URL(
        baseUrl.startsWith("http") ? baseUrl : "https://" + baseUrl,
      );
      return !/anthropic\.com$/i.test(u.hostname);
    } catch {
      return true;
    }
  })();
  const hasClaudeSettings = (() => {
    try {
      return fs.existsSync(path.join(os.homedir(), ".claude", "settings.json"));
    } catch {
      return false;
    }
  })();

  // 1. API Key 检查
  if (!apiKey && !hasClaudeSettings) {
    errors.push("未找到 API Key。请设置环境变量 ANTHROPIC_API_KEY=sk-ant-...");
  }

  // 2. 自定义 base_url 时建议指定模型（不阻断启动，但给出警告）
  if (isCustomBase && !process.env.CLAUDE_MODEL && !process.env.VISION_MODEL) {
    warnings.push(
      "检测到自定义 ANTHROPIC_BASE_URL，但未设置 CLAUDE_MODEL。\n" +
        "  SDK 将使用默认 Claude 模型名，在你的代理上可能不存在。\n" +
        "  建议设置：CLAUDE_MODEL=你的代理支持的Claude模型名\n" +
        `  当前 API 地址: ${baseUrl}`,
    );
  }

  // 3. OpenAI 格式视觉必须设置 VISION_MODEL（按视觉实际地址判定，见 resolveApiFormat 的说明）
  const visionFormat = resolveApiFormat(getVisionApiConfig().baseUrl);
  if (visionFormat === "openai" && !process.env.VISION_MODEL) {
    errors.push(
      "使用 OpenAI 兼容格式时必须设置 VISION_MODEL。\n" +
        "  例如：VISION_MODEL=Pro/Qwen/Qwen2.5-VL-7B-Instruct",
    );
  }

  return {
    warnings,
    errors,
    isCustomBase,
    baseUrl: baseUrl || "https://api.anthropic.com",
    apiKeySet: !!apiKey,
  };
}

// 创建 Express app
const app = createApp();

// 启动 HTTP 服务器
const server = app.listen(PORT, async () => {
  const cfg = validateConfig();

  console.log(`[selflearning] http://localhost:${PORT}`);
  logger.info("observability_ready", {
    log_file: exporterStats().filePath || null,
    trace_file: exporterStats().filePath ? exporterStats().filePath.replace(/app\.jsonl$/, "traces.jsonl") : null,
    otlp_endpoint: exporterStats().otlpUrl || null,
    sample_ratio: process.env.OTEL_TRACES_SAMPLE_RATIO || "1",
    prompt_content_logged: process.env.OBS_LOG_PROMPT_CONTENT === "1",
  });
  // 说清楚 Key 到底来自哪个变量：之前不管来源一律写 ANTHROPIC_API_KEY，
  // 而实际常见的是 CLAUDE_API_KEY，日志会误导排查方向
  const keySource = process.env.ANTHROPIC_API_KEY
    ? "ANTHROPIC_API_KEY (env)"
    : process.env.ANTHROPIC_AUTH_TOKEN
      ? "ANTHROPIC_AUTH_TOKEN (env)"
      : process.env.CLAUDE_API_KEY
        ? "CLAUDE_API_KEY (env)"
        : "checking ~/.claude/settings.json";
  console.log(`[selflearning] auth: ${keySource}`);
  console.log(
    `[selflearning] api base: ${cfg.baseUrl}${cfg.isCustomBase ? " (custom proxy)" : " (default)"}`,
  );

  if (process.env.CLAUDE_MODEL) {
    console.log(`[selflearning] chat model: ${process.env.CLAUDE_MODEL}`);
  } else {
    console.log(`[selflearning] chat model: SDK default (claude-sonnet-4-6)`);
  }

  // 视觉模型信息
  let visionModelDisplay = process.env.VISION_MODEL || null;
  const visionCfg = getVisionApiConfig();
  const visionBase = visionCfg.baseUrl;
  const visionSeparate =
    !!process.env.VISION_BASE_URL || !!process.env.VISION_API_KEY;
  let isAnthropicOfficial = false;
  try {
    isAnthropicOfficial = /anthropic\.com$/i.test(
      new URL(visionBase).hostname,
    );
  } catch {
    isAnthropicOfficial = false;
  }
  const visionFormat = resolveApiFormat(visionBase);

  if (!process.env.VISION_MODEL) {
    if (visionFormat === "anthropic") {
      if (process.env.CLAUDE_MODEL) {
        visionModelDisplay = `${process.env.CLAUDE_MODEL} (复用主对话模型)`;
      } else if (isAnthropicOfficial) {
        visionModelDisplay = "claude-sonnet-4-20250514 (自动选择)";
      } else {
        visionModelDisplay =
          "(未设置，视觉功能调用时会报错，请设置 VISION_MODEL 或 CLAUDE_MODEL)";
      }
    } else {
      visionModelDisplay = "(未设置，请设置 VISION_MODEL)";
    }
  }
  console.log(
    `[selflearning] vision model: ${visionModelDisplay} [${visionFormat} format]`,
  );
  console.log(
    `[selflearning] vision api base: ${visionBase}${visionSeparate ? " (separate from chat)" : " (inherited from chat)"}`,
  );

  // 打印警告
  for (const w of cfg.warnings) {
    console.log("[selflearning] ⚠️  " + w.replace(/\n/g, "\n           "));
  }
  for (const e of cfg.errors) {
    console.log("[selflearning] ❌ " + e.replace(/\n/g, "\n           "));
  }
  if (cfg.errors.length > 0) {
    console.log("[selflearning] ❌ 以上配置错误需要修复后才能正常使用。");
  }

  // 各 AI 模块接入探测（不阻断启动，不通过打 error 日志）
  await runStartupChecks().catch((e) => {
    console.error("[startup-check] 检查过程异常:", e.message || e);
  });
});

// ---------- 局域网 HTTPS（PWA 的前置条件）----------
// PWA 依赖 Service Worker，而它只在「安全上下文」（https:// 或 localhost）里可用。
// 明文 http://<局域网 IP> 不是安全上下文，那种地址下 PWA 会静默失效 —— 所以这里额外起一个
// HTTPS 端口，与原来的 HTTP 端口并存，互不影响。
const tlsState = loadTlsOptions();
let httpsServer = null;
if (tlsState.tls) {
  httpsServer = https.createServer(tlsState.tls, app);
  httpsServer.on("error", (e) => {
    console.error(`[https] 启动失败（端口 ${tlsState.port}）：${e.message}`);
  });
  httpsServer.listen(tlsState.port, () => {
    // Docker 里 os.networkInterfaces() 看到的是 docker 网络地址（如 172.18.0.2），客户端
    // 根本不会用它访问；而证书 SAN 里写的是宿主机 IP —— 直接比对必然「缺 IP」误报。
    const inContainer = fs.existsSync("/.dockerenv");
    console.log(`[https] 已启用（PWA 可用），端口 ${tlsState.port}`);
    if (inContainer) {
      console.log(
        "[https]   注意：容器内运行，下面列的是容器内部地址；客户端请用**宿主机**的 IP 或 mDNS 名访问",
      );
    }
    for (const h of listAccessHosts()) {
      console.log(`[https]   https://${h}:${tlsState.port}/`);
    }
    if (inContainer) {
      console.log(
        "[https]   证书与 CA 都在**宿主机**上：<仓库>/certs 与 ~/.xsolve-ca/rootCA.pem（只读挂载进容器）",
      );
    } else {
      console.log(
        `[https] 其它设备（手机/平板）首次访问前需先安装本地 CA：${getCaCertPath()}`,
      );
    }
    if (fs.existsSync(getCaDownloadCopy())) {
      // 两种编码都提供：iOS/macOS/Windows 用 DER(.crt) 最顺；部分 Android ROM 只认 PEM
      console.log(
        `[https]   也可让手机直接下载：http://<本机IP>:${PORT}/xsolve-ca.crt（DER）`,
      );
      console.log(
        `[https]                                  http://<本机IP>:${PORT}/xsolve-ca.pem（PEM，Android 装不上 .crt 时用）`,
      );
    }
    // 换网络 / DHCP 重发 IP 后，旧证书对新 IP 就是「不受信任」；用户点「继续访问」会连带
    // 禁用 Service Worker（PWA 照旧无效）。这种失效是静默的，所以启动时主动比对一次。
    const cov = checkCertCoverage(tlsState.certPath);
    if (!cov.checked) {
      // 读不出 SAN（证书异常等），不表态，避免误导
    } else if (inContainer) {
      // 容器里枚举到的是 docker 网络地址，证书里当然没有 —— 属误报。
      // 真正要核对的是宿主机 IP，只能在宿主机上跑 setup 脚本。
      console.log(`[https] ✔ 证书 SAN：${cov.certIps.join(", ")}`);
      console.log(
        "[https]   容器内枚举不到宿主机 IP，换网络后请在宿主机重跑 node backend/scripts/setup-lan-https.mjs",
      );
    } else if (!cov.ok) {
      console.warn(
        `[https] ⚠️  证书 SAN 不含当前局域网 IP：${cov.missing.join(", ")}`,
      );
      console.warn(
        "[https]    这些地址会被浏览器判为不受信任，点「继续访问」会连 Service Worker 一起禁用。",
      );
      console.warn(
        "[https]    修复：node backend/scripts/setup-lan-https.mjs（Root CA 不变，客户端无需重装）",
      );
    } else {
      console.log("[https] ✔ 证书 SAN 已覆盖当前全部局域网 IP");
    }
  });
} else if (tlsState.enabled) {
  console.warn(`[https] 未启动：${tlsState.reason}`);
  console.warn("[https] 生成证书：node backend/scripts/setup-lan-https.mjs");
} else {
  console.log(
    "[https] 未启用。局域网要用 PWA（装到主屏 / 离线）必须开 HTTPS，见 node backend/scripts/setup-lan-https.mjs",
  );
}

async function gracefulShutdown(signal) {
  logger.info("server_shutdown", { signal });
  try {
    server.close();
    if (httpsServer) httpsServer.close();
    for (const s of sessions.values()) await destroySession(s);
  } catch (e) {
    logger.error("shutdown_error", { err: e });
  }
  // 把还没导出的 span / 日志刷干净，否则「退出前最后几秒」的事故现场会丢
  await shutdownObservability();
  process.exit(0);
}

process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });
process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
