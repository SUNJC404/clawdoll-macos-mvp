# ClawDoll macOS MVP

Electron + TypeScript MVP for a macOS OpenClaw desktop companion. This build targets a same-host Gateway at `ws://127.0.0.1:18789` and stays bound to the fixed session key:

- `agent:main:telegram:direct:5476519241`

## Behavior

On launch, the app now uses separate Electron windows:

- `dollWindow`: transparent, frameless desktop overlay with only the Live2D placeholder canvas
- `bubbleWindow`: small transparent hover bubble near the doll with message input, send button, and hamburger menu
  - now also shows a transient typing indicator after `chat.send` ack and a one-line reply summary after assistant final
- `drawerWindow`: separate controls window with history, click-through toggle, always-on-top toggle, refresh, self-test, and quit

Default desktop behavior:

- Only the transparent doll overlay is visible at startup
- Hovering the doll window shows the bubble
- Moving off both the doll and bubble hides the bubble after a short delay
- Clicking the bubble hamburger opens the controls drawer
- Closing the drawer does not affect the doll overlay

The main-process Gateway client is still the source of truth. All renderer windows subscribe to the same gateway state and chat events over IPC.

## What is implemented

- Same-host OpenClaw Gateway client in the Electron main process
  - `connect.challenge -> connect -> hello-ok`
  - protocol `3`
  - `chat.history`, `chat.send`, `chat.abort`, `sessions.list`
- Transparent overlay window with hover-triggered controls bubble
- Separate controls drawer window with live history and overlay toggles
- Derived `ui:chat-status` events in the main process so bubble and drawer stay in sync on `ack`, `delta`, `final`, `aborted`, and `error`
- Toggleable click-through via `BrowserWindow.setIgnoreMouseEvents(...)`
- Toggleable always-on-top behavior for the overlay windows
- Bubble position/size controls persisted in settings (`offsetX`, `offsetY`, `width`)
- Runtime auth behavior
  - reads `OPENCLAW_GATEWAY_TOKEN` from shell env or local `.env`
  - stores a fresh `deviceToken` after successful connect
  - prefers stored `deviceToken` on later runs, falling back to `OPENCLAW_GATEWAY_TOKEN`
  - tries macOS Keychain first via `security`
  - falls back to a JSON file under Electron `userData` if Keychain access fails
- Device identity persistence under Electron `userData`
- Incremental assistant output in the drawer as `chat` delta/final events arrive

## Setup

1. Install dependencies:

```bash
npm install
```

2. Copy the env template:

```bash
cp .env.example .env
```

3. Set a real Gateway token in `.env` or your shell:

```bash
OPENCLAW_GATEWAY_TOKEN=your-token-here
```

## Run

```bash
npm run dev
```

`npm run dev` rebuilds the main process and all three renderer bundles, then launches Electron.

## Build

```bash
npm run build
```

This compiles TypeScript to `dist/` and bundles:

- `dist/renderer/doll.js`
- `dist/renderer/bubble.js`
- `dist/renderer/drawer.js`

It does not package a signed `.app` bundle yet.

## Controls

Bubble window:

- message input
- send button
- hamburger button to open the drawer
- transient typing/summary strip above the input

Drawer window:

- live chat history
- bubble width / offset tuning
- `Click-through` toggle
- `Always on top` toggle
- `Refresh`
- `Self-test`
- `Quit`

App menu actions under `ClawDoll`:

- `Open Controls` with `CmdOrCtrl+Shift+D`
- `Reconnect Gateway` with `CmdOrCtrl+Shift+R`
- `Toggle Click-Through` with `CmdOrCtrl+Shift+C`
- `Toggle Always On Top` with `CmdOrCtrl+Shift+A`

## Self-test flow

1. Start the app with `npm run dev`.
2. Hover the doll to reveal the bubble.
3. Open the drawer from the bubble menu.
4. Wait for the Gateway status to become `CONNECTED`.
5. Click `Self-test`.
6. Confirm the drawer updates the latest `runId` and run state (`ack`, then `delta` / `final` or another terminal state).
7. Confirm the Electron main-process console shows the Gateway lifecycle logs.

