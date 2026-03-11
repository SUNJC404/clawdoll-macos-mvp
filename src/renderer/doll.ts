import * as PIXI from "pixi.js";
import type { AppSettingsSnapshot, Live2DRendererConfig, Live2DTransform } from "../shared/contracts";

type FaceEmotion = "neutral" | "excited" | "confused" | "sad";

type Live2DWindow = Window & typeof globalThis & {
  PIXI?: typeof PIXI;
  Live2DCubismCore?: unknown;
  __clawdollCubismCorePromise?: Promise<void>;
};

const hitArea = document.getElementById("hit-area") as HTMLElement | null;
const live2dCanvas = document.getElementById("doll-live2d-canvas") as HTMLCanvasElement | null;
const placeholder = document.getElementById("doll-placeholder") as HTMLElement | null;

let boundsHintTimer: number | null = null;
function showBoundsHint(): void {
  if (!hitArea) return;
  hitArea.classList.add("show-bounds");
  if (boundsHintTimer) window.clearTimeout(boundsHintTimer);
  boundsHintTimer = window.setTimeout(() => {
    hitArea.classList.remove("show-bounds");
    boundsHintTimer = null;
  }, 900);
}

// No placeholder renderer: if there's no model configured, the overlay remains empty/transparent.
function drawPlaceholder(_canvas: HTMLCanvasElement): () => void {
  return () => {};
}

/* legacy placeholder implementation removed */
function __unused_placeholder_removed(): void {
  // (kept to minimize diff noise)
}

/*
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};

  let disposed = false;
  let frameHandle = 0;

  const resize = () => {
    const ratio = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.floor(rect.width * ratio));
    canvas.height = Math.max(1, Math.floor(rect.height * ratio));
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  };

  const render = (time: number) => {
    if (disposed) return;

    const t = time / 1000;
    const blink = Math.max(0.12, Math.abs(Math.sin(t * 1.2)) > 0.95 ? 0.08 : 1);
    const bob = Math.sin(t * 1.8) * 4;
    const w = canvas.clientWidth || 300;
    const h = canvas.clientHeight || 300;

    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = "rgba(116, 221, 214, 0.14)";
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, Math.min(w, h) * 0.42, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#f5dcc4";
    ctx.beginPath();
    ctx.arc(w / 2, h / 2 + 15 + bob, Math.min(w, h) * 0.25, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#1f2432";
    ctx.beginPath();
    ctx.ellipse(w / 2 - 28, h / 2 + 5 + bob, 10, 16 * blink, 0, 0, Math.PI * 2);
    ctx.ellipse(w / 2 + 28, h / 2 + 5 + bob, 10, 16 * blink, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = "#1f2432";
    ctx.lineWidth = 5;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(w / 2, h / 2 + 20 + bob);
    ctx.lineTo(w / 2, h / 2 + 36 + bob);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(w / 2 - 16, h / 2 + 48 + bob);
    ctx.quadraticCurveTo(w / 2, h / 2 + 62 + bob, w / 2 + 16, h / 2 + 48 + bob);
    ctx.stroke();

    ctx.fillStyle = "#ff9151";
    ctx.beginPath();
    ctx.arc(w / 2, h / 2 + 62 + bob, 18 + Math.sin(t * 6) * 2, 0, Math.PI * 2);
    ctx.fill();

    frameHandle = window.requestAnimationFrame(render);
  };

  window.addEventListener("resize", resize);
  resize();
  frameHandle = window.requestAnimationFrame(render);

  return () => {
    disposed = true;
    window.cancelAnimationFrame(frameHandle);
    window.removeEventListener("resize", resize);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };
}
*/

async function ensureCubismCore(scriptUrl: string): Promise<void> {
  const live2dWindow = window as Live2DWindow;
  if (live2dWindow.Live2DCubismCore) return;

  if (!live2dWindow.__clawdollCubismCorePromise) {
    live2dWindow.__clawdollCubismCorePromise = new Promise<void>((resolve, reject) => {
      const existingScript = document.querySelector<HTMLScriptElement>(`script[data-live2d-core="${scriptUrl}"]`);
      if (existingScript) {
        existingScript.addEventListener("load", () => resolve(), { once: true });
        existingScript.addEventListener("error", () => reject(new Error(`Failed to load ${scriptUrl}`)), { once: true });
        return;
      }

      const script = document.createElement("script");
      script.async = true;
      script.src = scriptUrl;
      script.dataset.live2dCore = scriptUrl;
      script.addEventListener("load", () => resolve(), { once: true });
      script.addEventListener("error", () => reject(new Error(`Failed to load ${scriptUrl}`)), { once: true });
      document.head.appendChild(script);
    });
  }

  await live2dWindow.__clawdollCubismCorePromise;
  if (!live2dWindow.Live2DCubismCore) {
    throw new Error("Cubism Core loaded without exposing window.Live2DCubismCore.");
  }
}

