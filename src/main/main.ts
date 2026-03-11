import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { app, BrowserWindow, ipcMain, Menu, screen, shell, nativeImage } from "electron";
import { loadEnvFile, resolveLive2DModel3Path, resolveSessionKey } from "./env";
import {
  DEFAULT_BUBBLE_WINDOW_CONFIG,
  DEFAULT_TTS_SETTINGS,
  loadSettings,
  saveSettings,
  type ClawdollSettings
} from "./settings";
import { SecretStore } from "./keychain";
import { GatewayClient } from "./gatewayClient";
import { logMain, logMainError } from "./logging";
import { TtsService } from "./tts";
import type {
  AppSettingsSnapshot,
  BubbleWindowConfig,
  GatewayChatEvent,
  HoverSource,
  Live2DRendererConfig,
  SetHoverStateInput,
  TtsSettings,
  UiChatStatusEvent,
  WindowStateSnapshot
} from "../shared/contracts";
import { deriveChatSummary, extractMessageText } from "../shared/chatText";
import { resolveLive2DAssetPaths, startLive2DServer, type Live2DServerHandle } from "./live2dServer";

let dollWindow: BrowserWindow | null = null;
let bubbleWindow: BrowserWindow | null = null;
let drawerWindow: BrowserWindow | null = null;
let bubbleHideTimer: NodeJS.Timeout | null = null;
let bubblePinned = false;
let bubbleChatTimer: NodeJS.Timeout | null = null;
let live2dServer: Live2DServerHandle | null = null;
let live2dRendererConfig: Live2DRendererConfig | null = null;
let live2dTransform = { scale: 1, offsetX: 0, offsetY: 0 };
let live2dModel3JsonPath: string | null = null;
let userDataPathRef = "";

// Optional: manage a local GPT-SoVITS api_v2.py process from ClawDoll.
let gptSovitsProc: ChildProcess | null = null;
let gptSovitsStopping = false;
let gptSovitsWebuiProc: ChildProcess | null = null;
let gptSovitsStarting: Promise<void> | null = null;

function getGptSovitsBaseUrl(): string {
  return (process.env.CLAWDOLL_GPTSOVITS_URL || "http://127.0.0.1:9880").replace(/\/$/, "");
}

function shouldManageGptSovits(): boolean {
  // Default: managed (so enabling TTS starts the local API automatically)
  return (process.env.CLAWDOLL_GPTSOVITS_MANAGED || "true").toLowerCase() !== "false";
}

function resolveGptSovitsPython(): string {
  // Allow override; otherwise use the Miniforge env we installed.
  return (
    process.env.CLAWDOLL_GPTSOVITS_PYTHON ||
    "/opt/homebrew/Caskroom/miniforge/base/envs/GPTSoVits/bin/python"
  );
}

function resolveGptSovitsRoot(): string {
  return (
    process.env.CLAWDOLL_GPTSOVITS_ROOT ||
    "/Users/sunjc/Openclaw_workspace/gpt-sovits-mac/GPT-SoVITS"
  );
}

function startGptSovitsApi(): void {
  if (!shouldManageGptSovits()) return;
  if (gptSovitsProc && !gptSovitsProc.killed && gptSovitsProc.exitCode == null) return;

  const root = resolveGptSovitsRoot();
  const python = resolveGptSovitsPython();

  const url = new URL(getGptSovitsBaseUrl());
  const host = url.hostname || "127.0.0.1";
  const port = url.port || "9880";

  const args = [
    "api_v2.py",
    "-a",
    host,
    "-p",
    String(port),
    "-c",
    "GPT_SoVITS/configs/tts_infer.yaml"
  ];

  logMain("tts", "starting GPT-SoVITS api_v2", { python, root, host, port });
  gptSovitsProc = spawn(python, args, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      // Keep it local-only unless user explicitly points to 0.0.0.0
      // Also disable g2pw by default (we patched chinese2.py to read env).
      is_g2pw: process.env.is_g2pw || "False"
    }
  });

  gptSovitsProc.stdout?.on("data", (buf) => {
    logMain("gptsovits", "stdout", { text: String(buf).trim().slice(0, 800) });
  });
  gptSovitsProc.stderr?.on("data", (buf) => {
    logMainError("gptsovits", "stderr", { text: String(buf).trim().slice(0, 800) });
  });
  gptSovitsProc.once("exit", (code, signal) => {
    logMain("gptsovits", "api_v2 exited", { code, signal });
    gptSovitsProc = null;
  });
}

function stopGptSovitsApi(): void {
  if (!shouldManageGptSovits()) return;
  const proc = gptSovitsProc;
  if (!proc) return;
  gptSovitsStopping = true;
  try {
    proc.kill("SIGTERM");
  } catch {
    // ignore
  }
  // Clear the flag once the process actually exits.
  proc.once("exit", () => {
    gptSovitsStopping = false;
  });
}

