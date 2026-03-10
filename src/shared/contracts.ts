export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";
export type GatewayAuthSource = "env-token" | "device-token" | "missing";
export type HoverSource = "doll" | "bubble";
export type UiChatRunState = "ack" | "delta" | "final" | "aborted" | "error";

export interface WindowStateSnapshot {
  clickThrough: boolean;
  alwaysOnTop: boolean;
}

export interface BubbleWindowConfig {
  offsetX: number;
  offsetY: number;
  // message input width (outer bubble bar auto-fits; window stays wide enough)
  width: number;
}

export interface TtsSettings {
  enabled: boolean;
  voice: string;
  rate: number;
}

export interface AppSettingsSnapshot {
  live2dModel3JsonPath?: string;
  bubble: BubbleWindowConfig;
  tts: TtsSettings;
  noModelMode: boolean;
}

export interface Live2DRendererConfig {
  modelJsonUrl: string;
  coreScriptUrl: string;
}

export interface Live2DTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export interface TtsStateEvent {
  speaking: boolean;
  runId: string | null;
}

export interface GatewayStateSnapshot {
  status: ConnectionStatus;
  detail?: string;
  authSource: GatewayAuthSource;
  protocol?: number;
  deviceId: string;
  gatewayUrl: string;
  sessionKey: string;
  clientId: string;
  clientVersion: string;
  hasEnvToken: boolean;
  hasStoredDeviceToken: boolean;
}

export interface BootstrapPayload {
  gateway: GatewayStateSnapshot;
  window: WindowStateSnapshot;
  live2d: Live2DRendererConfig | null;
  live2dTransform: Live2DTransform;
  settings: AppSettingsSnapshot;
}

export interface GatewayEventEnvelope {
  event: string;
  payload: unknown;
  seq?: number;
  stateVersion?: unknown;
}

export interface GatewayHistoryResponse {
  sessionKey: string;
  sessionId?: string;
  messages: Array<Record<string, unknown>>;
  thinkingLevel?: string;
  verboseLevel?: string;
}

export interface GatewayChatEvent {
  runId: string;
  sessionKey: string;
  seq: number;
  state: "delta" | "final" | "aborted" | "error";
  message?: Record<string, unknown>;
  errorMessage?: string;
  usage?: unknown;
  stopReason?: string;
}

export interface GatewaySendAck {
  runId?: string;
  sessionKey?: string;
}

export interface UiChatStatusEvent {
  runId: string;
  sessionKey: string;
  state: UiChatRunState;
  summary?: string;
  text?: string;
}

export interface SendChatInput {
  sessionKey?: string;
  message: string;
  thinking?: string;
  deliver?: boolean;
  timeoutMs?: number;
}

export interface AbortChatInput {
  sessionKey?: string;
  runId?: string;
}

export interface SetHoverStateInput {
  source: HoverSource;
  hovering: boolean;
}

export interface ClawdollApi {
  getBootstrap(): Promise<BootstrapPayload>;
  getTtsSettings(): Promise<TtsSettings>;
  setTtsSettings(input: Partial<TtsSettings>): Promise<TtsSettings>;
  speakTest(): Promise<string | null>;
  setLive2DTransform(input: Partial<Live2DTransform>): Promise<Live2DTransform>;
  resetLive2DTransform(): Promise<Live2DTransform>;
  setBubbleConfig(input: Partial<BubbleWindowConfig>): Promise<BubbleWindowConfig>;
  setDollWindowSize(input: { width: number; height: number }): Promise<{ width: number; height: number }>;
  pinBubble(open: boolean): Promise<void>;
  setBubbleWindowWidth(input: { width: number }): Promise<void>;
  setBubbleWindowSize(input: { width: number; height: number }): Promise<void>;
  beginDollDrag(input: { screenX: number; screenY: number }): Promise<void>;
  setDollHitTest(input: { hit: boolean }): Promise<void>;
  updateDollDrag(input: { screenX: number; screenY: number }): Promise<void>;
  endDollDrag(): Promise<void>;
  connect(): Promise<GatewayStateSnapshot>;
  disconnect(): Promise<GatewayStateSnapshot>;
  loadHistory(limit?: number): Promise<GatewayHistoryResponse>;
  sendChat(input: SendChatInput): Promise<GatewaySendAck>;
  abortChat(input?: AbortChatInput): Promise<unknown>;
  listSessions(activeMinutes?: number): Promise<unknown>;
  openDrawer(): Promise<void>;
  toggleDrawer(open: boolean): Promise<void>;
  setHoverState(input: SetHoverStateInput): Promise<void>;
  toggleClickThrough(): Promise<WindowStateSnapshot>;
  toggleAlwaysOnTop(): Promise<WindowStateSnapshot>;
  quit(): Promise<void>;
  onGatewayEvent(listener: (event: GatewayEventEnvelope) => void): () => void;
  onGatewayState(listener: (state: GatewayStateSnapshot) => void): () => void;
  onWindowState(listener: (state: WindowStateSnapshot) => void): () => void;
  onUiChatStatus(listener: (event: UiChatStatusEvent) => void): () => void;
  onSettings(listener: (settings: AppSettingsSnapshot) => void): () => void;
  onLive2DTransform(listener: (state: Live2DTransform) => void): () => void;
  onTtsState(listener: (state: TtsStateEvent) => void): () => void;
  importLive2DModel(): Promise<{ ok: boolean; path?: string; error?: string }>;
}
