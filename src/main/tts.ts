import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { TtsSettings, TtsStateEvent } from "../shared/contracts";

// GPT-SoVITS integration (inference-only)
//
// This implementation expects a **running GPT-SoVITS api_v2** service.
// Default URL: http://127.0.0.1:9880
//
// See GPT-SoVITS `api_v2.py` docs: GET/POST /tts returns WAV bytes.

type ActiveSpeech = {
  child: ChildProcess;
  runId: string;
  tempFile?: string;
  abort?: AbortController;
};

export interface TtsSpeakOptions {
  voice?: string;
  rate?: number;
}

export interface TtsServiceOptions {
  onState: (state: TtsStateEvent) => void;
  onAudioStart?: (info: { runId: string }) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function detectLang(text: string): "zh" | "en" {
  // Very small heuristic: if there are CJK characters, treat as zh; else en.
  // You can override via env CLAWDOLL_GPTSOVITS_TEXT_LANG.
  return /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(text) ? "zh" : "en";
}

function mapRateToSpeedFactor(rate: number): number {
  // Current UI uses macOS `say` WPM-ish 120..360; GPT-SoVITS uses speed_factor.
  // Keep 180 as ~1.0.
  const r = clamp(Math.round(rate), 120, 360);
  const factor = r / 180;
  return clamp(Number(factor.toFixed(2)), 0.5, 2.0);
}

function getApiBaseUrl(): string {
  return (process.env.CLAWDOLL_GPTSOVITS_URL || "http://127.0.0.1:9880").replace(/\/$/, "");
}

function resolveRefAudioPath(voice: string | undefined): string {
  // We reuse the existing `voice` setting as GPT-SoVITS `ref_audio_path`.
  // For convenience, allow an env default.
  const fromSettings = voice?.trim();
  const fallback = (process.env.CLAWDOLL_GPTSOVITS_REF_AUDIO || "").trim();
  const resolved = fromSettings || fallback;
  if (!resolved) {
    throw new Error(
      "GPT-SoVITS ref_audio_path missing. Set TTS Voice to a reference wav path (or set env CLAWDOLL_GPTSOVITS_REF_AUDIO)."
    );
  }
  return resolved;
}

export function getDefaultTtsVoiceName(): string {
  // Keep the UI field populated with something meaningful for GPT-SoVITS.
  // If env provides a reference audio, use it; otherwise leave a hint.
  return (process.env.CLAWDOLL_GPTSOVITS_REF_AUDIO || "ref_audio.wav").trim() || "ref_audio.wav";
}

export class TtsService {
  private active: ActiveSpeech | null = null;
  private readonly tempDir = path.join(os.tmpdir(), "clawdoll-tts");

  constructor(private readonly options: TtsServiceOptions) {
    // Best-effort cleanup: remove temp wav files older than 1 hour.
    // (Covers crashes/force-kills where the normal unlink() didn't run.)
    this.cleanupTempDir(60 * 60 * 1000);
  }

  speak(text: string, opts: TtsSpeakOptions = {}): string {
    const runId = randomUUID();
    const spokenText = text.trim();
    if (!spokenText) return runId;

    this.stop();

    const abort = new AbortController();

    const active: ActiveSpeech = {
      runId,
      // placeholder child; set below once playback starts
      child: spawn("true"),
      abort
    };
    // Immediately mark speaking; we keep UX responsive even if synthesis takes time.
    this.active = active;
    this.emitState({ speaking: true, runId });

    void this.synthesizeAndPlay(spokenText, opts, active).catch((err) => {
      // If this run is no longer active, ignore errors.
      if (this.active !== active) return;
      this.active = null;
      this.emitState({ speaking: false, runId });
      // eslint-disable-next-line no-console
      console.error("TTS failed:", err);
    });

    return runId;
  }

  speakWithSettings(text: string, settings: TtsSettings): string {
    return this.speak(text, settings);
  }

  stop(): void {
    const active = this.active;
    if (!active) return;

    this.active = null;
    this.emitState({ speaking: false, runId: active.runId });

    try {
      active.abort?.abort();
    } catch {
      // ignore
    }

    try {
      active.child.kill("SIGTERM");
    } catch {
      // ignore
    }

    if (active.tempFile) {
      try {
        fs.unlinkSync(active.tempFile);
      } catch {
        // ignore
      }
    }
  }

