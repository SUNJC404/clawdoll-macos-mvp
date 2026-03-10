export {};

import type { AppSettingsSnapshot, UiChatStatusEvent } from "../shared/contracts";

const form = document.getElementById("bubble-form") as HTMLFormElement;
const input = document.getElementById("bubble-input") as HTMLInputElement;
const menuBtn = document.getElementById("bubble-menu") as HTMLButtonElement;
const shell = document.getElementById("bubble-shell") as HTMLElement;
const status = document.getElementById("bubble-status") as HTMLElement;
const statusLabel = document.getElementById("bubble-status-label") as HTMLElement;

const state = {
  drawerOpen: false,
  sessionKey: "",
  activeRunId: "",
  settings: null as AppSettingsSnapshot | null
};

function requestResize(): void {
  requestAnimationFrame(() => {
    const stack = document.getElementById("bubble-stack") as HTMLElement;

    const rect = stack.getBoundingClientRect();
    const height = Math.ceil(rect.height + 12);
    // Width is ignored by main; pass a placeholder.
    void window.clawdoll.setBubbleWindowSize({ width: 0, height });
  });
}

function applySettings(settings: AppSettingsSnapshot): void {
  document.body.classList.toggle("no-model", settings.noModelMode);

  const messageWidth = 240;
  document.documentElement.style.setProperty("--messageWidth", `${messageWidth}px`);
  // Don't resize on every settings update; resize is triggered by status show/hide.
}

function hideStatus(): void {
  status.classList.add("is-hidden");
  status.classList.remove("is-summary", "is-error", "is-typing");
  requestResize();
}

function showStatus(label: string, mode: "typing" | "summary" | "error"): void {
  status.classList.remove("is-hidden", "is-summary", "is-error", "is-typing");
  status.classList.toggle("is-summary", mode === "summary");
  status.classList.toggle("is-error", mode === "error");
  status.classList.toggle("is-typing", mode === "typing");
  statusLabel.textContent = label;
  requestResize();
}

// Reply bubble should not auto-disappear; user dismisses by click.
status.addEventListener("click", () => hideStatus());

function handleUiChatStatus(event: UiChatStatusEvent): void {
  if (!event.runId) return;
  if (state.sessionKey && event.sessionKey !== state.sessionKey) return;

  state.activeRunId = event.runId;

  if (event.state === "ack" || event.state === "delta") {
    showStatus("Preparing reply", "typing");
    return;
  }

  if (event.state === "final") {
    showStatus(event.summary || "Reply complete.", "summary");
    return;
  }

  if (event.state === "aborted") {
    showStatus(event.summary || "Reply stopped.", "summary");
    return;
  }

  showStatus(event.summary || "Reply failed.", "error");
}

// Ensure we are connected so Send immediately works.
void window.clawdoll.connect().catch(() => {
  // Ignore: user can still open drawer for diagnostics.
});

form.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  void window.clawdoll.sendChat({
    sessionKey: state.sessionKey || undefined,
    message: text
  });
});

menuBtn.addEventListener("click", () => {
  state.drawerOpen = !state.drawerOpen;
  void window.clawdoll.toggleDrawer(state.drawerOpen);
});

shell.addEventListener("mouseenter", () => {
  void window.clawdoll.setHoverState({ source: "bubble", hovering: true });
});

shell.addEventListener("mouseleave", () => {
  void window.clawdoll.setHoverState({ source: "bubble", hovering: false });
});

window.clawdoll.onGatewayState((gatewayState) => {
  state.sessionKey = gatewayState.sessionKey;
});

window.clawdoll.onUiChatStatus((event) => {
  handleUiChatStatus(event);
});

window.clawdoll.onSettings((settings) => {
  state.settings = settings;
  applySettings(settings);
});

async function bootstrap(): Promise<void> {
  const bootstrapPayload = await window.clawdoll.getBootstrap();
  state.sessionKey = bootstrapPayload.gateway.sessionKey;
  state.settings = bootstrapPayload.settings;
  applySettings(bootstrapPayload.settings);
  requestResize();
  setTimeout(() => input.focus(), 50);
}

void bootstrap();