function fitModel(app: PIXI.Application, model: any, transform: Live2DTransform, baseScale: number): void {
  const bounds = model.getLocalBounds();
  if (!bounds.width || !bounds.height) return;

  // IMPORTANT: window resize should NOT auto-scale the model.
  // We compute baseScale once at startup and then keep it stable; resizing the window crops instead.
  const scale = baseScale * (transform.scale || 1);

  model.anchor.set(0.5, 0.5);
  model.scale.set(scale);
  model.position.set(app.renderer.width / 2 + transform.offsetX, app.renderer.height * 0.78 + transform.offsetY);
}

function inferEmotion(text: string): FaceEmotion {
  const normalized = text.toLowerCase();
  if (normalized.includes("sorry")) {
    return "sad";
  }
  if (text.includes("!")) {
    return "excited";
  }
  if (text.includes("?")) {
    return "confused";
  }
  return "neutral";
}

class Live2DFaceAnimator {
  private speaking = false;
  private emotion: FaceEmotion = "neutral";
  private mouthValue = 0;
  private raf = 0;
  private readonly phase = Math.random() * Math.PI * 2;
  private readonly parameterAvailability = new Map<string, boolean>();

  constructor(private readonly model: any) {
    this.tick = this.tick.bind(this);
    this.raf = window.requestAnimationFrame(this.tick);
  }

  setSpeaking(next: boolean): void {
    this.speaking = next;
    if (!next) {
      this.mouthValue = 0;
      this.applyParam("ParamMouthOpenY", 0);
    }
  }

  setEmotionFromText(text: string): void {
    this.emotion = inferEmotion(text);
  }

  dispose(): void {
    window.cancelAnimationFrame(this.raf);
    this.applyParam("ParamMouthOpenY", 0);
  }

  private tick(time: number): void {
    const targetMouth = this.speaking ? this.computeMouth(time) : 0;
    this.mouthValue += (targetMouth - this.mouthValue) * 0.22;
    this.applyEmotion(time);
    this.applyParam("ParamMouthOpenY", Math.max(0, Math.min(1, this.mouthValue)));
    this.raf = window.requestAnimationFrame(this.tick);
  }

  private computeMouth(time: number): number {
    const t = time / 1000;
    const base = 0.16 + 0.24 * ((Math.sin(t * 8 + this.phase) + 1) / 2);
    const cadence = 0.38 + 0.62 * ((Math.sin(t * 5.1 + this.phase * 0.7) + 1) / 2);
    const drift = 0.08 * ((Math.sin(t * 13.4 + this.phase * 1.3) + 1) / 2);
    return Math.min(1, base * cadence + drift);
  }

  private applyEmotion(time: number): void {
    const sway = Math.sin(time / 1000 + this.phase);
    const values: Record<FaceEmotion, Record<string, number>> = {
      neutral: {
        ParamEyeSmile: 0,
        ParamMouthSmile: 0.1,
        ParamBrowLY: 0,
        ParamBrowRY: 0,
        ParamAngleX: 0,
        ParamAngleY: 0
      },
      excited: {
        ParamEyeSmile: 0.8,
        ParamMouthSmile: 0.65,
        ParamBrowLY: 0.2,
        ParamBrowRY: 0.2,
        ParamAngleX: sway * 4,
        ParamAngleY: -1.5
      },
      confused: {
        ParamEyeSmile: 0.05,
        ParamMouthSmile: -0.05,
        ParamBrowLY: 0.35,
        ParamBrowRY: -0.2,
        ParamAngleX: -3,
        ParamAngleY: 2.5
      },
      sad: {
        ParamEyeSmile: 0,
        ParamMouthSmile: -0.45,
        ParamBrowLY: -0.35,
        ParamBrowRY: -0.35,
        ParamAngleX: 0,
        ParamAngleY: 4
      }
    };

    for (const [id, value] of Object.entries(values[this.emotion])) {
      this.applyParam(id, value);
    }
  }

