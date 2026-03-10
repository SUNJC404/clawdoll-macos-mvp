function isSensitiveKey(key: string): boolean {
  return [
    "token",
    "devicetoken",
    "authtoken",
    "secret",
    "authorization",
    "password",
    "signature",
    "cookie"
  ].includes(key.toLowerCase());
}

function redactSensitiveString(value: string): string {
  return value
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/((?:token|deviceToken|authToken|secret|password)["']?\s*[:=]\s*["']?)[^"'`\s,}]+/gi, "$1[REDACTED]");
}

export function redactForLog(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveString(value.message)
    };
  }

  if (typeof value === "string") {
    return redactSensitiveString(value);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => redactForLog(entry));
  }

  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const redacted: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      redacted[key] = isSensitiveKey(key) ? "[REDACTED]" : redactForLog(entry);
    }
    return redacted;
  }

  return value;
}

export function logMain(scope: string, message: string, details?: Record<string, unknown>): void {
  if (details) {
    console.log(`[${scope}] ${message}`, redactForLog(details));
    return;
  }
  console.log(`[${scope}] ${message}`);
}

export function logMainError(scope: string, message: string, error?: unknown): void {
  if (error === undefined) {
    console.error(`[${scope}] ${message}`);
    return;
  }
  console.error(`[${scope}] ${message}`, redactForLog(error));
}
