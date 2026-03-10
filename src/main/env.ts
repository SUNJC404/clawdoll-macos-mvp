import fs from "node:fs";
import path from "node:path";

export const DEFAULT_GATEWAY_URL = "ws://127.0.0.1:18789";
export const DEFAULT_SESSION_KEY = "agent:main:telegram:direct:5476519241";
// NOTE: Gateway validates client.id/mode against an allowlist of known clients.
// For MVP we present as the built-in CLI client.
export const CLIENT_ID = "cli";
export const CLIENT_VERSION = "0.1.0";
export const CLIENT_PLATFORM = "macos";
export const CLIENT_MODE = "cli";
export const CLIENT_ROLE = "operator";
export const CLIENT_SCOPES = ["operator.read", "operator.write"];

export function loadEnvFile(appRoot: string): void {
  const envPath = path.join(appRoot, ".env");
  if (!fs.existsSync(envPath)) return;

  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex <= 0) continue;

    const key = trimmed.slice(0, separatorIndex).trim();
    let value = trimmed.slice(separatorIndex + 1).trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

export function resolveGatewayUrl(): string {
  return process.env.CLAWDOLL_GATEWAY_URL?.trim() || DEFAULT_GATEWAY_URL;
}

export function resolveSessionKey(): string {
  return process.env.CLAWDOLL_SESSION_KEY?.trim() || DEFAULT_SESSION_KEY;
}

// Live2D
export function resolveLive2DModel3Path(appRoot?: string): string | null {
  const raw = process.env.CLAWDOLL_LIVE2D_MODEL3_JSON?.trim();
  if (!raw) return null;
  if (path.isAbsolute(raw)) return raw;
  // Allow relative paths for convenience (resolved against app root).
  if (appRoot) {
    return path.resolve(appRoot, raw);
  }
  return path.resolve(raw);
}

