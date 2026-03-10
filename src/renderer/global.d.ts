import type { ClawdollApi } from "../shared/contracts";

declare global {
  interface Window {
    clawdoll: ClawdollApi;
  }
}

export {};
