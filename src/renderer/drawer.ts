import type {
  AppSettingsSnapshot,
  BootstrapPayload,
  GatewayHistoryResponse,
  GatewayStateSnapshot,
  UiChatStatusEvent,
  WindowStateSnapshot
} from "../shared/contracts";
import { extractRunId } from "../shared/chatText";
import { historyToUiMessages, type UiMessage } from "./shared/chatModel";

function mustElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

const elements = {
  winW: mustElement<HTMLInputElement>("win-w"),
  winWVal: mustElement<HTMLElement>("win-w-val"),
  winH: mustElement<HTMLInputElement>("win-h"),
  winHVal: mustElement<HTMLElement>("win-h-val"),

  live2dScale: mustElement<HTMLInputElement>("live2d-scale"),
  live2dScaleVal: mustElement<HTMLElement>("live2d-scale-val"),
  live2dX: mustElement<HTMLInputElement>("live2d-x"),
  live2dXVal: mustElement<HTMLElement>("live2d-x-val"),
  live2dY: mustElement<HTMLInputElement>("live2d-y"),
  live2dYVal: mustElement<HTMLElement>("live2d-y-val"),
  live2dImport: mustElement<HTMLButtonElement>("live2d-import"),
  live2dReset: mustElement<HTMLButtonElement>("live2d-reset"),
  ttsEnabled: mustElement<HTMLInputElement>("tts-enabled"),
  ttsVoice: mustElement<HTMLInputElement>("tts-voice"),
  ttsVersion: mustElement<HTMLSelectElement>("tts-version"),
  ttsGpt: mustElement<HTMLSelectElement>("tts-gpt"),
  ttsSovits: mustElement<HTMLSelectElement>("tts-sovits"),
  ttsRate: mustElement<HTMLInputElement>("tts-rate"),
  ttsRateVal: mustElement<HTMLElement>("tts-rate-val"),
  ttsTest: mustElement<HTMLButtonElement>("tts-test"),
  ttsWebui: mustElement<HTMLButtonElement>("tts-webui"),
  statusLine: mustElement<HTMLElement>("status-line"),
  sessionLine: mustElement<HTMLElement>("session-line"),
  messages: mustElement<HTMLElement>("messages"),
  refreshButton: mustElement<HTMLButtonElement>("refresh-button"),
  selfTestButton: mustElement<HTMLButtonElement>("self-test-button"),
  lastRunId: mustElement<HTMLElement>("last-runid"),
  lastRunState: mustElement<HTMLElement>("last-runstate"),
  clickThroughToggle: mustElement<HTMLButtonElement>("click-through-toggle"),
  alwaysOnTopToggle: mustElement<HTMLButtonElement>("always-on-top-toggle"),
  quitButton: mustElement<HTMLButtonElement>("quit-button"),
  sessionSelect: mustElement<HTMLSelectElement>("session-select"),
  sessionRefresh: mustElement<HTMLButtonElement>("session-refresh"),
  sessionApply: mustElement<HTMLButtonElement>("session-apply")
};

const state = {
  live2dTransform: { scale: 1, offsetX: 0, offsetY: 0 },
  bootstrap: null as BootstrapPayload | null,
  gateway: null as GatewayStateSnapshot | null,
  window: null as WindowStateSnapshot | null,
  settings: null as AppSettingsSnapshot | null,
  messages: [] as UiMessage[],
  streamRuns: new Map<string, UiMessage>(),
  lastRunId: "none",
  lastRunState: "idle",
  gptSovitsWeights: { gpt: [] as string[], sovits: [] as string[] },
  gptSovitsWeightsLoaded: false,
  gptSovitsWeightsLoading: null as Promise<void> | null,
  sessionsList: [] as string[]
};

function renderMessages(): void {
  elements.messages.innerHTML = "";
  for (const message of state.messages) {
    const node = document.createElement("article");
    node.className = [
      "message",
      message.role,
      message.streaming ? "streaming" : "",
      message.typing ? "typing" : "",
      message.error ? "error" : ""
    ]
      .filter(Boolean)
      .join(" ");
    node.textContent = message.text;
    elements.messages.appendChild(node);
  }
  elements.messages.scrollTop = elements.messages.scrollHeight;
}

