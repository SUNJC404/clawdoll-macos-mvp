export {};

import type { AppSettingsSnapshot, FileDraft, UiChatStatusEvent } from "../shared/contracts";

const form = document.getElementById("bubble-form") as HTMLFormElement;
const input = document.getElementById("bubble-input") as HTMLInputElement;
const menuBtn = document.getElementById("bubble-menu") as HTMLButtonElement;
const shell = document.getElementById("bubble-shell") as HTMLElement;
const status = document.getElementById("bubble-status") as HTMLElement;
const statusLabel = document.getElementById("bubble-status-label") as HTMLElement;

const fileDraftEl = document.getElementById("file-draft") as HTMLElement;
const fileDraftIcon = document.getElementById("file-draft-icon") as HTMLImageElement;
const fileDraftName = document.getElementById("file-draft-name") as HTMLElement;
const fileDraftSize = document.getElementById("file-draft-size") as HTMLElement;
const fileDraftCaption = document.getElementById("file-draft-caption") as HTMLInputElement;
const fileDraftCancel = document.getElementById("file-draft-cancel") as HTMLButtonElement;
const fileDraftSend = document.getElementById("file-draft-send") as HTMLButtonElement;

const state = {
  drawerOpen: false,
  sessionKey: "",
  activeRunId: "",
  settings: null as AppSettingsSnapshot | null,
  fileDraft: null as FileDraft | null
};

function requestResize(): void {
  // Keep window size deterministic.
  // Base: input bar + dragbar.
  // Extra: reply/status bar and/or file-draft panel (they float above input).
  const COMPACT_H = 64;
  const WITH_ONE_PANEL_H = 132;
  const WITH_TWO_PANELS_H = 196;

  requestAnimationFrame(() => {
    const hasReply = !status.classList.contains("is-hidden");
    const hasFile = !fileDraftEl.classList.contains("is-hidden");
    const panels = Number(hasReply) + Number(hasFile);
    const height = panels >= 2 ? WITH_TWO_PANELS_H : panels === 1 ? WITH_ONE_PANEL_H : COMPACT_H;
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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function showFileDraft(draft: FileDraft): void {
  state.fileDraft = draft;
  fileDraftName.textContent = draft.name;
  fileDraftSize.textContent = formatBytes(draft.sizeBytes);
  if (draft.iconDataUrl) {
    fileDraftIcon.src = draft.iconDataUrl;
    fileDraftIcon.style.display = "block";
  } else {
    fileDraftIcon.removeAttribute("src");
    fileDraftIcon.style.display = "none";
  }
  fileDraftCaption.value = "";
  fileDraftEl.classList.remove("is-hidden");
  requestResize();
  setTimeout(() => fileDraftCaption.focus(), 30);
}

function hideFileDraft(): void {
  state.fileDraft = null;
  fileDraftEl.classList.add("is-hidden");
  requestResize();
  setTimeout(() => input.focus(), 30);
}

fileDraftCancel.addEventListener("click", () => hideFileDraft());
fileDraftSend.addEventListener("click", async () => {
  const draft = state.fileDraft;
  if (!draft) return;
  try {
    await window.clawdoll.sendStagedFile({ stagedPath: draft.stagedPath, caption: fileDraftCaption.value.trim() });
    hideFileDraft();
  } catch {
    // ignore
  }
});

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

// Drag-and-drop files onto the Bubble to stage for sending.
// (This avoids issues with the click-through Live2D window.)
const dropOverlay = document.getElementById("drop-overlay") as HTMLElement;

shell.addEventListener("dragenter", (ev) => {
  ev.preventDefault();
  dropOverlay.classList.remove("is-hidden");
});

shell.addEventListener("dragover", (ev) => {
  ev.preventDefault();
  dropOverlay.classList.remove("is-hidden");
});

shell.addEventListener("dragleave", () => {
  dropOverlay.classList.add("is-hidden");
});

shell.addEventListener("drop", async (ev) => {
  ev.preventDefault();
  dropOverlay.classList.add("is-hidden");

  const dt = ev.dataTransfer;
  const file = dt?.files?.[0];
  const filePath = (file as any)?.path as string | undefined;
  if (!filePath) return;

  try {
    await window.clawdoll.stageFile({ filePath });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error("stageFile failed", e);
  }
});

window.clawdoll.onGatewayState((gatewayState) => {
  state.sessionKey = gatewayState.sessionKey;
});

window.clawdoll.onUiChatStatus((event) => {
  handleUiChatStatus(event);
});

window.clawdoll.onFileDraft((draft) => {
  showFileDraft(draft);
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

// Prevent the page from navigating when dropping images/files.
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => e.preventDefault());

void bootstrap();
