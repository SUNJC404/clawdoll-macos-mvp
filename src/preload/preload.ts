import { contextBridge, ipcRenderer } from "electron";
import type {
  AppSettingsSnapshot,
  ClawdollApi,
  GatewayEventEnvelope,
  GatewayStateSnapshot,
  Live2DTransform,
  UiChatStatusEvent,
  WindowStateSnapshot
} from "../shared/contracts";

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const api: ClawdollApi = {
  getBootstrap: () => ipcRenderer.invoke("gateway:get-bootstrap"),
  getTtsSettings: () => ipcRenderer.invoke("tts:get-settings"),
  setTtsSettings: (input) => ipcRenderer.invoke("tts:set-settings", input),
  speakTest: () => ipcRenderer.invoke("tts:speak-test"),
  stopTts: () => ipcRenderer.invoke("tts:stop"),
  openGptSovitsWebui: () => ipcRenderer.invoke("gptsovits:webui-open"),
  listGptSovitsWeights: (version?: string) => ipcRenderer.invoke("gptsovits:list-weights", version),
  setLive2DTransform: (input) => ipcRenderer.invoke("live2d:set-transform", input),
  resetLive2DTransform: () => ipcRenderer.invoke("live2d:reset-transform"),
  setBubbleConfig: (input) => ipcRenderer.invoke("settings:set-bubble-config", input),
  setDollWindowSize: (input) => ipcRenderer.invoke("window:set-doll-size", input),
  pinBubble: (open: boolean) => ipcRenderer.invoke("window:pin-bubble", open),
  setBubbleWindowWidth: (input) => ipcRenderer.invoke("window:set-bubble-window-width", input),
  setBubbleWindowSize: (input) => ipcRenderer.invoke("window:set-bubble-window-size", input),
  beginDollDrag: (input) => ipcRenderer.invoke("overlay:drag-begin", input),
  setDollHitTest: (input) => ipcRenderer.invoke("overlay:set-hit", input),
  updateDollDrag: (input) => ipcRenderer.invoke("overlay:drag-update", input),
  endDollDrag: () => ipcRenderer.invoke("overlay:drag-end"),
  connect: () => ipcRenderer.invoke("gateway:connect"),
  disconnect: () => ipcRenderer.invoke("gateway:disconnect"),
  loadHistory: (limit?: number) => ipcRenderer.invoke("gateway:history", limit),
  sendChat: (input) => ipcRenderer.invoke("gateway:send", input),
  abortChat: (input) => ipcRenderer.invoke("gateway:abort", input),
  listSessions: (activeMinutes?: number) => ipcRenderer.invoke("gateway:sessions-list", activeMinutes),
  setSessionKey: (input) => ipcRenderer.invoke("gateway:set-session-key", input),
  openDrawer: () => ipcRenderer.invoke("window:open-drawer"),
  toggleDrawer: (open: boolean) => ipcRenderer.invoke("window:toggle-drawer", open),
  setHoverState: (input) => ipcRenderer.invoke("overlay:set-hover-state", input),
  toggleClickThrough: () => ipcRenderer.invoke("window:toggle-click-through"),
  toggleAlwaysOnTop: () => ipcRenderer.invoke("window:toggle-always-on-top"),
  quit: () => ipcRenderer.invoke("app:quit"),
  onGatewayEvent: (listener: (event: GatewayEventEnvelope) => void) => subscribe("gateway:event", listener),
  onGatewayState: (listener: (state: GatewayStateSnapshot) => void) => subscribe("gateway:state", listener),
  onWindowState: (listener: (state: WindowStateSnapshot) => void) => subscribe("window:state", listener),
  onUiChatStatus: (listener: (event: UiChatStatusEvent) => void) => subscribe("ui:chat-status", listener),
  onSettings: (listener: (settings: AppSettingsSnapshot) => void) => subscribe("settings:update", listener),
  onLive2DTransform: (listener: (state: Live2DTransform) => void) => subscribe("live2d:transform", listener),
  onTtsState: (listener) => subscribe("tts:state", listener),
  importLive2DModel: () => ipcRenderer.invoke("live2d:import-model"),

  openBubble: () => ipcRenderer.invoke("window:open-bubble"),
  stageFile: (input) => ipcRenderer.invoke("file:stage", input),
  sendStagedFile: (input) => ipcRenderer.invoke("file:send", input),
  onFileDraft: (listener) => subscribe("ui:file-draft", listener),
  onDollResizeHint: (listener) => subscribe("ui:doll-resize-hint", () => listener())
};

contextBridge.exposeInMainWorld("clawdoll", api);