  private applyParam(id: string, value: number): void {
    if (!this.hasParam(id)) return;
    try {
      this.model.setParameterValueById(id, value);
    } catch {
      // Missing or incompatible parameters are ignored for MVP robustness.
    }
  }

  private hasParam(id: string): boolean {
    if (this.parameterAvailability.has(id)) {
      return this.parameterAvailability.get(id) ?? false;
    }

    try {
      const coreModel = this.model?.internalModel?.coreModel;
      const available =
        Boolean(coreModel) &&
        typeof coreModel.getParameterIndex === "function" &&
        coreModel.getParameterIndex(id) >= 0;
      this.parameterAvailability.set(id, available);
      return available;
    } catch {
      this.parameterAvailability.set(id, false);
      return false;
    }
  }
}

let faceAnimator: Live2DFaceAnimator | null = null;

async function mountLive2D(canvas: HTMLCanvasElement, live2d: Live2DRendererConfig, transform: Live2DTransform): Promise<{ model: any }> {
  const live2dWindow = window as Live2DWindow;
  // expose PIXI so the plugin can hook into ticker automatically
  live2dWindow.PIXI = PIXI;

  await ensureCubismCore(live2d.coreScriptUrl);

  // Import the Cubism4 bundle only after core is ready (otherwise the module throws).
  const { Live2DModel } = (await import("pixi-live2d-display/cubism4")) as any;

  const app = new PIXI.Application({
    view: canvas,
    resizeTo: canvas.parentElement ?? undefined,
    resolution: window.devicePixelRatio || 1,
    autoDensity: true,
    antialias: true,
    backgroundAlpha: 0
  });

  try {
    const model = await Live2DModel.from(live2d.modelJsonUrl, {
      autoFocus: false,
      autoHitTest: true,
      autoInteract: false,
      ticker: PIXI.Ticker.shared
    });

    app.stage.addChild(model);

    let currentTransform = { ...transform };

    // Compute base scale once from the initial window size.
    const bounds = model.getLocalBounds();
    const maxWidth = app.renderer.width * 0.8;
    const maxHeight = app.renderer.height * 0.88;
    const baseScale = bounds.width && bounds.height ? Math.min(maxWidth / bounds.width, maxHeight / bounds.height) : 1;

    const repositionOnly = () => {
      // Keep scale stable; only recenter based on new viewport.
      fitModel(app, model, currentTransform, baseScale);
    };

    repositionOnly();
    app.renderer.on("resize", repositionOnly);

    // Live updates from the control drawer.
    window.clawdoll.onLive2DTransform?.((next) => {
      currentTransform = { ...next };
      repositionOnly();
    });

    return { model };
  } catch (error) {
    app.destroy(true, { children: true });
    throw error;
  }
}

async function bootstrapDollRenderer(): Promise<void> {
  if (!live2dCanvas) return;

  try {
    const bootstrap = await window.clawdoll.getBootstrap();
    applySettings(bootstrap.settings);

    // Show a brief bounds hint when the window is resized from the Controls panel.
    window.clawdoll.onDollResizeHint?.(() => showBoundsHint());
    if (!bootstrap.live2d) {
      live2dCanvas.hidden = true;
      if (placeholder) placeholder.hidden = false;
      return;
    }

    const { model } = await mountLive2D(live2dCanvas, bootstrap.live2d, bootstrap.live2dTransform);
    faceAnimator?.dispose();
    faceAnimator = new Live2DFaceAnimator(model);
    live2dCanvas.hidden = false;
    if (placeholder) placeholder.hidden = true;

    // Pointer pass-through unless actually over the model.
    const toLocal = (ev: MouseEvent) => {
      const rect = live2dCanvas.getBoundingClientRect();
      const x = ((ev.clientX - rect.left) / rect.width) * (model.width || rect.width);
      const y = ((ev.clientY - rect.top) / rect.height) * (model.height || rect.height);
      return { x, y };
    };

    live2dCanvas.addEventListener("mousemove", (ev) => {
      const { x, y } = toLocal(ev);

      // Fallback: treat any point inside the model bounds as a hit.
      // This makes interaction (drag/dblclick) work across the whole character,
      // even if the model's named hit-areas are sparse.
      const w = Number(model.width || 0);
      const h = Number(model.height || 0);
      const withinBounds = w > 0 && h > 0 && x >= 0 && y >= 0 && x <= w && y <= h;

      let hit = withinBounds;
      try {
        if (typeof model.hitTest === "function") {
          const res = model.hitTest(x, y);
          if (typeof res === "boolean") {
            hit = res;
          } else if (Array.isArray(res)) {
            hit = res.length > 0 || withinBounds;
          } else if (typeof res === "string") {
            hit = Boolean(res) || withinBounds;
          } else if (res) {
            // Unknown truthy return type; treat as hit.
            hit = true;
          }
        }
      } catch {
        // Keep fallback.
        hit = withinBounds;
      }

      void window.clawdoll.setDollHitTest({ hit });
    });
    live2dCanvas.addEventListener("mouseleave", () => {
      void window.clawdoll.setDollHitTest({ hit: false });
    });
  } catch (error) {
    console.error("[live2d] Live2D renderer failed", error);
    faceAnimator?.dispose();
    faceAnimator = null;
    live2dCanvas.hidden = true;
    if (placeholder) placeholder.hidden = false;
  }
}

