function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function extractRunId(value: unknown): string | null {
  const record = asRecord(value);
  return typeof record?.runId === "string" ? record.runId : null;
}

function collectBlocks(content: unknown, type: string, key: string): string[] {
  if (!Array.isArray(content)) return [];

  const values: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (!record) continue;
    if (record.type === type && typeof record[key] === "string") {
      values.push(record[key] as string);
    }
  }
  return values;
}

export function extractMessageText(message: unknown, includeThinking = false): string {
  const record = asRecord(message);
  if (!record) return "";

  // Common shorthand fields used by some gateway event payloads.
  if (typeof record.text === "string") return record.text;
  if (typeof record.delta === "string") return record.delta;

  // Some payloads wrap the real message under `message`.
  if (record.message && typeof record.message === "object") {
    const nested = extractMessageText(record.message, includeThinking);
    if (nested) return nested;
  }

  if (record.command === true) {
    if (typeof record.message === "string") return record.message;
    return "";
  }

  const content = record.content;
  if (typeof content === "string") return content;

  const textBlocks = [
    ...collectBlocks(content, "output_text", "text"),
    ...collectBlocks(content, "text", "text")
  ];
  const inputBlocks = collectBlocks(content, "input_text", "text");
  const toolOutputs = collectBlocks(content, "tool_result", "output");
  const toolCalls = collectBlocks(content, "tool_call", "name");
  const thinkingBlocks = includeThinking ? collectBlocks(content, "thinking", "text") : [];

  const merged = [
    ...textBlocks,
    ...inputBlocks,
    ...toolOutputs.map((value) => `[tool output]\n${value}`),
    ...toolCalls.map((value) => `[tool call] ${value}`),
    ...thinkingBlocks
  ]
    .filter(Boolean)
    .join("\n")
    .trim();

  if (merged) return merged;
  if (typeof record.errorMessage === "string") return record.errorMessage;
  return "";
}

export function deriveChatSummary(text: string, maxLength = 80): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";

  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? normalized;

  const firstSentenceMatch = firstLine.match(/^(.+?[.!?])(?:\s|$)/);
  const candidate = (firstSentenceMatch?.[1] || firstLine).replace(/\s+/g, " ").trim();
  if (candidate.length <= maxLength) {
    return candidate;
  }
  return `${candidate.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}
