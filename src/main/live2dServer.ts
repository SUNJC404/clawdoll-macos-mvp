import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { logMain } from "./logging";
import type { Live2DRendererConfig } from "../shared/contracts";

// MVP: we load Cubism Core from Live2D's hosted script (see coreScriptUrl below).

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".json": "application/json; charset=utf-8",
  ".moc3": "application/octet-stream",
  ".mp3": "audio/mpeg",
  ".png": "image/png",
  ".wav": "audio/wav"
};

export interface Live2DAssetPaths {
  modelJsonPath: string;
  modelRoot: string;
}

export interface Live2DServerHandle {
  config: Live2DRendererConfig;
  close(): Promise<void>;
}

function isFile(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function isWithinRoot(root: string, candidatePath: string): boolean {
  const relativePath = path.relative(root, candidatePath);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function safeJoin(baseDir: string, relativePath: string): string | null {
  const cleanedPath = path.normalize(relativePath).replace(/^([/\\])+/, "");
  const absolutePath = path.resolve(baseDir, cleanedPath);
  return isWithinRoot(baseDir, absolutePath) ? absolutePath : null;
}

function encodeUrlPath(relativePath: string): string {
  return relativePath.split(path.sep).map(encodeURIComponent).join("/");
}

function contentTypeFor(filePath: string): string {
  const fileName = path.basename(filePath);
  if (
    fileName.endsWith(".model3.json") ||
    fileName.endsWith(".motion3.json") ||
    fileName.endsWith(".exp3.json") ||
    fileName.endsWith(".physics3.json") ||
    fileName.endsWith(".pose3.json") ||
    fileName.endsWith(".cdi3.json")
  ) {
    return "application/json; charset=utf-8";
  }

  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function resolveLive2DAssetPaths(modelJsonPath: string, appRoot: string): Live2DAssetPaths | null {
  if (!modelJsonPath.endsWith(".model3.json")) {
    logMain("live2d", "Ignoring CLAWDOLL_LIVE2D_MODEL3_JSON because it does not point to a .model3.json file", {
      modelJsonPath
    });
    return null;
  }

  if (!isFile(modelJsonPath)) {
    logMain("live2d", "Configured Live2D model file was not found", { modelJsonPath });
    return null;
  }

  const modelRoot = path.dirname(modelJsonPath);
  // We don't require a local Cubism Core file for MVP.
  // The renderer will load Cubism Core from a hosted script.
  void appRoot;
  return {
    modelJsonPath,
    modelRoot
  };
}

export async function startLive2DServer(paths: Live2DAssetPaths): Promise<Live2DServerHandle> {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-store");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("method not allowed");
        return;
      }

      let fullPath: string | null = null;
      if (url.pathname.startsWith("/model/")) {
        const relativePath = decodeURIComponent(url.pathname.slice("/model/".length));
        fullPath = safeJoin(paths.modelRoot, relativePath);
      }

      if (!fullPath || !isFile(fullPath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }

      res.writeHead(200, { "Content-Type": contentTypeFor(fullPath) });
      if (req.method === "HEAD") {
        res.end();
        return;
      }

      fs.createReadStream(fullPath).pipe(res);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("server error");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();

  const addr = server.address();
  const port = typeof addr === "object" && addr ? (addr as AddressInfo).port : 0;
  const config: Live2DRendererConfig = {
    modelJsonUrl: `http://127.0.0.1:${port}/model/${encodeUrlPath(path.relative(paths.modelRoot, paths.modelJsonPath))}`,
    coreScriptUrl: "https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js"
  };

  logMain("live2d", "Serving Live2D model assets over localhost", {
    modelJsonPath: paths.modelJsonPath,
    port
  });

  return {
    config,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