async function waitForGptSovitsReady(timeoutMs = 15000): Promise<void> {
  const base = getGptSovitsBaseUrl();
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;

  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/docs`, { method: "GET" });
      if (r.ok) return;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  throw new Error(`GPT-SoVITS API not ready at ${base} (timeout). Last error: ${String((lastErr as any)?.message || lastErr)}`);
}

async function restartGptSovitsApi(): Promise<void> {
  if (!shouldManageGptSovits()) return;
  const proc = gptSovitsProc;
  if (proc && proc.exitCode == null && !proc.killed) {
    stopGptSovitsApi();
  }

  // Wait for port to free and process to exit.
  const waitExit = proc
    ? new Promise<void>((resolve) => proc.once("exit", () => resolve()))
    : Promise.resolve();
  await Promise.race([waitExit, new Promise<void>((r) => setTimeout(r, 3000))]);

  startGptSovitsApi();
  await waitForGptSovitsReady();
}

function getGptSovitsWebuiUrl(): string {
  return process.env.CLAWDOLL_GPTSOVITS_WEBUI_URL || "http://127.0.0.1:9874";
}

function startGptSovitsWebui(): void {
  // WebUI is optional and separate from api_v2.
  if (gptSovitsWebuiProc && !gptSovitsWebuiProc.killed && gptSovitsWebuiProc.exitCode == null) return;

  const root = resolveGptSovitsRoot();
  const python = resolveGptSovitsPython();

  logMain("tts", "starting GPT-SoVITS webui", { python, root, url: getGptSovitsWebuiUrl() });

  // Ensure WebUI binds to localhost and does not auto-open a browser window.
  gptSovitsWebuiProc = spawn(python, ["webui.py"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GPTSOVITS_WEBUI_BIND: process.env.GPTSOVITS_WEBUI_BIND || "127.0.0.1",
      GPTSOVITS_INBROWSER: process.env.GPTSOVITS_INBROWSER || "false",
      is_share: process.env.is_share || "False",
      // keep consistent with our lite install
      is_g2pw: process.env.is_g2pw || "False"
    }
  });

  gptSovitsWebuiProc.stdout?.on("data", (buf) => {
    logMain("gptsovits", "webui stdout", { text: String(buf).trim().slice(0, 800) });
  });
  gptSovitsWebuiProc.stderr?.on("data", (buf) => {
    logMainError("gptsovits", "webui stderr", { text: String(buf).trim().slice(0, 800) });
  });
  gptSovitsWebuiProc.once("exit", (code, signal) => {
    logMain("gptsovits", "webui exited", { code, signal });
    gptSovitsWebuiProc = null;
  });
}

let currentSettings: ClawdollSettings = {
  bubble: { ...DEFAULT_BUBBLE_WINDOW_CONFIG },
  tts: { ...DEFAULT_TTS_SETTINGS }
};
let bubblePinnedByChat = false;
const runSessionKeys = new Map<string, string>();
const hoverState: Record<HoverSource, boolean> = {
  doll: false,
  bubble: false
};
const windowState: WindowStateSnapshot = {
  clickThrough: false,
  alwaysOnTop: true
};
const BUBBLE_WINDOW_HEIGHT = 92;
const DEBUG_BUBBLE_WINDOW_BOUNDS = process.env.CLAWDOLL_DEBUG_BUBBLE === "1";
let bubbleWindowHeight = BUBBLE_WINDOW_HEIGHT;
let bubbleMovePersistTimer: NodeJS.Timeout | null = null;
let lastBubbleWindowBounds: Electron.Rectangle | null = null;
let isRestoringBubblePosition = false;

function isWindowAlive(candidate: BrowserWindow | null): candidate is BrowserWindow {
  return candidate !== null && !candidate.isDestroyed();
}

function rendererWindows(): BrowserWindow[] {
  return [dollWindow, bubbleWindow, drawerWindow].filter(isWindowAlive);
}

function overlayWindows(): BrowserWindow[] {
  return [dollWindow, bubbleWindow].filter(isWindowAlive);
}

function syncMenuState(): void {
  const menu = Menu.getApplicationMenu();
  const clickThroughItem = menu?.getMenuItemById("toggle-click-through");
  const alwaysOnTopItem = menu?.getMenuItemById("toggle-always-on-top");
  if (clickThroughItem) clickThroughItem.checked = windowState.clickThrough;
  if (alwaysOnTopItem) alwaysOnTopItem.checked = windowState.alwaysOnTop;
}

function broadcast(channel: string, payload: unknown, windows = rendererWindows()): void {
  for (const window of windows) {
    window.webContents.send(channel, payload);
  }
}

function isNoModelMode(): boolean {
  return live2dRendererConfig === null;
}

function settingsSnapshot(): AppSettingsSnapshot {
  return {
    live2dModel3JsonPath: currentSettings.live2dModel3JsonPath,
    bubble: { ...currentSettings.bubble },
    tts: { ...currentSettings.tts },
    noModelMode: isNoModelMode(),
    sessionKey: currentSettings.sessionKey
  };
}

function persistSettings(): void {
  if (!userDataPathRef) return;
  saveSettings(userDataPathRef, currentSettings);
}

function broadcastSettings(): void {
  broadcast("settings:update", settingsSnapshot());
}

function sendWindowState(): void {
  broadcast("window:state", windowState);
}

function syncOverlayWindowState(): void {
  if (isWindowAlive(dollWindow)) {
    dollWindow.setIgnoreMouseEvents(windowState.clickThrough, { forward: true });
  }

  for (const window of overlayWindows()) {
    if (windowState.alwaysOnTop) {
      const level = window === bubbleWindow ? "pop-up-menu" : "floating";
      window.setAlwaysOnTop(true, level as any);
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } else {
      window.setAlwaysOnTop(false);
      window.setVisibleOnAllWorkspaces(false);
    }
  }
}

function applyClickThrough(enabled: boolean): WindowStateSnapshot {
  windowState.clickThrough = enabled;
  syncOverlayWindowState();
  syncMenuState();
  sendWindowState();
  return { ...windowState };
}

function applyAlwaysOnTop(enabled: boolean): WindowStateSnapshot {
  windowState.alwaysOnTop = enabled;
  syncOverlayWindowState();
  syncMenuState();
  sendWindowState();
  return { ...windowState };
}

function clearBubbleHideTimer(): void {
  if (bubbleHideTimer) {
    clearTimeout(bubbleHideTimer);
    bubbleHideTimer = null;
  }
}

function clearBubbleChatTimer(): void {
  if (bubbleChatTimer) {
    clearTimeout(bubbleChatTimer);
    bubbleChatTimer = null;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

let bubbleWindowWidth = 520;
function applyBubbleWindowBounds(): void {
  if (!isWindowAlive(bubbleWindow)) return;
  bubbleWindow.setSize(bubbleWindowWidth, bubbleWindowHeight, false);
}

function scheduleBubbleWindowPositionPersist(): void {
  if (bubbleMovePersistTimer) {
    clearTimeout(bubbleMovePersistTimer);
  }
  bubbleMovePersistTimer = setTimeout(() => {
    bubbleMovePersistTimer = null;
    persistSettings();
  }, 250);
}

function captureBubbleWindowBounds(reason: string, persistPosition: boolean): void {
  if (!isWindowAlive(bubbleWindow)) return;

  const bounds = bubbleWindow.getBounds();
  lastBubbleWindowBounds = { ...bounds };
  currentSettings = {
    ...currentSettings,
    bubbleWindow: { x: bounds.x, y: bounds.y }
  };

  if (persistPosition) {
    scheduleBubbleWindowPositionPersist();
  }

  if (DEBUG_BUBBLE_WINDOW_BOUNDS) {
    logMain("bubble", "captured bounds", { reason, ...bounds });
  }
}


function shouldKeepBubbleVisible(): boolean {
  return bubblePinned || bubblePinnedByChat || isNoModelMode();
}

function releaseBubbleAfter(delayMs: number): void {
  clearBubbleChatTimer();
  bubbleChatTimer = setTimeout(() => {
    bubblePinnedByChat = false;
    if (!hoverState.doll && !hoverState.bubble && !isNoModelMode()) {
      bubbleWindow?.hide();
    }
  }, delayMs);
}

let bubblePositionRAF: NodeJS.Timeout | null = null;
function updateBubblePositionImmediate(): void {
  if (!isWindowAlive(dollWindow) || !isWindowAlive(bubbleWindow)) return;

  const dollBounds = dollWindow.getBounds();
  const bubbleBounds = bubbleWindow.getBounds();
  // Clamp to the display that contains the doll (full-screen bounds, not workArea).
  // This keeps bubble + doll positioning consistent across multiple monitors.
  const workArea = screen.getDisplayMatching(dollBounds).bounds;
  const baseX = dollBounds.x + Math.round((dollBounds.width - bubbleBounds.width) / 2);
  // Allow slight off-screen positioning so the user can push the bubble further on edge monitors.
  const offscreenAllowance = 200;
  const x = clamp(
    baseX + currentSettings.bubble.offsetX,
    workArea.x - offscreenAllowance,
    workArea.x + workArea.width - bubbleBounds.width + offscreenAllowance
  );
  // Place the bubble one extra bubble-height higher (closer to the doll), per UX request.
  const preferredY = dollBounds.y + dollBounds.height - bubbleBounds.height * 2 - 10;
  const y = clamp(
    preferredY + currentSettings.bubble.offsetY,
    workArea.y - offscreenAllowance,
    workArea.y + workArea.height - bubbleBounds.height + offscreenAllowance
  );

  bubbleWindow.setPosition(x, y, false);
}

function updateBubblePosition(): void {
  // Bubble is user-positioned now; do not auto-follow the doll.
}

function updateDrawerPosition(): void {
  // Fully unbound: the Controls window should not be forced adjacent to the doll.
  // Users can place it anywhere; we keep whatever position macOS/Electron already has.
}

function ensureBubbleWindow(): BrowserWindow {
  if (isWindowAlive(bubbleWindow)) {
    return bubbleWindow;
  }

  bubbleWindow = new BrowserWindow({
    width: bubbleWindowWidth,
    height: bubbleWindowHeight,
    minWidth: 120,
    minHeight: 44,
    maxWidth: 1200,
    maxHeight: 420,
    transparent: true,
    frame: false,
    resizable: false,
    show: false,
    backgroundColor: "#00000000",
    hasShadow: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist/preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  bubbleWindow.setFullScreenable(false);
  bubbleWindow.loadFile(path.join(app.getAppPath(), "src/renderer/bubble.html")).catch((error) => {
    logMainError("main", "Failed to load bubble renderer", error);
  });
  bubbleWindow.once("ready-to-show", () => {
    applySavedBubblePosition();
  });
  bubbleWindow.on("move", () => {
    // Ignore move events caused by our own restore logic or macOS show-time adjustments.
    if (isRestoringBubblePosition) return;
    captureBubbleWindowBounds("move", true);
  });

  bubbleWindow.on("resize", () => {
    captureBubbleWindowBounds("resize", false);
  });

  bubbleWindow.on("closed", () => {
    if (bubbleMovePersistTimer) {
      clearTimeout(bubbleMovePersistTimer);
      bubbleMovePersistTimer = null;
    }
    lastBubbleWindowBounds = null;
    bubbleWindow = null;
    hoverState.bubble = false;
  });

  syncOverlayWindowState();
  return bubbleWindow;
}

function applySavedBubblePosition(): void {
  if (!isWindowAlive(bubbleWindow)) return;
  const pos = currentSettings.bubbleWindow ?? lastBubbleWindowBounds;
  if (!pos) return;

  // Clamp the saved position to the doll's display bounds.
  const bubbleBounds = bubbleWindow.getBounds();
  const displayBounds = isWindowAlive(dollWindow)
    ? screen.getDisplayMatching(dollWindow.getBounds()).bounds
    : screen.getPrimaryDisplay().bounds;
  const offscreenAllowance = 200;

  const x = clamp(
    pos.x,
    displayBounds.x - offscreenAllowance,
    displayBounds.x + displayBounds.width - bubbleBounds.width + offscreenAllowance
  );
  const y = clamp(
    pos.y,
    displayBounds.y - offscreenAllowance,
    displayBounds.y + displayBounds.height - bubbleBounds.height + offscreenAllowance
  );

  // Lock out move-persist while we restore position.
  isRestoringBubblePosition = true;
  bubbleWindow.setPosition(x, y, false);
  setTimeout(() => {
    isRestoringBubblePosition = false;
  }, 150);
}

function showBubbleWindow(): void {
  clearBubbleHideTimer();
  const window = ensureBubbleWindow();
  if (!window.isVisible()) {
    applySavedBubblePosition();
    window.showInactive();
    // macOS may "helpfully" nudge frameless windows into workArea on show;
    // immediately re-apply our saved position to override that behavior.
    applySavedBubblePosition();
  }
}

function scheduleBubbleHide(): void {
  clearBubbleHideTimer();
  bubbleHideTimer = setTimeout(() => {
    if (hoverState.doll || hoverState.bubble || shouldKeepBubbleVisible()) return;
    bubbleWindow?.hide();
  }, 420);
}

function updateHoverState(input: SetHoverStateInput): void {
  hoverState[input.source] = input.hovering;
  if (input.hovering) {
    showBubbleWindow();
    return;
  }

  if (!hoverState.doll && !hoverState.bubble) {
    scheduleBubbleHide();
  }
}

function applyNoModelModeBehavior(): void {
  if (isNoModelMode()) {
    applyClickThrough(true);
    showBubbleWindow();
    return;
  }

  applyClickThrough(false);
  if (!hoverState.doll && !hoverState.bubble && !bubblePinnedByChat) {
    bubbleWindow?.hide();
  }
}

function setBubbleConfig(input: Partial<BubbleWindowConfig>): BubbleWindowConfig {
  currentSettings = {
    ...currentSettings,
    bubble: {
      offsetX: clamp(Math.round(input.offsetX ?? currentSettings.bubble.offsetX), -3000, 3000),
      offsetY: clamp(Math.round(input.offsetY ?? currentSettings.bubble.offsetY), -3000, 3000),
      width: 240
    }
  };
  persistSettings();
  applyBubbleWindowBounds();
  broadcastSettings();
  return { ...currentSettings.bubble };
}

async function applyGptSovitsWeightsIfNeeded(next: TtsSettings, prev: TtsSettings): Promise<void> {
  const base = getGptSovitsBaseUrl();

  // Ensure API is up if we're managing it.
  if (next.enabled) {
    startGptSovitsApi();
  }

  // If model version changed, restart the API (version is baked into tts_infer.yaml at startup).
  if (next.modelVersion && next.modelVersion !== prev.modelVersion) {
    logMain("tts", "model version changed; restarting GPT-SoVITS API", {
      from: prev.modelVersion,
      to: next.modelVersion
    });
    await restartGptSovitsApi();
  } else if (next.enabled) {
    // Ensure API is up before applying weights.
    startGptSovitsApi();
    await waitForGptSovitsReady();
  }

  // Switch GPT weights
  if (next.gptWeightsPath && next.gptWeightsPath !== prev.gptWeightsPath) {
    const url = `${base}/set_gpt_weights?weights_path=${encodeURIComponent(next.gptWeightsPath)}`;
    logMain("tts", "applying GPT weights", { url, weights: next.gptWeightsPath });
    const r = await fetch(url);
    const body = await r.text().catch(() => "");
    if (!r.ok) throw new Error(body || `HTTP ${r.status}`);
  }

  // Switch SoVITS weights
  if (next.sovitsWeightsPath && next.sovitsWeightsPath !== prev.sovitsWeightsPath) {
    const url = `${base}/set_sovits_weights?weights_path=${encodeURIComponent(next.sovitsWeightsPath)}`;
    logMain("tts", "applying SoVITS weights", { url, weights: next.sovitsWeightsPath });
    const r = await fetch(url);
    const body = await r.text().catch(() => "");
    if (!r.ok) throw new Error(body || `HTTP ${r.status}`);
  }
}

function setTtsSettings(input: Partial<TtsSettings>, tts: TtsService): TtsSettings {
  const prevEnabled = currentSettings.tts.enabled;
  const prev = { ...currentSettings.tts };

  currentSettings = {
    ...currentSettings,
    tts: {
      enabled: typeof input.enabled === "boolean" ? input.enabled : currentSettings.tts.enabled,
      voice: typeof input.voice === "string" ? input.voice.trim() : currentSettings.tts.voice,
      rate:
        typeof input.rate === "number"
          ? clamp(Math.round(input.rate), 120, 360)
          : currentSettings.tts.rate,
      gptWeightsPath:
        typeof (input as any).gptWeightsPath === "string"
          ? (input as any).gptWeightsPath.trim() || undefined
          : currentSettings.tts.gptWeightsPath,
      sovitsWeightsPath:
        typeof (input as any).sovitsWeightsPath === "string"
          ? (input as any).sovitsWeightsPath.trim() || undefined
          : currentSettings.tts.sovitsWeightsPath,
      modelVersion:
        typeof (input as any).modelVersion === "string"
          ? ((input as any).modelVersion.trim() as any) || currentSettings.tts.modelVersion
          : currentSettings.tts.modelVersion
    }
  };

  persistSettings();
  broadcastSettings();

  // When toggling TTS, also manage GPT-SoVITS API lifecycle (optional).
  if (currentSettings.tts.enabled && !prevEnabled) {
    startGptSovitsApi();
  }

  // Apply weights asynchronously (after API is started).
  void applyGptSovitsWeightsIfNeeded(currentSettings.tts, prev).catch((err) => {
    logMainError("tts", "Failed to apply GPT-SoVITS weights", {
      message: err instanceof Error ? err.message : String(err)
    });
  });

  if (!currentSettings.tts.enabled) {
    tts.stop();
    stopGptSovitsApi();
  }

  return { ...currentSettings.tts };
}

function clampTtsText(text: string, maxLength = 500): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return normalized.slice(0, Math.max(0, maxLength)).trimEnd();
}

// RunIds for internal ClawDoll requests (e.g., TTS summaries) so we can treat UI/TTS differently.
const internalTtsSummaryRuns = new Set<string>();

function buildTtsSummaryRequest(fullText: string): string {
  return [
    "[clawdoll:tts_summary]",
    "lang=auto",
    "max_sentences=2",
    "max_zh_chars=40",
    "max_en_chars=120",
    "style=cute",
    "",
    "<full_text>",
    fullText,
    "</full_text>",
    "[/clawdoll:tts_summary]"
  ].join("\n");
}

async function requestTtsSummary(gateway: GatewayClient, sessionKey: string, fullText: string): Promise<string | null> {
  const message = buildTtsSummaryRequest(fullText);
  const ack = await gateway.sendChat({ sessionKey, message, deliver: false, timeoutMs: 120000 });
  const runId = ack.runId || null;
  if (runId) internalTtsSummaryRuns.add(runId);
  return runId;
}

function deriveUiChatStatus(payload: unknown, fallbackSessionKey: string): UiChatStatusEvent | null {
  const event = payload as GatewayChatEvent;
  if (!event?.runId) return null;

  const sessionKey = event.sessionKey || runSessionKeys.get(event.runId) || fallbackSessionKey;
  if (!sessionKey) return null;

  const text =
    event.state === "error"
      ? event.errorMessage || extractMessageText(event.message) || "Gateway run failed."
      : extractMessageText(event.message);
  // If upstream emitted control tokens, suppress them.
  const effectiveText = ["NO_REPLY", "HEARTBEAT_OK"].includes(text.trim()) ? "" : text;
  const normalizedText = text.trim();
  // Filter control tokens from upstream (these shouldn't be shown to users).
  const visibleText = ["NO_REPLY", "HEARTBEAT_OK"].includes(normalizedText) ? "" : text;
  const isInternalTts = internalTtsSummaryRuns.has(event.runId);
  const finalLike = ["final", "aborted", "error"].includes(event.state);
  const summary =
    visibleText && finalLike
      ? isInternalTts
        ? visibleText.replace(/\s+/g, " ").trim()
        : deriveChatSummary(visibleText)
      : undefined;

  return {
    runId: event.runId,
    sessionKey,
    state: event.state,
    text: effectiveText || undefined,
    summary
  };
}

function broadcastUiChatStatus(event: UiChatStatusEvent): void {
  logMain("ui", "chat status broadcast", {
    runId: event.runId,
    state: event.state,
    sessionKey: event.sessionKey,
    hasSummary: Boolean(event.summary),
    textLength: event.text?.length ?? 0
  });
  broadcast("ui:chat-status", event, [dollWindow, bubbleWindow, drawerWindow].filter(isWindowAlive));

  // When TTS is enabled we prefer to show the bubble once audio actually starts,
  // to avoid showing an empty/early bubble.
  const ttsMode = currentSettings.tts.enabled;
  const isInternalTts = internalTtsSummaryRuns.has(event.runId);

  if (event.state === "ack" || event.state === "delta") {
    clearBubbleChatTimer();
    bubblePinnedByChat = true;
    if (!ttsMode) {
      showBubbleWindow();
    }
    return;
  }

  // For internal TTS summary runs, we want the bubble visible at final even if
  // there was no audio (Option B).
  if (ttsMode && isInternalTts && event.state === "final") {
    showBubbleWindow();
  }

  if (!ttsMode) {
    showBubbleWindow();
  }

  releaseBubbleAfter(event.state === "final" ? 5200 : 3600);
}

function ensureDrawerWindow(): BrowserWindow {
  if (isWindowAlive(drawerWindow)) {
    return drawerWindow;
  }

  drawerWindow = new BrowserWindow({
    width: 460,
    height: 760,
    minWidth: 420,
    minHeight: 620,
    show: false,
    backgroundColor: "#10161f",
    title: "ClawDoll Controls",
    // Use the native macOS titlebar/traffic-lights to avoid content being hidden underneath.
    titleBarStyle: "default",
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist/preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  drawerWindow.loadFile(path.join(app.getAppPath(), "src/renderer/drawer.html")).catch((error) => {
    logMainError("main", "Failed to load drawer renderer", error);
  });
  drawerWindow.once("ready-to-show", () => {
    drawerWindow?.show();
  });
  drawerWindow.on("closed", () => {
    drawerWindow = null;
  });

  return drawerWindow;
}

function openDrawerWindow(): void {
  const window = ensureDrawerWindow();
  window.show();
  window.focus();
}

function buildMenu(gateway: GatewayClient): void {
  const template = Menu.buildFromTemplate([
    {
      label: "ClawDoll",
      submenu: [
        {
          label: "Open Controls",
          accelerator: "CmdOrCtrl+Shift+D",
          click: () => {
            openDrawerWindow();
          }
        },
        {
          label: "Show Bubble",
          accelerator: "CmdOrCtrl+Shift+B",
          click: () => {
            showBubbleWindow();
          }
        },
        { type: "separator" },
        {
          label: "Reconnect Gateway",
          accelerator: "CmdOrCtrl+Shift+R",
          click: () => {
            gateway.connect().catch(() => {
              // Error state is emitted separately.
            });
          }
        },
        { type: "separator" },
        {
          id: "toggle-click-through",
          label: "Toggle Click-Through",
          type: "checkbox",
          checked: windowState.clickThrough,
          accelerator: "CmdOrCtrl+Shift+C",
          click: (menuItem) => {
            applyClickThrough(menuItem.checked);
          }
        },
        {
          id: "toggle-always-on-top",
          label: "Toggle Always On Top",
          type: "checkbox",
          checked: windowState.alwaysOnTop,
          accelerator: "CmdOrCtrl+Shift+A",
          click: (menuItem) => {
            applyAlwaysOnTop(menuItem.checked);
          }
        },
        { type: "separator" },
        { role: "quit" }
      ]
    }
  ]);
  Menu.setApplicationMenu(template);
}

function createDollWindow(gateway: GatewayClient): void {
  const initialWidth = (currentSettings.dollWindow as any)?.width ?? 420;
  const initialHeight = (currentSettings.dollWindow as any)?.height ?? 540;
  const initialX = (currentSettings.dollWindow as any)?.x;
  const initialY = (currentSettings.dollWindow as any)?.y;

  dollWindow = new BrowserWindow({
    width: initialWidth,
    height: initialHeight,
    ...(typeof initialX === "number" && typeof initialY === "number" ? { x: initialX, y: initialY } : {}),
    minWidth: 60,
    minHeight: 60,
    transparent: true,
    frame: false,
    // Disable native resize handles (the Controls panel manages size).
    resizable: false,
    show: false,
    backgroundColor: "#00000000",
    hasShadow: false,
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist/preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  dollWindow.setFullScreenable(false);
  // macOS: enforce no native resize affordance/corners.
  dollWindow.setResizable(false);
  dollWindow.setHasShadow(false);

  dollWindow.loadFile(path.join(app.getAppPath(), "src/renderer/doll.html")).catch((error) => {
    logMainError("main", "Failed to load doll renderer", error);
  });
  dollWindow.once("ready-to-show", () => {
    // Re-assert after show (some macOS/Electron combos re-enable resize hit regions).
    dollWindow?.setResizable(false);
    dollWindow?.setHasShadow(false);
    dollWindow?.showInactive();
  });
  dollWindow.on("focus", () => {
    showBubbleWindow();
  });
  dollWindow.on("move", () => {
    if (!dollWindow) return;
    const bounds = dollWindow.getBounds();
    currentSettings = {
      ...currentSettings,
      dollWindow: { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y } as any
    };
    persistSettings();
    broadcastSettings();
    updateDrawerPosition();
  });
  dollWindow.on("resize", () => {
    if (!dollWindow) return;
    const bounds = dollWindow.getBounds();
    currentSettings = {
      ...currentSettings,
      dollWindow: { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y } as any
    };
    persistSettings();
    broadcastSettings();
    updateDrawerPosition();
  });
  dollWindow.on("closed", () => {
    dollWindow = null;
    hoverState.doll = false;
    bubbleWindow?.close();
    drawerWindow?.close();
    clearBubbleHideTimer();
  });

  syncOverlayWindowState();
  ensureBubbleWindow();

  gateway.refreshBootstrapState().catch(() => {
    // Ignore bootstrap refresh failures here.
  });
}

async function main(): Promise<void> {
  await app.whenReady();
  loadEnvFile(app.getAppPath());

  userDataPathRef = app.getPath("userData");

  // Optional: Live2D asset server (priority: env var > persisted settings).
  currentSettings = loadSettings(userDataPathRef);
  // Apply persisted live2d transform
  if (currentSettings.live2dTransform) {
    live2dTransform = { ...currentSettings.live2dTransform };
  }
  const model3Path = resolveLive2DModel3Path(app.getAppPath()) || currentSettings.live2dModel3JsonPath || null;
  if (model3Path) {
    live2dModel3JsonPath = model3Path;
    currentSettings = {
      ...currentSettings,
      live2dModel3JsonPath: model3Path
    };
    const live2dAssetPaths = resolveLive2DAssetPaths(model3Path, app.getAppPath());
    if (live2dAssetPaths) {
      live2dServer = await startLive2DServer(live2dAssetPaths);
      live2dRendererConfig = live2dServer.config;
    } else {
      live2dRendererConfig = null;
    }
  }
  persistSettings();
  const secrets = new SecretStore(path.join(userDataPathRef, "secrets.json"));
  // If TTS is enabled, ensure GPT-SoVITS api is up (optional managed mode)
  // and apply any persisted weight overrides.
  if (currentSettings.tts.enabled) {
    startGptSovitsApi();
    void applyGptSovitsWeightsIfNeeded(currentSettings.tts, { enabled: true, voice: "", rate: 180 }).catch((err) => {
      logMainError("tts", "Failed to apply GPT-SoVITS weights on startup", {
        message: err instanceof Error ? err.message : String(err)
      });
    });
  }

  const tts = new TtsService({
    onState: (state) => {
      broadcast("tts:state", state, [dollWindow, drawerWindow].filter(isWindowAlive));
    },
    onAudioStart: () => {
      // When TTS is enabled, show the bubble only once audio actually starts.
      showBubbleWindow();
    }
  });
  const gateway = new GatewayClient({
    userDataPath: userDataPathRef,
    secrets,
    resolveSessionKey: () => currentSettings.sessionKey || resolveSessionKey(),
    onEvent: (event) => {
      broadcast("gateway:event", event, [bubbleWindow, drawerWindow].filter(isWindowAlive));
      if (event.event === "chat") {
        const uiEvent = deriveUiChatStatus(event.payload, gateway.getState().sessionKey);
        if (uiEvent) {
          // Scope TTS + summary behavior to the currently selected session only.
          if (currentSettings.sessionKey && uiEvent.sessionKey !== currentSettings.sessionKey) {
            return;
          }

          const isInternalTts = internalTtsSummaryRuns.has(uiEvent.runId);

          if (["final", "aborted", "error"].includes(uiEvent.state)) {
            runSessionKeys.delete(uiEvent.runId);
          } else {
            runSessionKeys.set(uiEvent.runId, uiEvent.sessionKey);
          }

          // UI behavior:
          // - For normal runs, we suppress the FINAL UI update when TTS is enabled,
          //   because we want the bubble to show the short TTS summary instead.
          // - For internal TTS summary runs, we do broadcast.
          const suppressFinalUi =
            currentSettings.tts.enabled && uiEvent.state === "final" && !isInternalTts;

          if (!suppressFinalUi) {
            broadcastUiChatStatus(uiEvent);
          }

          // TTS behavior:
          // - Only speak internal TTS summary runs.
          if (uiEvent.state === "final" && currentSettings.tts.enabled && isInternalTts) {
            const spokenText = clampTtsText(uiEvent.text || "", 220);
            if (spokenText) {
              tts.speakWithSettings(spokenText, currentSettings.tts);
            }
          }

          // When a normal run finishes, request a short internal summary for bubble+TTS.
          if (uiEvent.state === "final" && currentSettings.tts.enabled && !isInternalTts) {
            void requestTtsSummary(gateway, uiEvent.sessionKey, uiEvent.text || "").catch((err) => {
              logMainError("tts", "Failed to request TTS summary", {
                message: err instanceof Error ? err.message : String(err)
              });
            });
          }
        }
      }
    },
    onState: (state) => {
      broadcast("gateway:state", state, [bubbleWindow, drawerWindow].filter(isWindowAlive));
    }
  });

  ipcMain.handle("gateway:get-bootstrap", async () => ({
    gateway: await gateway.refreshBootstrapState(),
    window: { ...windowState },
    live2d: live2dRendererConfig,
    live2dTransform,
    settings: settingsSnapshot()
  }));
  ipcMain.handle("tts:get-settings", () => ({ ...currentSettings.tts }));
  ipcMain.handle("tts:set-settings", (_event, input: Partial<TtsSettings>) => setTtsSettings(input, tts));
  ipcMain.handle("tts:speak-test", () => {
    return tts.speakWithSettings("ClawDoll voice test.", currentSettings.tts);
  });
  ipcMain.handle("tts:stop", () => {
    tts.stop();
  });

  ipcMain.handle("gptsovits:webui-open", async () => {
    startGptSovitsWebui();
    await shell.openExternal(getGptSovitsWebuiUrl());
  });

  ipcMain.handle("gptsovits:list-weights", async (_event, version?: string) => {
    const root = resolveGptSovitsRoot();
    const v = ["v2", "v2Pro", "v2ProPlus", "v4"].includes(String(version)) ? String(version) : "v2";
    const gptDir = path.join(root, `GPT_weights_${v}`);
    const sovitsDir = path.join(root, `SoVITS_weights_${v}`);

    const listFiles = (dir: string, ext: string): string[] => {
      try {
        if (!fs.existsSync(dir)) return [];
        return fs
          .readdirSync(dir)
          .filter((name: string) => name.toLowerCase().endsWith(ext))
          .map((name: string) => path.join(dir, name))
          .sort();
      } catch {
        return [];
      }
    };

    return {
      gpt: listFiles(gptDir, ".ckpt"),
      sovits: listFiles(sovitsDir, ".pth")
    };
  });

  ipcMain.handle("live2d:import-model", async () => {
    const { dialog } = await import("electron");
    const result = await dialog.showOpenDialog({
      title: "Choose a Live2D .model3.json",
      properties: ["openFile"],
      filters: [{ name: "Live2D Model", extensions: ["json"] }]
    });
    if (result.canceled || !result.filePaths?.[0]) {
      return { ok: false };
    }

    const picked = result.filePaths[0];
    live2dModel3JsonPath = picked;
    currentSettings = {
      ...currentSettings,
      live2dModel3JsonPath: picked
    };

    // restart server
    await live2dServer?.close();
    live2dServer = null;
    live2dRendererConfig = null;

    const live2dAssetPaths = resolveLive2DAssetPaths(picked, app.getAppPath());
    if (live2dAssetPaths) {
      live2dServer = await startLive2DServer(live2dAssetPaths);
      live2dRendererConfig = live2dServer.config;
      persistSettings();
      broadcastSettings();
      applyNoModelModeBehavior();
      // Reload doll to mount the new model.
      dollWindow?.webContents.reloadIgnoringCache();
      return { ok: true, path: picked };
    }

    // If invalid, clear persisted setting.
    live2dModel3JsonPath = null;
    currentSettings = {
      ...currentSettings,
      live2dModel3JsonPath: undefined
    };
    persistSettings();
    broadcastSettings();
    applyNoModelModeBehavior();
    dollWindow?.webContents.reloadIgnoringCache();
    return { ok: false, error: "Invalid model3.json" };
  });

  ipcMain.handle("live2d:set-transform", (_event, input: Partial<typeof live2dTransform>) => {
    live2dTransform = {
      scale: typeof input.scale === "number" ? input.scale : live2dTransform.scale,
      offsetX: typeof input.offsetX === "number" ? clamp(Math.round(input.offsetX), -800, 800) : live2dTransform.offsetX,
      offsetY: typeof input.offsetY === "number" ? clamp(Math.round(input.offsetY), -800, 800) : live2dTransform.offsetY
    };
    currentSettings = { ...currentSettings, live2dTransform: { ...live2dTransform } };
    persistSettings();
    broadcastSettings();
    broadcast("live2d:transform", live2dTransform, [dollWindow].filter(isWindowAlive));
    return live2dTransform;
  });

  ipcMain.handle("live2d:reset-transform", () => {
    live2dTransform = { scale: 1, offsetX: 0, offsetY: 0 };
    currentSettings = { ...currentSettings, live2dTransform: { ...live2dTransform } };
    persistSettings();
    broadcastSettings();
    broadcast("live2d:transform", live2dTransform, [dollWindow].filter(isWindowAlive));
    return live2dTransform;
  });
  ipcMain.handle("settings:set-bubble-config", (_event, input: Partial<BubbleWindowConfig>) => setBubbleConfig(input));

  ipcMain.handle("window:set-doll-size", (_event, input: { width: number; height: number }) => {
    if (!isWindowAlive(dollWindow)) return { width: 0, height: 0 };
    const width = Math.round(Math.min(Math.max(input.width, 60), 960));
    const height = Math.round(Math.min(Math.max(input.height, 60), 960));
    dollWindow.setSize(width, height, false);
    // Ensure macOS doesn't show resize corners even after programmatic resize.
    dollWindow.setResizable(false);
    dollWindow.setHasShadow(false);
    currentSettings = { ...currentSettings, dollWindow: { width, height } };
    persistSettings();
    broadcastSettings();
    updateBubblePosition();
    updateDrawerPosition();

    // Hint renderer to show bounds while resizing.
    dollWindow.webContents.send("ui:doll-resize-hint");

    return { width, height };
  });
  ipcMain.handle("gateway:connect", () => gateway.connect());
  ipcMain.handle("gateway:disconnect", () => gateway.disconnect());
  ipcMain.handle("gateway:history", (_event, limit?: number) => gateway.loadHistory(limit));
  ipcMain.handle("gateway:send", async (_event, input) => {
    const ack = await gateway.sendChat(input);
    const sessionKey =
      ack.sessionKey ||
      input?.sessionKey ||
      gateway.getState().sessionKey;

    if (ack.runId && sessionKey) {
      runSessionKeys.set(ack.runId, sessionKey);
      broadcastUiChatStatus({
        runId: ack.runId,
        sessionKey,
        state: "ack"
      });
    }

    return ack;
  });
  ipcMain.handle("gateway:abort", (_event, input) => gateway.abortChat(input));
  ipcMain.handle("gateway:sessions-list", (_event, activeMinutes?: number) => gateway.listSessions(activeMinutes));
  ipcMain.handle("gateway:set-session-key", async (_event, input: { sessionKey: string }) => {
    const next = (input?.sessionKey || "").trim();
    if (!next) return;
    currentSettings = { ...currentSettings, sessionKey: next };
    persistSettings();
    broadcastSettings();
    await gateway.disconnect();
    await gateway.connect();
  });
  ipcMain.handle("window:open-drawer", () => {
    openDrawerWindow();
  });
  ipcMain.handle("window:open-bubble", () => {
    showBubbleWindow();
  });
  ipcMain.handle("window:toggle-drawer", (_event, open: boolean) => {
    if (open) {
      openDrawerWindow();
      return;
    }
    drawerWindow?.hide();
  });

  ipcMain.handle("window:pin-bubble", (_event, open: boolean) => {
    bubblePinned = Boolean(open);
    if (bubblePinned) {
      showBubbleWindow();
    } else {
      // allow normal hover logic to hide it
      scheduleBubbleHide();
    }
  });

  // --- Drag-and-drop file staging (Scheme B: local staging + agent skill sends MEDIA) ---
  const stagingRoot = "/Users/sunjc/Openclaw_workspace/clawdoll_staging";

  ipcMain.handle("file:stage", async (_event, input: { filePath: string }) => {
    const filePath = (input?.filePath || "").trim();
    if (!filePath) throw new Error("Missing filePath");

    const stat = await fs.promises.stat(filePath);
    const name = path.basename(filePath);

    const id = randomUUID();
    const dir = path.join(stagingRoot, id);
    await fs.promises.mkdir(dir, { recursive: true });

    const stagedPath = path.join(dir, name);
    await fs.promises.copyFile(filePath, stagedPath);

    // Build a preview icon (macOS file icon) for the UI.
    let iconDataUrl: string | undefined;
    try {
      // Prefer app.getFileIcon when available; fall back to nativeImage.
      const icon = await app.getFileIcon(filePath, { size: "normal" });
      iconDataUrl = icon.toDataURL();
    } catch {
      try {
        iconDataUrl = nativeImage.createFromPath(filePath).toDataURL();
      } catch {
        // ignore
      }
    }

    const draft = { stagedPath, name, sizeBytes: stat.size, iconDataUrl };

    // Show bubble and push draft to UI.
    showBubbleWindow();
    if (isWindowAlive(bubbleWindow)) {
      bubbleWindow.webContents.send("ui:file-draft", draft);
    }

    return draft;
  });

  ipcMain.handle("file:send", async (_event, input: { stagedPath: string; caption?: string }) => {
    const stagedPath = (input?.stagedPath || "").trim();
    if (!stagedPath) throw new Error("Missing stagedPath");
    const caption = (input?.caption || "").trim();

    const message = [
      "[clawdoll:file]",
      `path=${stagedPath}`,
      `name=${path.basename(stagedPath)}`,
      caption ? `caption=${caption}` : "",
      "[/clawdoll:file]"
    ]
      .filter(Boolean)
      .join("\n");

    return gateway.sendChat({ message, deliver: true, timeoutMs: 180000 });
  });

  ipcMain.handle("window:set-bubble-window-width", (_event, input: { width: number }) => {
    bubbleWindowWidth = clamp(Math.round(input.width), 120, 1200);
    applyBubbleWindowBounds();
  });

  ipcMain.handle("window:set-bubble-window-size", (_event, input: { width: number; height: number }) => {
    if (!isWindowAlive(bubbleWindow)) return;

    const bounds = bubbleWindow.getBounds();
    const oldHeight = bounds.height;

    // Keep WIDTH stable; only adjust HEIGHT.
    bubbleWindowWidth = bounds.width;
    bubbleWindowHeight = clamp(Math.round(input.height), 44, 420);

    const heightDiff = bubbleWindowHeight - oldHeight;

    // Bottom-anchored resize: keep the bottom edge fixed on screen by shifting Y upward
    // when the height grows (and downward when it shrinks).
    if (heightDiff !== 0) {
      bubbleWindow.setBounds(
        {
          x: bounds.x,
          y: bounds.y - heightDiff,
          width: bubbleWindowWidth,
          height: bubbleWindowHeight
        },
        false
      );
    }
  });
  ipcMain.handle("overlay:set-hover-state", (_event, input: SetHoverStateInput) => {
    updateHoverState(input);
  });

  // Manual dragging (only when pointer is over the Live2D model)
  let dragAnchor: { startScreenX: number; startScreenY: number; startWinX: number; startWinY: number } | null = null;
  let pointerHitsModel = false;
  ipcMain.handle("overlay:set-hit", (_event, input: { hit: boolean }) => {
    pointerHitsModel = Boolean(input.hit);
    // If pointer is not on the model, let clicks pass through.
    if (isWindowAlive(dollWindow)) {
      dollWindow.setIgnoreMouseEvents(!pointerHitsModel, { forward: true });
    }
  });

  ipcMain.handle("overlay:drag-begin", (_event, input: { screenX: number; screenY: number }) => {
    if (!isWindowAlive(dollWindow)) return;
    if (!pointerHitsModel) return;
    const bounds = dollWindow.getBounds();
    dragAnchor = {
      startScreenX: input.screenX,
      startScreenY: input.screenY,
      startWinX: bounds.x,
      startWinY: bounds.y
    };
  });
  ipcMain.handle("overlay:drag-update", (_event, input: { screenX: number; screenY: number }) => {
    if (!dragAnchor || !isWindowAlive(dollWindow)) return;
    const dx = Math.round(input.screenX - dragAnchor.startScreenX);
    const dy = Math.round(input.screenY - dragAnchor.startScreenY);
    dollWindow.setPosition(dragAnchor.startWinX + dx, dragAnchor.startWinY + dy, false);
    updateBubblePosition();
    updateDrawerPosition();
  });
  ipcMain.handle("overlay:drag-end", () => {
    dragAnchor = null;
  });
  ipcMain.handle("window:toggle-click-through", () => {
    const next = !windowState.clickThrough;
    applyClickThrough(next);
    // Safety: when click-through is enabled, auto-open Controls so the user never gets trapped.
    if (next) openDrawerWindow();
    return { ...windowState };
  });
  ipcMain.handle("window:toggle-always-on-top", () => {
    applyAlwaysOnTop(!windowState.alwaysOnTop);
    return { ...windowState };
  });
  ipcMain.handle("app:quit", () => {
    app.quit();
  });

  buildMenu(gateway);
  createDollWindow(gateway);
  applyBubbleWindowBounds();
  broadcastSettings();
  applyNoModelModeBehavior();

  // UX: if no model is configured, open Controls so the user can import one.
  if (!live2dRendererConfig) {
    setTimeout(() => {
      openDrawerWindow();
    }, 400);
  }

  app.on("activate", () => {
    if (!dollWindow) {
      createDollWindow(gateway);
      applyBubbleWindowBounds();
      broadcastSettings();
      applyNoModelModeBehavior();
    } else {
      dollWindow.show();
      showBubbleWindow();
    }
  });
  app.on("before-quit", () => {
    tts.stop();
    void live2dServer?.close();
  });
}

main().catch((error) => {
  logMainError("main", "ClawDoll failed to start", error);
  app.quit();
});
