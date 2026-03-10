import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { TtsSettings, TtsStateEvent } from "../shared/contracts";

type ActiveSpeech = {
  child: ChildProcess;
  runId: string;
};

export interface TtsSpeakOptions {
  voice?: string;
  rate?: number;
}

export interface TtsServiceOptions {
  onState: (state: TtsStateEvent) => void;
}

let cachedVoiceList: string[] | null = null;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function listSystemVoices(): string[] {
  if (cachedVoiceList) return cachedVoiceList;

  try {
    const raw = execFileSync("say", ["-v", "?"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    cachedVoiceList = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.match(/^(.+?)\s{2,}/)?.[1]?.trim() ?? "")
      .filter(Boolean);
  } catch {
    cachedVoiceList = [];
  }

  return cachedVoiceList;
}

export function getDefaultTtsVoiceName(): string {
  const available = listSystemVoices();
  if (available.includes("Samantha")) {
    return "Samantha";
  }
  return available[0] || "Samantha";
}

export class TtsService {
  private active: ActiveSpeech | null = null;
  private readonly availableVoices = new Set(listSystemVoices());

  constructor(private readonly options: TtsServiceOptions) {}

  speak(text: string, opts: TtsSpeakOptions = {}): string {
    const runId = randomUUID();
    const spokenText = text.trim();
    if (!spokenText) {
      return runId;
    }

    this.stop();

    const args = ["-r", String(clamp(Math.round(opts.rate ?? 180), 120, 360))];
    const voice = this.resolveVoice(opts.voice);
    if (voice) {
      args.push("-v", voice);
    }

    const child = spawn("say", args);
    const active: ActiveSpeech = { child, runId };
    this.active = active;

    const finish = () => {
      if (this.active !== active) return;
      this.active = null;
      this.emitState({ speaking: false, runId });
    };

    child.once("close", finish);
    child.once("error", finish);
    this.emitState({ speaking: true, runId });
    child.stdin?.end(spokenText);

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
      active.child.kill("SIGTERM");
    } catch {
      // Ignore termination errors; state is already reset.
    }
  }

  private emitState(state: TtsStateEvent): void {
    this.options.onState(state);
  }

  private resolveVoice(voice: string | undefined): string | undefined {
    const name = voice?.trim();
    if (!name) return undefined;
    if (this.availableVoices.size === 0 || this.availableVoices.has(name)) {
      return name;
    }
    return undefined;
  }
}
