import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const KEYCHAIN_SERVICE = "ClawDoll Gateway Device Token";

type SecretMap = Record<string, string>;

function readFallback(filePath: string): SecretMap {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as SecretMap;
  } catch {
    return {};
  }
}

function writeFallback(filePath: string, value: SecretMap): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export class SecretStore {
  constructor(private readonly fallbackPath: string) {}

  async get(account: string): Promise<string | undefined> {
    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync("security", [
          "find-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          account,
          "-w"
        ]);
        const value = stdout.trim();
        if (value) return value;
      } catch {
        // Fall back to a local JSON file when Keychain access fails.
      }
    }

    return readFallback(this.fallbackPath)[account];
  }

  async set(account: string, value: string): Promise<void> {
    if (process.platform === "darwin") {
      try {
        await execFileAsync("security", [
          "add-generic-password",
          "-U",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          account,
          "-w",
          value
        ]);
        const fallbackSecrets = readFallback(this.fallbackPath);
        if (fallbackSecrets[account]) {
          delete fallbackSecrets[account];
          writeFallback(this.fallbackPath, fallbackSecrets);
        }
        return;
      } catch {
        // Fall through to local fallback storage.
      }
    }

    const fallbackSecrets = readFallback(this.fallbackPath);
    fallbackSecrets[account] = value;
    writeFallback(this.fallbackPath, fallbackSecrets);
  }
}