The self-test sends this deterministic message format:

```text
[self-test] ClawDoll deterministic renderer self-test @ 2026-03-10T02:39:00.000Z
```

Logs intentionally redact sensitive values. Tokens and stored device tokens are never printed.

## Project layout

- `src/main/`: Electron main process, Gateway client, multi-window orchestration, auth, Keychain fallback
- `src/preload/`: narrow IPC bridge shared by all windows
- `src/renderer/doll.*`: transparent overlay renderer
- `src/renderer/bubble.*`: hover bubble renderer
- `src/renderer/drawer.*`: controls/history renderer
- `src/renderer/shared/`: shared renderer helpers
- `src/shared/`: IPC and data contracts

## TTS (GPT-SoVITS)

ClawDoll now uses **GPT-SoVITS** for TTS (replacing the macOS `say` command).

### Requirements
- A running GPT-SoVITS API server (`api_v2.py`) on your machine
- `afplay` (built into macOS) for WAV playback

### Start GPT-SoVITS API (example)
In your GPT-SoVITS environment:

```bash
python api_v2.py -a 127.0.0.1 -p 9880 -c GPT_SoVITS/configs/tts_infer.yaml
```

### Configure ClawDoll
Set these env vars in `.env`:

```bash
# GPT-SoVITS API base URL
CLAWDOLL_GPTSOVITS_URL=http://127.0.0.1:9880

# Reference audio for the target voice (used as ref_audio_path)
# You can also paste this path into the Drawer UI "TTS Voice" field.
CLAWDOLL_GPTSOVITS_REF_AUDIO=/absolute/path/to/ref.wav

# Optional: force language (otherwise: simple auto-detect zh/en)
# CLAWDOLL_GPTSOVITS_TEXT_LANG=zh
# CLAWDOLL_GPTSOVITS_PROMPT_LANG=zh

# Optional: prompt text used for the reference audio
# CLAWDOLL_GPTSOVITS_PROMPT_TEXT=...
```

### UI mapping
- Drawer `TTS Voice` → GPT-SoVITS `ref_audio_path`
- Drawer `TTS Rate` (120..360) → GPT-SoVITS `speed_factor` (~0.67..2.0)

If the API is unreachable or the reference audio is missing, ClawDoll logs an error in the main-process console.

## Live2D (Cubism 4) model loading

This MVP can load a local `.model3.json` via PixiJS + `pixi-live2d-display`.

Set the environment variable:

```bash
CLAWDOLL_LIVE2D_MODEL3_JSON=/absolute/path/to/your.model3.json
```

You can also use a path relative to the app root:

```bash
CLAWDOLL_LIVE2D_MODEL3_JSON=../live2d/Haru/Haru.model3.json
```

On startup, the main process resolves that path, finds a local `live2dcubismcore.min.js`, then serves both the model directory and Cubism Core over a localhost HTTP server so the Electron `file://` renderer can load them safely. If the env var is unset, the model is missing, Cubism Core cannot be found, or the renderer load fails, the doll window stays on the placeholder canvas and logs the error.

If no model is configured, ClawDoll now switches into a visible placeholder mode: the doll and bubble show subtle outlines, the doll auto-enables click-through, and importing a valid model automatically turns click-through back off.

Notes:
- Do not commit model assets unless licensing is clear.
- Keep textures/moc3/motions in the same directory tree as the `.model3.json` (the model uses relative paths).
- Keep `live2dcubismcore.min.js` locally available. The app looks next to the model, in a nearby `Core/` directory, or under `vendor/live2d/`.

Quick test:

1. Point `CLAWDOLL_LIVE2D_MODEL3_JSON` at a local Cubism 4 `.model3.json`.
2. Make sure `live2dcubismcore.min.js` exists near that model tree.
3. Run `npm run dev`.
4. Confirm the doll window renders the Live2D model. If not, check the Electron console for `[live2d]` errors and verify the fallback placeholder still renders.

## Next: animation state mapping

Once rendering is stable:

1. Add a per-model `mapping.json` for canonical states like `idle`, `listen`, `think`, and `speak`.
2. Feed chat/voice activity into a motion/parameter state machine (mouth/eye/head).
