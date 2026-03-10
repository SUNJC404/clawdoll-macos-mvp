import fs from "node:fs";
import path from "node:path";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";

export interface DeviceIdentity {
  deviceId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

interface StoredIdentity extends DeviceIdentity {
  version: 1;
  createdAtMs: number;
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function derivePublicKeyRaw(publicKeyPem: string): Buffer {
  return createPublicKey(publicKeyPem).export({
    type: "spki",
    format: "der"
  }) as Buffer;
}

function fingerprintPublicKey(publicKeyPem: string): string {
  return createHash("sha256").update(derivePublicKeyRaw(publicKeyPem)).digest("hex");
}

function normalizeDeviceMetadataForAuth(value: string | undefined): string {
  if (!value) return "";
  return value.trim().replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));
}

export function buildDeviceAuthPayloadV3(params: {
  deviceId: string;
  clientId: string;
  clientMode: string;
  role: string;
  scopes: string[];
  signedAtMs: number;
  token: string | null;
  nonce: string;
  platform: string;
  deviceFamily?: string;
}): string {
  return [
    "v3",
    params.deviceId,
    params.clientId,
    params.clientMode,
    params.role,
    params.scopes.join(","),
    String(params.signedAtMs),
    params.token ?? "",
    params.nonce,
    normalizeDeviceMetadataForAuth(params.platform),
    normalizeDeviceMetadataForAuth(params.deviceFamily)
  ].join("|");
}

export function publicKeyRawBase64UrlFromPem(publicKeyPem: string): string {
  return base64UrlEncode(derivePublicKeyRaw(publicKeyPem));
}

export function signDevicePayload(privateKeyPem: string, payload: string): string {
  return base64UrlEncode(sign(null, Buffer.from(payload, "utf8"), privateKeyPem));
}

export function loadOrCreateDeviceIdentity(filePath: string): DeviceIdentity {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredIdentity>;
    if (
      parsed?.version === 1 &&
      typeof parsed.deviceId === "string" &&
      typeof parsed.publicKeyPem === "string" &&
      typeof parsed.privateKeyPem === "string"
    ) {
      const derivedId = fingerprintPublicKey(parsed.publicKeyPem);
      if (derivedId === parsed.deviceId) {
        return {
          deviceId: parsed.deviceId,
          publicKeyPem: parsed.publicKeyPem,
          privateKeyPem: parsed.privateKeyPem
        };
      }
    }
  } catch {
    // Fall through to generation.
  }

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const identity: StoredIdentity = {
    version: 1,
    deviceId: fingerprintPublicKey(
      publicKey.export({
        type: "spki",
        format: "pem"
      }).toString()
    ),
    publicKeyPem: publicKey.export({
      type: "spki",
      format: "pem"
    }).toString(),
    privateKeyPem: privateKey.export({
      type: "pkcs8",
      format: "pem"
    }).toString(),
    createdAtMs: Date.now()
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(identity, null, 2)}\n`, "utf8");
  return {
    deviceId: identity.deviceId,
    publicKeyPem: identity.publicKeyPem,
    privateKeyPem: identity.privateKeyPem
  };
}