void bootstrapDollRenderer();

function applySettings(settings: AppSettingsSnapshot): void {
  hitArea?.classList.toggle("no-model", settings.noModelMode);
  if (placeholder) {
    placeholder.hidden = !settings.noModelMode;
  }
}

window.clawdoll.onSettings((settings) => {
  applySettings(settings);
});
window.clawdoll.onTtsState((state) => {
  faceAnimator?.setSpeaking(state.speaking);
});
window.clawdoll.onUiChatStatus((event) => {
  if (event.state === "final" && event.text) {
    faceAnimator?.setEmotionFromText(event.text);
  }
});

let hoverTimer: number | null = null;
function setHovering(next: boolean): void {
  if (hoverTimer) {
    window.clearTimeout(hoverTimer);
    hoverTimer = null;
  }
  // Bubble is user-positioned, but we still use hover to show/hide it.
  void window.clawdoll.setHoverState({ source: "doll", hovering: next });
}

// Only show bubble when cursor is very close.
// We use a strict hover hit-area AND a proximity check to reduce accidental popups.
let lastHover = false;
function proximityCheck(ev: MouseEvent): void {
  if (!hitArea) return;
  const rect = hitArea.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = ev.clientX - cx;
  const dy = ev.clientY - cy;
  const dist = Math.sqrt(dx * dx + dy * dy);
  const threshold = Math.min(rect.width, rect.height) * 0.45;
  const near = dist <= threshold;
  if (near !== lastHover) {
    lastHover = near;
    setHovering(near);
  }
}

let dragging = false;
let dragMoveRaf = 0;
let lastDragEvent: MouseEvent | null = null;

function scheduleDragUpdate(): void {
  if (!dragging || !lastDragEvent) return;
  if (dragMoveRaf) return;
  dragMoveRaf = window.requestAnimationFrame(() => {
    dragMoveRaf = 0;
    if (!dragging || !lastDragEvent) return;
    void window.clawdoll.updateDollDrag({ screenX: lastDragEvent.screenX, screenY: lastDragEvent.screenY });
  });
}

if (hitArea) {
  hitArea.addEventListener("mousemove", (ev) => {
    proximityCheck(ev);
    if (dragging) {
      lastDragEvent = ev;
      scheduleDragUpdate();
    }
  });
  hitArea.addEventListener("mousedown", (ev) => {
    // Drag the doll by grabbing the character area.
    dragging = true;
    lastDragEvent = ev;
    void window.clawdoll.beginDollDrag({ screenX: ev.screenX, screenY: ev.screenY });
  });

  hitArea.addEventListener("dblclick", (ev) => {
    // Double-click on the model to stop TTS immediately.
    ev.preventDefault();
    ev.stopPropagation();
    void window.clawdoll.stopTts();
  });

  // File drag-drop is handled by the Bubble window now.
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    lastDragEvent = null;
    void window.clawdoll.endDollDrag();
  });
  hitArea.addEventListener("mouseleave", () => {
    lastHover = false;
    hoverTimer = window.setTimeout(() => setHovering(false), 250);
  });
}