  private cleanupTempDir(maxAgeMs: number): void {
    try {
      if (!fs.existsSync(this.tempDir)) return;
      const now = Date.now();
      for (const entry of fs.readdirSync(this.tempDir)) {
        if (!entry.endsWith(".wav")) continue;
        if (!entry.startsWith("tts-")) continue;
        const filePath = path.join(this.tempDir, entry);
        try {
          const stat = fs.statSync(filePath);
          const ageMs = now - stat.mtimeMs;
          if (ageMs > maxAgeMs) {
            fs.unlinkSync(filePath);
          }
        } catch {
          // ignore per-file errors
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }

  private emitState(state: TtsStateEvent): void {
    this.options.onState(state);
  }

  private async synthesizeAndPlay(text: string, opts: TtsSpeakOptions, active: ActiveSpeech): Promise<void> {
    const apiBase = getApiBaseUrl();

    const textLang = (process.env.CLAWDOLL_GPTSOVITS_TEXT_LANG as any)?.trim() || detectLang(text);
    const promptLang = (process.env.CLAWDOLL_GPTSOVITS_PROMPT_LANG as any)?.trim() || textLang;
    const promptText = (process.env.CLAWDOLL_GPTSOVITS_PROMPT_TEXT || "").trim();

    const refAudioPath = resolveRefAudioPath(opts.voice);
    const speedFactor = mapRateToSpeedFactor(opts.rate ?? 180);

    const enableStreaming = (process.env.CLAWDOLL_GPTSOVITS_STREAMING || "true").toLowerCase() !== "false";

    const payload = {
      text,
      text_lang: textLang,
      ref_audio_path: refAudioPath,
      prompt_text: promptText,
      prompt_lang: promptLang,
      speed_factor: speedFactor,
      media_type: "wav",
      // api_v2.py supports streaming_mode: 0/1/2/3.
      // 3 = fixed-length chunks (faster perceived response).
      streaming_mode: enableStreaming ? 3 : 0
    };

    const res = await fetch(`${apiBase}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: active.abort?.signal
    });

    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const raw = await res.text();
        try {
          const j = JSON.parse(raw) as any;
          // api_v2.py commonly returns { message: "tts failed", Exception: "..." }
          detail = j?.Exception || j?.detail || j?.message || raw;
        } catch {
          detail = raw || detail;
        }
      } catch {
        // ignore
      }
      throw new Error(`GPT-SoVITS /tts failed: ${detail}`);
    }

    // If GPT-SoVITS streaming is enabled, the server returns a chunked WAV stream.
    // We can pipe it into `ffplay` so playback starts as soon as the first chunk arrives,
    // while the next chunks are still being generated.
    if (enableStreaming && res.body) {
      // Replace placeholder child with streaming player process.
      const child = spawn("ffplay", ["-nodisp", "-autoexit", "-loglevel", "error", "-i", "pipe:0"], {
        stdio: ["pipe", "ignore", "ignore"]
      });
      active.child = child;

      let audioStarted = false;
      const notifyAudioStart = () => {
        if (audioStarted) return;
        audioStarted = true;
        try {
          this.options.onAudioStart?.({ runId: active.runId });
        } catch {
          // ignore
        }
      };

      const finish = () => {
        if (this.active !== active) return;
        this.active = null;
        this.emitState({ speaking: false, runId: active.runId });
      };
      child.once("close", finish);
      child.once("error", finish);

      // If we stop TTS mid-stream, we'll kill ffplay; further writes to stdin can throw EPIPE.
      // Swallow those errors to avoid crashing the Electron main process.
      child.stdin?.on("error", () => {
        // ignore (EPIPE etc.)
      });

      try {
        // res.body is a WHATWG ReadableStream in Node.
        for await (const chunk of res.body as any) {
          if (this.active !== active) break;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          try {
            const wrote = child.stdin?.write(buf);
            if (wrote) {
              notifyAudioStart();
            }
            if (!wrote) {
              await new Promise<void>((resolve) => child.stdin?.once("drain", resolve));
              notifyAudioStart();
            }
          } catch {
            // Most likely EPIPE because ffplay was terminated.
            break;
          }
        }
      } finally {
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
      }

      return;
    }

    // Fallback: non-streaming response (single WAV) -> write temp file and play via afplay.
    const buf = Buffer.from(await res.arrayBuffer());

    fs.mkdirSync(this.tempDir, { recursive: true });
    const tempFile = path.join(this.tempDir, `tts-${active.runId}.wav`);
    fs.writeFileSync(tempFile, buf);
    active.tempFile = tempFile;

    if (this.active !== active) {
      try {
        fs.unlinkSync(tempFile);
      } catch {
        // ignore
      }
      return;
    }

    const child = spawn("afplay", [tempFile], { stdio: "ignore" });
    active.child = child;

    try {
      this.options.onAudioStart?.({ runId: active.runId });
    } catch {
      // ignore
    }

    const finish = () => {
      if (this.active !== active) return;
      this.active = null;
      this.emitState({ speaking: false, runId: active.runId });
      try {
        fs.unlinkSync(tempFile);
      } catch {
        // ignore
      }
    };

    child.once("close", finish);
    child.once("error", finish);
  }
}