function appendSystemMessage(text: string, error = false): void {
  state.messages = [
    ...state.messages,
    {
      id: `system-${Date.now()}`,
      role: "system",
      text,
      error
    }
  ];
  renderMessages();
}

function updateWindowState(windowState: WindowStateSnapshot): void {
  state.window = windowState;
  elements.clickThroughToggle.textContent = `Click-through: ${windowState.clickThrough ? "on" : "off"}`;
  elements.alwaysOnTopToggle.textContent = `Always on top: ${windowState.alwaysOnTop ? "on" : "off"}`;
}

function syncBubbleUI(_settings: AppSettingsSnapshot): void {
  // Bubble tuning removed: width is fixed and bubble is positioned by drag.
}

function syncLive2DUI(): void {
  elements.live2dScale.value = String(state.live2dTransform.scale);
  elements.live2dScaleVal.textContent = state.live2dTransform.scale.toFixed(2);
  elements.live2dX.value = String(state.live2dTransform.offsetX);
  elements.live2dXVal.textContent = String(state.live2dTransform.offsetX);
  elements.live2dY.value = String(state.live2dTransform.offsetY);
  elements.live2dYVal.textContent = String(state.live2dTransform.offsetY);
}

async function setLive2DTransform(partial: Partial<typeof state.live2dTransform>): Promise<void> {
  state.live2dTransform = await window.clawdoll.setLive2DTransform(partial);
  syncLive2DUI();
}

function updateGatewayState(gatewayState: GatewayStateSnapshot): void {
  state.gateway = gatewayState;
  elements.statusLine.textContent = `${gatewayState.status.toUpperCase()} · ${gatewayState.detail ?? "Idle"}`;
  elements.sessionLine.textContent = `${gatewayState.gatewayUrl} -> ${gatewayState.sessionKey}`;
  elements.lastRunId.textContent = state.lastRunId;
  elements.lastRunState.textContent = state.lastRunState;
}

function updateRunStatus(runId: string | null | undefined, runState: string): void {
  if (runId) {
    state.lastRunId = runId;
  }
  state.lastRunState = runState;
  elements.lastRunId.textContent = state.lastRunId;
  elements.lastRunState.textContent = state.lastRunState;
}

function syncSessionUI(): void {
  const active = state.settings?.sessionKey || state.gateway?.sessionKey || state.bootstrap?.gateway.sessionKey || "";
  const options = state.sessionsList || [];

  elements.sessionSelect.innerHTML = "";
  // Put active session first as a convenience.
  const unique = Array.from(new Set([active, ...options].filter(Boolean)));
  for (const key of unique) {
    const opt = document.createElement("option");
    opt.value = key;
    opt.textContent = key;
    elements.sessionSelect.appendChild(opt);
  }
  if (active && unique.includes(active)) {
    elements.sessionSelect.value = active;
  }
}

function updateSettings(next: AppSettingsSnapshot): void {
  state.settings = next;
  syncBubbleUI(next);
  syncTtsUI(next);
  syncSessionUI();
}

function fillSelect(el: HTMLSelectElement, items: string[], current?: string): void {
  const value = current || "";
  const options = ["", ...items];
  el.innerHTML = "";
  for (const item of options) {
    const opt = document.createElement("option");
    opt.value = item;
    opt.textContent = item ? item.split("/").pop() || item : "(default)";
    el.appendChild(opt);
  }
  el.value = options.includes(value) ? value : "";
}

async function ensureWeightsLoaded(): Promise<void> {
  if (state.gptSovitsWeightsLoaded) return;
  if (state.gptSovitsWeightsLoading) return state.gptSovitsWeightsLoading;

  state.gptSovitsWeightsLoading = (async () => {
    try {
      const version = state.settings?.tts?.modelVersion || "v2";
      state.gptSovitsWeights = await window.clawdoll.listGptSovitsWeights(version);
      state.gptSovitsWeightsLoaded = true;
    } catch {
      state.gptSovitsWeightsLoaded = false;
    } finally {
      state.gptSovitsWeightsLoading = null;
    }
  })();

  return state.gptSovitsWeightsLoading;
}

