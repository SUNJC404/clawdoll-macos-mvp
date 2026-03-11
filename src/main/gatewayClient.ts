import { randomUUID } from "node:crypto";
import {
  CLIENT_ID,
  CLIENT_PLATFORM,
  CLIENT_ROLE,
  CLIENT_SCOPES,
  CLIENT_VERSION,
  CLIENT_MODE,
  resolveGatewayUrl,
  resolveSessionKey
} from "./env";
import { loadOrCreateDeviceIdentity } from "./deviceIdentity";
import { SecretStore } from "./keychain";
import { logMain, logMainError } from "./logging";
import type {
  GatewayAuthSource,
  GatewayChatEvent,
  GatewayEventEnvelope,
  GatewayHistoryResponse,
  GatewaySendAck,
  GatewayStateSnapshot
} from "../shared/contracts";

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
};

type GatewayFrame =
  | { type: "req"; id: string; method: string; params?: Record<string, unknown> }
  | { type: "res"; id: string; ok: boolean; payload?: unknown; error?: unknown }
  | { type: "event"; event: string; payload?: unknown; seq?: number; stateVersion?: unknown };

interface GatewayClientOptions {
  userDataPath: string;
  secrets: SecretStore;
  onEvent: (event: GatewayEventEnvelope) => void;
  onState: (state: GatewayStateSnapshot) => void;
  resolveSessionKey?: () => string;
}

function asErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return "Unknown gateway error";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function extractRunId(value: unknown): string | undefined {
  const record = asRecord(value);
  return typeof record?.runId === "string" ? record.runId : undefined;
}

export class GatewayClient {
  private readonly identity;
  private ws: WebSocket | null = null;
  private connectPromise: Promise<GatewayStateSnapshot> | null = null;
  private pending = new Map<string, PendingRequest>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private challengeTimer: NodeJS.Timeout | null = null;
  private connectRequestId: string | null = null;
  private authSource: GatewayAuthSource = "missing";
  private latestState: GatewayStateSnapshot;
  private intentionalDisconnect = false;

  constructor(private readonly options: GatewayClientOptions) {
    this.identity = loadOrCreateDeviceIdentity(`${this.options.userDataPath}/device-identity.json`);
    const resolveSession = this.options.resolveSessionKey || resolveSessionKey;
    this.latestState = {
      status: "disconnected",
      detail: "Idle",
      authSource: "missing",
      deviceId: this.identity.deviceId,
      gatewayUrl: resolveGatewayUrl(),
      sessionKey: resolveSession(),
      clientId: CLIENT_ID,
      clientVersion: CLIENT_VERSION,
      hasEnvToken: Boolean(process.env.OPENCLAW_GATEWAY_TOKEN?.trim()),
      hasStoredDeviceToken: false
    };
  }

  getState(): GatewayStateSnapshot {
    return { ...this.latestState };
  }

  async refreshBootstrapState(): Promise<GatewayStateSnapshot> {
    const gatewayUrl = resolveGatewayUrl();
    const resolveSession = this.options.resolveSessionKey || resolveSessionKey;
    const sessionKey = resolveSession();
    const hasEnvToken = Boolean(process.env.OPENCLAW_GATEWAY_TOKEN?.trim());
    const deviceToken = await this.options.secrets.get(this.deviceTokenAccount(gatewayUrl));
    this.latestState = {
      ...this.latestState,
      gatewayUrl,
      sessionKey,
      hasEnvToken,
      hasStoredDeviceToken: Boolean(deviceToken),
      authSource: deviceToken ? "device-token" : hasEnvToken ? "env-token" : "missing"
    };
    this.options.onState(this.getState());
    return this.getState();
  }

