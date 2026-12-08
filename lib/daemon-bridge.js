/**
 * daemon-bridge.js —— DSH 插件与统一跨平台 Ledger Memory Daemon 的轻量异步协同桥（纯叶子模块）
 *
 * 严格遵循 DSH 安全底线：
 * 1. 仅使用 Node 内建模块（node:fs / node:os / node:path / node:http），零第三方依赖、绝不 import 任何 partN（无成环风险）；
 * 2. 绝不阻断 session/event 或 pre-step 同步路径：所有磁盘登记与本地 HTTP 通知均异步节流（>=3s）且全程 try/catch 吞错；
 * 3. 本地 Daemon 未安装或离线时 100% 无感静默降级，DSH 原生所有功能零受影响；
 * 4. 集中提供 V4 中立协议（.ledger-memory.json）探测辅助，保证 DSH 与 Antigravity / Codex / OpenCode / Pi 双向无损互读互写。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

export const MANIFEST_REL_V4 = ".ledger-memory.json";
export const MANIFEST_REL_LEGACY = ".dsh-ledger.json";
export const MANIFEST_REL_CANDIDATES = [MANIFEST_REL_V4, MANIFEST_REL_LEGACY];

/** 在对象浅拷贝（spread）后保留非枚举的 _manifestFile 标记，防止写回路径漂移 */
export function preserveManifestFileTag(prev, next) {
  if (prev && next && typeof prev._manifestFile === "string" && prev._manifestFile !== "") {
    Object.defineProperty(next, "_manifestFile", {
      value: prev._manifestFile,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return next;
}

/** 在项目根目录探测实际存在的清单文件名（优先 V4 .ledger-memory.json，无损回退 V3/V2 .dsh-ledger.json） */
export function detectManifestRel(projectRoot) {
  if (typeof projectRoot !== "string" || projectRoot === "") return MANIFEST_REL_LEGACY;
  try {
    if (fs.existsSync(path.join(projectRoot, MANIFEST_REL_V4))) return MANIFEST_REL_V4;
  } catch {
    // 忽略探查异常
  }
  return MANIFEST_REL_LEGACY;
}

/** 决定写入/校验清单时应使用的文件名（V4 用 .ledger-memory.json，老 V3/V2 原地保用 .dsh-ledger.json） */
export function manifestFileNameFor(projectRoot, manifest) {
  if (manifest && manifest._manifestFile === MANIFEST_REL_V4) return MANIFEST_REL_V4;
  if (manifest && Number(manifest.protocolVersion) >= 4) return MANIFEST_REL_V4;
  if (manifest && manifest._manifestFile === MANIFEST_REL_LEGACY) return MANIFEST_REL_LEGACY;
  return detectManifestRel(projectRoot);
}

/** 获取统一中立全局目录 ~/.ledger-memory/（支持 LEDGER_MEMORY_HOME 重定向） */
export function ledgerMemoryHomeDir() {
  const fromEnv = process.env.LEDGER_MEMORY_HOME;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), ".ledger-memory");
}

const lastNotifiedAt = new Map();
const NOTIFY_THROTTLE_MS = 3000;

/**
 * 异步非阻塞向统一 ~/.ledger-memory/projects.json 与运行中的本地 Daemon 登记 DSH 活跃项目
 * 严禁抛出任何异常，严禁阻塞 DSH 主循环。
 */
export function notifyDaemonProjectSeen(sid, projectRoot) {
  if (process.env.LEDGER_NO_DAEMON_BRIDGE === "1") return;
  if (typeof projectRoot !== "string" || projectRoot === "") return;

  const now = Date.now();
  const prevAt = lastNotifiedAt.get(projectRoot) || 0;
  if (now - prevAt < NOTIFY_THROTTLE_MS) return;
  lastNotifiedAt.set(projectRoot, now);
  if (lastNotifiedAt.size > 120) {
    const oldest = lastNotifiedAt.keys().next().value;
    if (oldest) lastNotifiedAt.delete(oldest);
  }

  // 延迟到下个微任务/定时器，确保对 pre-step 同步调用 0 毫秒开销
  const timer = setTimeout(() => {
    try {
      const homeDir = ledgerMemoryHomeDir();
      // 仅当存在清单文件时同步登记
      const rel = detectManifestRel(projectRoot);
      const manifestAbs = path.join(projectRoot, rel);
      if (!fs.existsSync(manifestAbs)) return;

      // 1. 若本地 Daemon 正在运行，发一次 250ms 超时的轻量 HTTP 通知
      const daemonFile = path.join(homeDir, "daemon.json");
      if (fs.existsSync(daemonFile)) {
        try {
          const st = JSON.parse(fs.readFileSync(daemonFile, "utf8"));
          if (st?.port && st?.token) {
            const payload = JSON.stringify({
              platform: "dsh",
              conversationId: sid || null,
              projectRoot,
            });
            const req = http.request(
              {
                hostname: "127.0.0.1",
                port: st.port,
                path: "/api/sync/project",
                method: "POST",
                headers: {
                  Host: `127.0.0.1:${st.port}`,
                  Authorization: `Bearer ${st.token}`,
                  "Content-Type": "application/json; charset=utf-8",
                  "Content-Length": Buffer.byteLength(payload),
                },
                timeout: 250,
              },
              (res) => {
                res.resume();
              }
            );
            req.on("error", () => {});
            req.on("timeout", () => req.destroy());
            req.write(payload);
            req.end();
            req.socket?.unref?.();
          }
        } catch {
          // Daemon 离线或不可读，静默跳过
        }
      }
    } catch {
      // 绝对吞错
    }
  }, 0);
  timer.unref?.();
}
