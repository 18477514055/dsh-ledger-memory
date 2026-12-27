import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

export const MANIFEST_REL_V4 = ".ledger-memory.json";
export const MANIFEST_REL_LEGACY = ".dsh-ledger.json";
export const MANIFEST_REL_CANDIDATES = [MANIFEST_REL_V4, MANIFEST_REL_LEGACY];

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

export function detectManifestRel(projectRoot) {
  if (typeof projectRoot !== "string" || projectRoot === "") return MANIFEST_REL_LEGACY;
  try {
    if (fs.existsSync(path.join(projectRoot, MANIFEST_REL_V4))) return MANIFEST_REL_V4;
  } catch {

  }
  return MANIFEST_REL_LEGACY;
}

export function manifestFileNameFor(projectRoot, manifest) {
  if (manifest && manifest._manifestFile === MANIFEST_REL_V4) return MANIFEST_REL_V4;
  if (manifest && Number(manifest.protocolVersion) >= 4) return MANIFEST_REL_V4;
  if (manifest && manifest._manifestFile === MANIFEST_REL_LEGACY) return MANIFEST_REL_LEGACY;
  return detectManifestRel(projectRoot);
}

export function ledgerMemoryHomeDir() {
  const fromEnv = process.env.LEDGER_MEMORY_HOME;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), ".ledger-memory");
}

const lastNotifiedAt = new Map();
const NOTIFY_THROTTLE_MS = 3000;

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

  const timer = setTimeout(() => {
    try {
      const homeDir = ledgerMemoryHomeDir();

      const rel = detectManifestRel(projectRoot);
      const manifestAbs = path.join(projectRoot, rel);
      if (!fs.existsSync(manifestAbs)) return;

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

        }
      }
    } catch {

    }
  }, 0);
  timer.unref?.();
}