  async connect(): Promise<GatewayStateSnapshot> {
    if (this.ws?.readyState === WebSocket.OPEN && this.latestState.status === "connected") {
      return this.getState();
    }
    if (this.connectPromise) return this.connectPromise;

    this.intentionalDisconnect = false;
    this.connectPromise = this.performConnect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async disconnect(): Promise<GatewayStateSnapshot> {
    this.intentionalDisconnect = true;
    this.clearReconnectTimer();
    this.clearChallengeTimer();
    this.rejectPendingRequests(new Error("Gateway disconnected"));
    if (this.ws) {
      this.ws.close(1000, "manual disconnect");
      this.ws = null;
    }
    this.updateState({
      status: "disconnected",
      detail: "Disconnected"
    });
    return this.getState();
  }

  async loadHistory(limit = 100): Promise<GatewayHistoryResponse> {
    logMain("gateway", "chat.history requested", { limit });
    const response = (await this.request("chat.history", {
      sessionKey: (this.options.resolveSessionKey || resolveSessionKey)(),
      limit
    })) as GatewayHistoryResponse;
    logMain("gateway", "chat.history received", { count: response.messages.length });
    return response;
  }

  async sendChat(params: { sessionKey?: string; message: string; thinking?: string; deliver?: boolean; timeoutMs?: number }): Promise<GatewaySendAck> {
    logMain("gateway", "chat.send requested", {
      deliver: params.deliver ?? true,
      sessionBound: Boolean(params.sessionKey ?? (this.options.resolveSessionKey || resolveSessionKey)()),
      timeoutMs: params.timeoutMs ?? 120000
    });
    const response = await this.request("chat.send", {
      sessionKey: params.sessionKey ?? (this.options.resolveSessionKey || resolveSessionKey)(),
      message: params.message,
      thinking: params.thinking ?? "low",
      deliver: params.deliver ?? true,
      timeoutMs: params.timeoutMs ?? 120000,
      idempotencyKey: randomUUID()
    });
    logMain("gateway", "chat.send ack received", {
      runId: extractRunId(response) ?? "missing"
    });
    return response as GatewaySendAck;
  }

  async abortChat(params?: { sessionKey?: string; runId?: string }): Promise<unknown> {
    return this.request("chat.abort", {
      sessionKey: params?.sessionKey ?? (this.options.resolveSessionKey || resolveSessionKey)(),
      runId: params?.runId
    });
  }

  async listSessions(activeMinutes = 10080): Promise<unknown> {
    return this.request("sessions.list", { activeMinutes });
  }

  private async performConnect(): Promise<GatewayStateSnapshot> {
    const state = await this.refreshBootstrapState();
    const auth = await this.resolveAuth(state.gatewayUrl);
    if (!auth.authToken) {
      this.updateState({
        status: "error",
        detail: "Missing OPENCLAW_GATEWAY_TOKEN and no stored device token."
      });
      throw new Error("No gateway auth token available");
    }
    const authToken = auth.authToken;

    this.authSource = auth.source;
    this.updateState({
      status: "connecting",
      detail: `Connecting to ${state.gatewayUrl}`,
      authSource: auth.source
    });

    return new Promise<GatewayStateSnapshot>((resolve, reject) => {
      try {
        const ws = new WebSocket(state.gatewayUrl);
        this.ws = ws;

        ws.addEventListener("open", () => {
          logMain("gateway", "websocket opened", { gatewayUrl: state.gatewayUrl });
          this.challengeTimer = setTimeout(() => {
            this.updateState({
              status: "error",
              detail: "Gateway connect challenge timeout."
            });
            ws.close(1008, "connect challenge timeout");
          }, 8000);
        });

        ws.addEventListener("message", async (event) => {
          try {
            const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8");
            const frame = JSON.parse(raw) as GatewayFrame;

            if (frame.type === "event") {
              if (frame.event === "connect.challenge") {
                const payload = frame.payload as { nonce?: string };
                const nonce = payload?.nonce?.trim();
                if (!nonce) {
                  throw new Error("Gateway connect challenge missing nonce");
                }
                logMain("gateway", "connect.challenge received", { authSource: this.authSource });
                this.sendConnectFrame(ws, nonce, authToken, auth.deviceToken);
                return;
              }

              if (frame.event === "chat") {
                const chatEvent = frame.payload as GatewayChatEvent;
                if (chatEvent?.runId && ["delta", "final", "aborted", "error"].includes(chatEvent.state)) {
                  logMain("gateway", "chat event received", {
                    runId: chatEvent.runId,
                    state: chatEvent.state
                  });
                }
              }

              this.options.onEvent({
                event: frame.event,
                payload: frame.payload,
                seq: frame.seq,
                stateVersion: frame.stateVersion
              });
              return;
            }

            if (frame.type === "res") {
              if (frame.id === this.connectRequestId) {
                this.connectRequestId = null;
                this.clearChallengeTimer();

                if (!frame.ok) {
                  const message = this.describeGatewayError(frame.error);
                  this.updateState({
                    status: "error",
                    detail: message
                  });
                  reject(new Error(message));
                  return;
                }

                const payload = (frame.payload ?? {}) as {
                  type?: string;
                  protocol?: number;
                  auth?: { deviceToken?: string };
                };
                const hasFreshDeviceToken = Boolean(payload.auth?.deviceToken);

                const freshDeviceToken = payload.auth?.deviceToken;
                if (freshDeviceToken) {
                  await this.options.secrets.set(this.deviceTokenAccount(state.gatewayUrl), freshDeviceToken);
                }
                logMain("gateway", "hello-ok received", {
                  protocol: payload.protocol ?? "unknown",
                  deviceTokenStored: hasFreshDeviceToken
                });

                const refreshed = await this.refreshBootstrapState();
                this.updateState({
                  ...refreshed,
                  status: "connected",
                  detail: "Connected",
                  protocol: payload.protocol,
                  authSource: this.authSource
                });
                resolve(this.getState());
                return;
              }

              const pending = this.pending.get(frame.id);
              if (!pending) return;
              this.pending.delete(frame.id);
              if (frame.ok) {
                pending.resolve(frame.payload);
              } else {
                pending.reject(new Error(this.describeGatewayError(frame.error)));
              }
            }
          } catch (error) {
            logMainError("gateway", "message handling failed", error);
            this.updateState({
              status: "error",
              detail: asErrorMessage(error)
            });
            reject(error);
          }
        });

        ws.addEventListener("error", () => {
          logMainError("gateway", "websocket transport error");
          this.updateState({
            status: "error",
            detail: "WebSocket transport error."
          });
        });

        ws.addEventListener("close", (event) => {
          this.clearChallengeTimer();
          this.ws = null;
          this.connectRequestId = null;
          this.rejectPendingRequests(new Error("Gateway socket closed"));

          if (this.intentionalDisconnect) {
            this.updateState({
              status: "disconnected",
              detail: "Disconnected"
            });
            return;
          }

          const closeDetail = event.reason?.trim() || `Connection closed (${event.code})`;
          logMain("gateway", "websocket closed", {
            code: event.code,
            detail: closeDetail,
            intentional: this.intentionalDisconnect
          });
          this.updateState({
            status: this.latestState.status === "connected" ? "disconnected" : "error",
            detail: closeDetail
          });
          this.scheduleReconnect();
        });
      } catch (error) {
        logMainError("gateway", "connect setup failed", error);
        this.updateState({
          status: "error",
          detail: asErrorMessage(error)
        });
        reject(error);
      }
    });
  }

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    await this.connect();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("Gateway is not connected");
    }

