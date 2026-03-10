import * as PIXI from "pixi.js";
import type { AppSettingsSnapshot, Live2DRendererConfig, Live2DTransform } from "../shared/contracts";

type Live2DWindow = Window & typeof globalThis & {
  PIXI?: typeof PIXI;
  Live2DCubismCore?: unknown;
  __clawdollCubismCorePromise?: Promise<void>;
};

const hitArea = document.getElementById("hit-area") as HTMLElement | null;
const live2dCanvas = document.getElementById("doll-live2d-canvas") as HTMLCanvasElement | null;
const placeholder = document.getElementById("doll-placeholder") as HTMLElement | null;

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

function fitModel(app: PIXI.Application, model: any, transform: Live2DTransform): void {
  const bounds = model.getLocalBounds();
  if (!bounds.width || !bounds.height) return;

  const maxWidth = app.renderer.width * 0.8;
  const maxHeight = app.renderer.height * 0.88;
  const baseScale = Math.min(maxWidth / bounds.width, maxHeight / bounds.height);
  const scale = baseScale * (transform.scale || 1);

  model.anchor.set(0.5, 0.5);
  model.scale.set(scale);
  model.position.set(app.renderer.width / 2 + transform.offsetX, app.renderer.height * 0.78 + transform.offsetY);
}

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

    const resizeModel = () => {
      fitModel(app, model, currentTransform);
    };

    resizeModel();
    app.renderer.on("resize", resizeModel);

    // Live updates from the control drawer.
    window.clawdoll.onLive2DTransform?.((next) => {
      currentTransform = { ...next };
      resizeModel();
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
    if (!bootstrap.live2d) {
      live2dCanvas.hidden = true;
      if (placeholder) placeholder.hidden = false;
      return;
    }

    const { model } = await mountLive2D(live2dCanvas, bootstrap.live2d, bootstrap.live2dTransform);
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
      let hit = false;
      try {
        hit = typeof model.hitTest === "function" ? model.hitTest(x, y) : true;
      } catch {
        hit = true;
      }
      void window.clawdoll.setDollHitTest({ hit });
    });
    live2dCanvas.addEventListener("mouseleave", () => {
      void window.clawdoll.setDollHitTest({ hit: false });
    });
  } catch (error) {
    console.error("[live2d] Live2D renderer failed", error);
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