function syncTtsUI(settings: AppSettingsSnapshot): void {
  elements.ttsEnabled.checked = settings.tts.enabled;
  elements.ttsVoice.value = settings.tts.voice;
  elements.ttsRate.value = String(settings.tts.rate);
  elements.ttsRateVal.textContent = String(settings.tts.rate);

  // Populate selects once (avoid resetting while the user is interacting).
  elements.ttsVersion.value = settings.tts.modelVersion || "v2";

  void ensureWeightsLoaded().then(() => {
    fillSelect(elements.ttsGpt, state.gptSovitsWeights.gpt, settings.tts.gptWeightsPath);
    fillSelect(elements.ttsSovits, state.gptSovitsWeights.sovits, settings.tts.sovitsWeightsPath);
  });
}

async function setTtsSettings(partial: Partial<AppSettingsSnapshot["tts"]>): Promise<void> {
  const next = await window.clawdoll.setTtsSettings(partial);
  if (!state.settings) return;
  updateSettings({
    ...state.settings,
    tts: next
  });
}

async function loadHistory(): Promise<void> {
  const history = await window.clawdoll.loadHistory(100);
  applyHistory(history);
}

function applyHistory(history: GatewayHistoryResponse): void {
  state.messages = historyToUiMessages(history);
  state.streamRuns.clear();
  renderMessages();
}

function upsertStreamingMessage(runId: string, text: string, typing = false): void {
  const current = state.streamRuns.get(runId) ?? {
    id: `run-${runId}`,
    role: "assistant" as const,
    text: "",
    streaming: true
  };

  current.text = text;
  current.streaming = true;
  current.typing = typing;
  state.streamRuns.set(runId, current);

  const withoutExisting = state.messages.filter((message) => message.id !== current.id);
  state.messages = [...withoutExisting, current];
  renderMessages();
}

function finalizeRunMessage(runId: string, text: string, error = false): void {
  const finalMessage: UiMessage = {
    id: `run-${runId}`,
    role: error ? "system" : "assistant",
    text,
    streaming: false,
    typing: false,
    error
  };

  state.streamRuns.delete(runId);
  const withoutExisting = state.messages.filter((message) => message.id !== finalMessage.id);
  state.messages = [...withoutExisting, finalMessage];
  renderMessages();
}

function shouldHandleSession(sessionKey: string): boolean {
  const activeSessionKey = state.gateway?.sessionKey || state.bootstrap?.gateway.sessionKey;
  return !activeSessionKey || sessionKey === activeSessionKey;
}

function handleUiChatStatus(event: UiChatStatusEvent): void {
  if (!event.runId || !shouldHandleSession(event.sessionKey)) return;

  updateRunStatus(event.runId, event.state);

  if (event.state === "ack") {
    upsertStreamingMessage(event.runId, "Preparing reply…", true);
    return;
  }

  if (event.state === "delta") {
    upsertStreamingMessage(event.runId, event.text || state.streamRuns.get(event.runId)?.text || "Preparing reply…");
    return;
  }

  if (event.state === "final") {
    const text = event.text || state.streamRuns.get(event.runId)?.text || "[assistant reply complete]";
    finalizeRunMessage(event.runId, text);
    void loadHistory().catch(() => {
      console.warn("[drawer] history refresh after final failed");
    });
    return;
  }

  if (event.state === "aborted") {
    const text = event.text || state.streamRuns.get(event.runId)?.text || "[reply stopped]";
    finalizeRunMessage(event.runId, `${text}\n\n[stopped]`);
    return;
  }

  finalizeRunMessage(event.runId, event.text || "Gateway run failed.", true);
}

function pushOptimisticUserMessage(text: string): void {
  state.messages = [
    ...state.messages,
    {
      id: `optimistic-user-${Date.now()}`,
      role: "user",
      text
    }
  ];
  renderMessages();
}