    const id = randomUUID();
    const frame: GatewayFrame = {
      type: "req",
      id,
      method,
      params
    };

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(frame));
    });
  }

  private async resolveAuth(gatewayUrl: string): Promise<{
    authToken?: string;
    deviceToken?: string;
    source: GatewayAuthSource;
  }> {
    const envToken = process.env.OPENCLAW_GATEWAY_TOKEN?.trim() || undefined;
    const storedDeviceToken = (await this.options.secrets.get(this.deviceTokenAccount(gatewayUrl)))?.trim() || undefined;
    if (storedDeviceToken) {
      return {
        authToken: storedDeviceToken,
        deviceToken: storedDeviceToken,
        source: "device-token"
      };
    }
    if (envToken) {
      return {
        authToken: envToken,
        source: "env-token"
      };
    }
    return {
      source: "missing"
    };
  }

  private sendConnectFrame(ws: WebSocket, nonce: string, authToken: string, deviceToken?: string): void {
    // MVP NOTE: On this machine, Gateway accepts a "cli"-shaped connect without device signatures.
    // We intentionally omit the `device` block to avoid signature mismatches. Later phases should
    // implement the full device-auth signing flow.

    const connectRequestId = randomUUID();
    this.connectRequestId = connectRequestId;
    logMain("gateway", "connect request sent", {
      protocol: 3,
      authSource: this.authSource,
      hasStoredDeviceToken: Boolean(deviceToken)
    });

    ws.send(
      JSON.stringify({
        type: "req",
        id: connectRequestId,
        method: "connect",
        params: {
          minProtocol: 3,
          maxProtocol: 3,
          client: {
            id: CLIENT_ID,
            version: CLIENT_VERSION,
            platform: CLIENT_PLATFORM,
            mode: CLIENT_MODE,
            deviceFamily: "desktop"
          },
          role: CLIENT_ROLE,
          scopes: [...CLIENT_SCOPES],
          caps: [],
          commands: [],
          permissions: {},
          auth: {
            token: authToken,
            // deviceToken is optional; if present, send it.
            ...(deviceToken ? { deviceToken } : {})
          },
          // Intentionally omit `device` for MVP.
          locale: "en-US",
          userAgent: `${CLIENT_ID}/${CLIENT_VERSION}`
        }
      })
    );
  }

  private updateState(next: Partial<GatewayStateSnapshot>): void {
    this.latestState = {
      ...this.latestState,
      ...next
    };
    this.options.onState(this.getState());
  }

  private describeGatewayError(error: unknown): string {
    if (error && typeof error === "object") {
      const maybeRecord = error as Record<string, unknown>;
      if (typeof maybeRecord.message === "string") return maybeRecord.message;
      if (typeof maybeRecord.reason === "string") return maybeRecord.reason;
      if (typeof maybeRecord.code === "string") return maybeRecord.code;
    }
    return asErrorMessage(error);
  }

  private deviceTokenAccount(gatewayUrl: string): string {
    return `${gatewayUrl}|${CLIENT_ROLE}|${this.identity.deviceId}`;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearChallengeTimer(): void {
    if (this.challengeTimer) {
      clearTimeout(this.challengeTimer);
      this.challengeTimer = null;
    }
  }

  private rejectPendingRequests(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.connect().catch(() => {
        // State updates are emitted by connect itself.
      });
    }, 3000);
  }
}
