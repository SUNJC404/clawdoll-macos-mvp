import type { GatewayHistoryResponse } from "../../shared/contracts";
import { extractMessageText, extractRunId } from "../../shared/chatText";

export type UiRole = "user" | "assistant" | "system";

export interface UiMessage {
  id: string;
  role: UiRole;
  text: string;
  streaming?: boolean;
  typing?: boolean;
  error?: boolean;
}

function historyMessageToUi(message: Record<string, unknown>, index: number): UiMessage | null {
  const text = extractMessageText(message);
  if (!text) return null;

  if (message.command === true) {
    return {
      id: `history-system-${index}`,
      role: "system",
      text
    };
  }

  const role = message.role === "user" ? "user" : message.role === "assistant" ? "assistant" : "system";
  return {
    id: `history-${index}`,
    role,
    text
  };
}

export function historyToUiMessages(history: GatewayHistoryResponse): UiMessage[] {
  return history.messages
    .map((message, index) => historyMessageToUi(message, index))
    .filter((message): message is UiMessage => Boolean(message));
}

export function latestAssistantText(messages: UiMessage[], streamRuns: Map<string, UiMessage>, fallback: string): string {
  const streamingMessage = [...streamRuns.values()].at(-1);
  if (streamingMessage?.text) {
    return streamingMessage.text;
  }

  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
  return lastAssistant?.text || fallback;
}