async function refreshDrawer(): Promise<void> {
  try {
    await window.clawdoll.connect();
    await loadHistory();
  } catch (error) {
    appendSystemMessage(error instanceof Error ? error.message : "Failed to refresh drawer state.", true);
  }
}

async function runSelfTest(): Promise<void> {
  const payload = `[self-test] ClawDoll deterministic renderer self-test @ ${new Date().toISOString()}`;
  pushOptimisticUserMessage(payload);

  try {
    updateRunStatus(null, "send");
    const ack = await window.clawdoll.sendChat({
      sessionKey: state.gateway?.sessionKey,
      message: payload
    });
    updateRunStatus(extractRunId(ack), "ack");
  } catch (error) {
    updateRunStatus(null, "send-error");
    appendSystemMessage(error instanceof Error ? error.message : "Self-test failed.", true);
  }
}

function bindEvents(): void {
  elements.refreshButton.addEventListener("click", () => {
    void refreshDrawer();
  });

  const applyFromInputs = () => {
    void setLive2DTransform({
      scale: Number(elements.live2dScale.value),
      offsetX: Number(elements.live2dX.value),
      offsetY: Number(elements.live2dY.value)
    });
  };

  elements.live2dScale.addEventListener("input", () => {
    elements.live2dScaleVal.textContent = Number(elements.live2dScale.value).toFixed(2);
    applyFromInputs();
  });
  elements.live2dX.addEventListener("input", () => {
    elements.live2dXVal.textContent = elements.live2dX.value;
    applyFromInputs();
  });
  elements.live2dY.addEventListener("input", () => {
    elements.live2dYVal.textContent = elements.live2dY.value;
    applyFromInputs();
  });
  const setWindowSize = () => {
    void window.clawdoll.setDollWindowSize({
      width: Number(elements.winW.value),
      height: Number(elements.winH.value)
    });
  };


  elements.winW.addEventListener("input", () => {
    elements.winWVal.textContent = elements.winW.value;
    setWindowSize();
  });
  elements.winH.addEventListener("input", () => {
    elements.winHVal.textContent = elements.winH.value;
    setWindowSize();
  });


  elements.live2dImport.addEventListener("click", () => {
    void window.clawdoll.importLive2DModel();
  });

  elements.live2dReset.addEventListener("click", () => {
    void window.clawdoll.resetLive2DTransform().then((t) => {
      state.live2dTransform = t;
      syncLive2DUI();
    });
  });

  elements.ttsEnabled.addEventListener("change", () => {
    void setTtsSettings({ enabled: elements.ttsEnabled.checked });
  });
  elements.ttsVoice.addEventListener("change", () => {
    const voice = elements.ttsVoice.value.trim();
    void setTtsSettings({ voice: voice || "" });
  });

  elements.ttsVersion.addEventListener("change", () => {
    // Switch version -> reload available weights list for that version.
    const version = elements.ttsVersion.value || "v2";
    state.gptSovitsWeightsLoaded = false;
    void setTtsSettings({ modelVersion: version as any, gptWeightsPath: undefined, sovitsWeightsPath: undefined }).then(() => {
      void ensureWeightsLoaded().then(() => {
        if (!state.settings) return;
        fillSelect(elements.ttsGpt, state.gptSovitsWeights.gpt, state.settings.tts.gptWeightsPath);
        fillSelect(elements.ttsSovits, state.gptSovitsWeights.sovits, state.settings.tts.sovitsWeightsPath);
      });
    });
  });

  elements.ttsGpt.addEventListener("change", () => {
    void setTtsSettings({ gptWeightsPath: elements.ttsGpt.value || undefined });
  });

  elements.ttsSovits.addEventListener("change", () => {
    void setTtsSettings({ sovitsWeightsPath: elements.ttsSovits.value || undefined });
  });
  elements.ttsRate.addEventListener("input", () => {
    elements.ttsRateVal.textContent = elements.ttsRate.value;
    void setTtsSettings({ rate: Number(elements.ttsRate.value) });
  });
  elements.ttsTest.addEventListener("click", async () => {
    try {
      await window.clawdoll.speakTest();
    } catch (error) {
      appendSystemMessage(error instanceof Error ? error.message : "Speak test failed.", true);
    }
  });

  elements.ttsWebui.addEventListener("click", async () => {
    try {
      await window.clawdoll.openGptSovitsWebui();
    } catch (error) {
      appendSystemMessage(error instanceof Error ? error.message : "Open WebUI failed.", true);
    }
  });

  // init UI once
  syncLive2DUI();
  elements.ttsRateVal.textContent = elements.ttsRate.value;
  // init window values (best-effort defaults)
  elements.winWVal.textContent = elements.winW.value;
  elements.winHVal.textContent = elements.winH.value;

  elements.selfTestButton.addEventListener("click", () => {
    void runSelfTest();
  });
  elements.clickThroughToggle.addEventListener("click", async () => {
    updateWindowState(await window.clawdoll.toggleClickThrough());
  });
  elements.alwaysOnTopToggle.addEventListener("click", async () => {
    updateWindowState(await window.clawdoll.toggleAlwaysOnTop());
  });
  elements.sessionRefresh.addEventListener("click", async () => {
    try {
      const res = await window.clawdoll.listSessions(24 * 60); // last 24h
      // Gateway returns provider-dependent shape; best-effort extract session keys.
      const keys: string[] = Array.isArray((res as any)?.sessions)
        ? (res as any).sessions.map((s: any) => s?.sessionKey).filter(Boolean)
        : Array.isArray(res)
          ? (res as any).map((s: any) => s?.sessionKey || s).filter(Boolean)
          : [];
      state.sessionsList = keys;
      syncSessionUI();
    } catch (e) {
      appendSystemMessage(e instanceof Error ? e.message : "Failed to list sessions", true);
    }
  });

  elements.sessionApply.addEventListener("click", async () => {
    try {
      const key = elements.sessionSelect.value.trim();
      if (!key) return;
      await window.clawdoll.setSessionKey({ sessionKey: key });
      appendSystemMessage(`Session switched: ${key}`);
    } catch (e) {
      appendSystemMessage(e instanceof Error ? e.message : "Failed to set session", true);
    }
  });

  elements.quitButton.addEventListener("click", () => {
    void window.clawdoll.quit();
  });
  window.addEventListener("focus", () => {
    void loadHistory().catch(() => {
      // Renderer state will continue to update from live events.
    });
  });
}

