import fs from "node:fs";
import path from "node:path";
import type { BubbleWindowConfig, TtsSettings } from "../shared/contracts";
import { getDefaultTtsVoiceName } from "./tts";

export interface ClawdollSettings {
  live2dModel3JsonPath?: string;
  bubble: BubbleWindowConfig;
  tts: TtsSettings;
  bubbleWindow?: {
    x: number;
    y: number;
  };
  dollWindow?: {
    width: number;
    height: number;
    x?: number;
    y?: number;
  };
  sessionKey?: string;
  live2dTransform?: {
    scale: number;
    offsetX: number;
    offsetY: number;
  };
}

export const DEFAULT_BUBBLE_WINDOW_CONFIG: BubbleWindowConfig = {
  offsetX: 0,
  offsetY: 0,
  width: 240
};

export const DEFAULT_DOLL_WINDOW_SIZE = {
  width: 420,
  height: 540
};

export const DEFAULT_LIVE2D_TRANSFORM = {
  scale: 1,
  offsetX: 0,
  offsetY: 0
};

export const DEFAULT_TTS_SETTINGS: TtsSettings = {
  enabled: true,
  voice: getDefaultTtsVoiceName(),
  rate: 180
};

const DEFAULT_BUBBLE_WINDOW_POSITION = {
  x: 120,
  y: 120
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function normalizeBubbleConfig(value: Partial<BubbleWindowConfig> | undefined): BubbleWindowConfig {
  return {
    offsetX: clamp(Math.round(value?.offsetX ?? DEFAULT_BUBBLE_WINDOW_CONFIG.offsetX), -3000, 3000),
    offsetY: clamp(Math.round(value?.offsetY ?? DEFAULT_BUBBLE_WINDOW_CONFIG.offsetY), -3000, 3000),
    width: 240
  };
}

function normalizeTtsSettings(value: Partial<TtsSettings> | undefined): TtsSettings {
  const envRef = (process.env.CLAWDOLL_GPTSOVITS_REF_AUDIO || "").trim();
  const rawVoice = typeof value?.voice === "string" ? value.voice.trim() : "";

  // Migration: older builds used macOS `say` voices like "Samantha".
  // If we have a GPT-SoVITS reference audio configured, prefer it.
  const looksLikeSystemVoice = rawVoice !== "" && !rawVoice.includes("/") && !rawVoice.endsWith(".wav");
  const voice = envRef && (rawVoice === "" || looksLikeSystemVoice) ? envRef : rawVoice || DEFAULT_TTS_SETTINGS.voice;

  const gptWeightsPath = typeof (value as any)?.gptWeightsPath === "string" ? (value as any).gptWeightsPath.trim() : "";
  const sovitsWeightsPath = typeof (value as any)?.sovitsWeightsPath === "string" ? (value as any).sovitsWeightsPath.trim() : "";
  const modelVersionRaw = typeof (value as any)?.modelVersion === "string" ? (value as any).modelVersion.trim() : "";
  const modelVersion = ["v2", "v2Pro", "v2ProPlus", "v4"].includes(modelVersionRaw) ? modelVersionRaw : "v2";

  return {
    enabled: value?.enabled !== false,
    voice,
    rate: clamp(Math.round(value?.rate ?? DEFAULT_TTS_SETTINGS.rate), 120, 360),
    gptWeightsPath: gptWeightsPath || undefined,
    sovitsWeightsPath: sovitsWeightsPath || undefined,
    modelVersion: modelVersion as any
  };
}

function normalizeSettings(value: Partial<ClawdollSettings> | undefined): ClawdollSettings {
  const dollWindow = value?.dollWindow;
  const live2dTransform = value?.live2dTransform;
  const bubbleWindow = value?.bubbleWindow as any;
  const dollPos = dollWindow as any;

  const sessionKey = typeof (value as any)?.sessionKey === "string" ? (value as any).sessionKey.trim() : "";

  return {
    live2dModel3JsonPath: typeof value?.live2dModel3JsonPath === "string" ? value.live2dModel3JsonPath : undefined,
    bubble: normalizeBubbleConfig(value?.bubble),
    tts: normalizeTtsSettings(value?.tts),
    sessionKey: sessionKey || undefined,
    bubbleWindow: {
      x: clamp(Math.round(bubbleWindow?.x ?? DEFAULT_BUBBLE_WINDOW_POSITION.x), -10000, 10000),
      y: clamp(
        Math.round(
          typeof bubbleWindow?.y === "number"
            ? bubbleWindow.y
            : typeof bubbleWindow?.bottom === "number"
              ? bubbleWindow.bottom - 92
              : DEFAULT_BUBBLE_WINDOW_POSITION.y
        ),
        -10000,
        10000
      )
    },
    dollWindow: {
      width: clamp(Math.round(dollPos?.width ?? DEFAULT_DOLL_WINDOW_SIZE.width), 60, 960),
      height: clamp(Math.round(dollPos?.height ?? DEFAULT_DOLL_WINDOW_SIZE.height), 60, 960),
      x: typeof dollPos?.x === "number" ? clamp(Math.round(dollPos.x), -20000, 20000) : undefined,
      y: typeof dollPos?.y === "number" ? clamp(Math.round(dollPos.y), -20000, 20000) : undefined
    },
    live2dTransform: {
      scale: clamp(Number((live2dTransform as any)?.scale ?? DEFAULT_LIVE2D_TRANSFORM.scale), 0.25, 4),
      offsetX: clamp(Math.round((live2dTransform as any)?.offsetX ?? DEFAULT_LIVE2D_TRANSFORM.offsetX), -1200, 1200),
      offsetY: clamp(Math.round((live2dTransform as any)?.offsetY ?? DEFAULT_LIVE2D_TRANSFORM.offsetY), -1200, 1200)
    }
  };
}

export function loadSettings(userDataPath: string): ClawdollSettings {
  const filePath = path.join(userDataPath, "clawdoll-settings.json");
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ClawdollSettings>;
    return normalizeSettings(parsed && typeof parsed === "object" ? parsed : undefined);
  } catch {
    return normalizeSettings(undefined);
  }
}

export function saveSettings(userDataPath: string, settings: ClawdollSettings): void {
  const filePath = path.join(userDataPath, "clawdoll-settings.json");
  fs.writeFileSync(filePath, JSON.stringify(normalizeSettings(settings), null, 2), "utf8");
}
