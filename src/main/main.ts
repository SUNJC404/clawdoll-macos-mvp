import path from "node:path";
import { app, BrowserWindow, ipcMain, Menu, screen } from "electron";
import { loadEnvFile, resolveLive2DModel3Path } from "./env";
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
let bubbleShowSyncTimer: NodeJS.Timeout | null = null;
let lastBubbleWindowBounds: Electron.Rectangle | null = null;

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
    noModelMode: isNoModelMode()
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

function syncBubbleWindowBoundsAfterShow(): void {
  if (bubbleShowSyncTimer) {
    clearTimeout(bubbleShowSyncTimer);
  }
  bubbleShowSyncTimer = setTimeout(() => {
    bubbleShowSyncTimer = null;
    captureBubbleWindowBounds("show", true);
  }, 80);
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
  // Use primary display bounds (full screen), not workArea, so edge clamping matches the visible screen.
  const workArea = screen.getPrimaryDisplay().bounds;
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
  if (!isWindowAlive(dollWindow) || !isWindowAlive(drawerWindow)) return;

  const dollBounds = dollWindow.getBounds();
  const drawerBounds = drawerWindow.getBounds();
  const workArea = screen.getDisplayMatching(dollBounds).workArea;
  const rightSideX = dollBounds.x + dollBounds.width + 16;
  const leftSideX = dollBounds.x - drawerBounds.width - 16;
  const fitsOnRight = rightSideX + drawerBounds.width <= workArea.x + workArea.width - 12;
  const x = fitsOnRight
    ? rightSideX
    : clamp(leftSideX, workArea.x + 12, workArea.x + workArea.width - drawerBounds.width - 12);
  const y = clamp(
    dollBounds.y,
    workArea.y + 12,
    workArea.y + workArea.height - drawerBounds.height - 12
  );

  drawerWindow.setPosition(x, y, false);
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
    captureBubbleWindowBounds("move", true);
  });

  bubbleWindow.on("show", () => {
    syncBubbleWindowBoundsAfterShow();
  });

  bubbleWindow.on("resize", () => {
    captureBubbleWindowBounds("resize", false);
  });

  bubbleWindow.on("closed", () => {
    if (bubbleMovePersistTimer) {
      clearTimeout(bubbleMovePersistTimer);
      bubbleMovePersistTimer = null;
    }
    if (bubbleShowSyncTimer) {
      clearTimeout(bubbleShowSyncTimer);
      bubbleShowSyncTimer = null;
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
  bubbleWindow.setPosition(pos.x, pos.y, false);
}

function showBubbleWindow(): void {
  clearBubbleHideTimer();
  const window = ensureBubbleWindow();
  if (!window.isVisible()) {
    applySavedBubblePosition();
    window.showInactive();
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

function setTtsSettings(input: Partial<TtsSettings>, tts: TtsService): TtsSettings {
  currentSettings = {
    ...currentSettings,
    tts: {
      enabled: typeof input.enabled === "boolean" ? input.enabled : currentSettings.tts.enabled,
      voice: typeof input.voice === "string" && input.voice.trim() ? input.voice.trim() : currentSettings.tts.voice,
      rate:
        typeof input.rate === "number"
          ? clamp(Math.round(input.rate), 120, 360)
          : currentSettings.tts.rate
    }
  };
  persistSettings();
  broadcastSettings();
  if (!currentSettings.tts.enabled) {
    tts.stop();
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

function deriveUiChatStatus(payload: unknown, fallbackSessionKey: string): UiChatStatusEvent | null {
  const event = payload as GatewayChatEvent;
  if (!event?.runId) return null;

  const sessionKey = event.sessionKey || runSessionKeys.get(event.runId) || fallbackSessionKey;
  if (!sessionKey) return null;

  const text =
    event.state === "error"
      ? event.errorMessage || extractMessageText(event.message) || "Gateway run failed."
      : extractMessageText(event.message);
  const summary = text && ["final", "aborted", "error"].includes(event.state) ? deriveChatSummary(text) : undefined;

  return {
    runId: event.runId,
    sessionKey,
    state: event.state,
    text: text || undefined,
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

  if (event.state === "ack" || event.state === "delta") {
    clearBubbleChatTimer();
    bubblePinnedByChat = true;
    showBubbleWindow();
    return;
  }

  showBubbleWindow();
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
    updateDrawerPosition();
    drawerWindow?.show();
  });
  drawerWindow.on("show", () => {
    updateDrawerPosition();
  });
  drawerWindow.on("closed", () => {
    drawerWindow = null;
  });

  return drawerWindow;
}

function openDrawerWindow(): void {
  const window = ensureDrawerWindow();
  updateDrawerPosition();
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
    resizable: true,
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
  dollWindow.loadFile(path.join(app.getAppPath(), "src/renderer/doll.html")).catch((error) => {
    logMainError("main", "Failed to load doll renderer", error);
  });
  dollWindow.once("ready-to-show", () => {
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
  const tts = new TtsService({
    onState: (state) => {
      broadcast("tts:state", state, [dollWindow, drawerWindow].filter(isWindowAlive));
    }
  });
  const gateway = new GatewayClient({
    userDataPath: userDataPathRef,
    secrets,
    onEvent: (event) => {
      broadcast("gateway:event", event, [bubbleWindow, drawerWindow].filter(isWindowAlive));
      if (event.event === "chat") {
        const uiEvent = deriveUiChatStatus(event.payload, gateway.getState().sessionKey);
        if (uiEvent) {
          if (["final", "aborted", "error"].includes(uiEvent.state)) {
            runSessionKeys.delete(uiEvent.runId);
          } else {
            runSessionKeys.set(uiEvent.runId, uiEvent.sessionKey);
          }
          broadcastUiChatStatus(uiEvent);
          if (uiEvent.state === "final" && currentSettings.tts.enabled) {
            const spokenText = clampTtsText(uiEvent.text || "");
            if (spokenText) {
              tts.speakWithSettings(spokenText, currentSettings.tts);
            }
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
      offsetX: typeof input.offsetX === "number" ? input.offsetX : live2dTransform.offsetX,
      offsetY: typeof input.offsetY === "number" ? input.offsetY : live2dTransform.offsetY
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
    currentSettings = { ...currentSettings, dollWindow: { width, height } };
    persistSettings();
    broadcastSettings();
    updateBubblePosition();
    updateDrawerPosition();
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
  ipcMain.handle("window:open-drawer", () => {
    openDrawerWindow();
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

  ipcMain.handle("window:set-bubble-window-width", (_event, input: { width: number }) => {
    bubbleWindowWidth = clamp(Math.round(input.width), 120, 1200);
    applyBubbleWindowBounds();
  });

  ipcMain.handle("window:set-bubble-window-size", (_event, input: { width: number; height: number }) => {
    if (!isWindowAlive(bubbleWindow)) return;

    const bounds = bubbleWindow.getBounds();
    // Keep WIDTH stable; only adjust HEIGHT. Do NOT reposition; macOS will otherwise look like it "jumps".
    bubbleWindowWidth = bounds.width;
    bubbleWindowHeight = clamp(Math.round(input.height), 44, 420);

    bubbleWindow.setSize(bubbleWindowWidth, bubbleWindowHeight, false);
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