function installSubscriptions(): void {
  window.clawdoll.onGatewayState((gatewayState) => {
    const previous = state.gateway?.status;
    updateGatewayState(gatewayState);
    if (gatewayState.status === "connected" && previous !== "connected") {
      void loadHistory();
    }
  });

  window.clawdoll.onWindowState((windowState) => {
    updateWindowState(windowState);
  });
  window.clawdoll.onUiChatStatus((event) => {
    handleUiChatStatus(event);
  });
  window.clawdoll.onSettings((settings) => {
    updateSettings(settings);
  });

  window.clawdoll.onLive2DTransform((next) => {
    state.live2dTransform = next;
    syncLive2DUI();
  });
}

async function bootstrap(): Promise<void> {
  bindEvents();
  installSubscriptions();

  const bootstrapPayload = await window.clawdoll.getBootstrap();
  state.bootstrap = bootstrapPayload;
  updateGatewayState(bootstrapPayload.gateway);
  updateWindowState(bootstrapPayload.window);
  state.live2dTransform = bootstrapPayload.live2dTransform;
  updateSettings(bootstrapPayload.settings);
  syncLive2DUI();

  try {
    await window.clawdoll.connect();
    await loadHistory();
    appendSystemMessage("Connected. Use the hover bubble to send messages, or run Self-test here.");
  } catch (error) {
    appendSystemMessage(error instanceof Error ? error.message : "Gateway connection failed.", true);
  }
}

void bootstrap();
