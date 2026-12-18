import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Active-run handle the orchestration entry points expose to the shared session guards. */
export type ActiveRun = { controller: AbortController; task: Promise<void> };

// A leaf module on purpose: /workflow and /finish test mutual exclusion here without importing each other.
const probes: Array<() => boolean> = [];

export function registerRunProbe(probe: () => boolean): void {
  probes.push(probe);
}

/** True while any orchestration run (a /workflow task or the /finish chain) is active in this session. */
export function anyRunActive(): boolean {
  return probes.some((probe) => probe());
}

/** Session guards for an active run: block tree/switch/fork while running and abort on shutdown. */
export function registerRunGuards(pi: ExtensionAPI, active: () => ActiveRun | undefined): void {
  pi.on("session_before_tree", () => active() ? { cancel: true } : undefined);
  pi.on("session_before_switch", () => active() ? { cancel: true } : undefined);
  pi.on("session_before_fork", () => active() ? { cancel: true } : undefined);
  pi.on("session_shutdown", async () => {
    const current = active();
    current?.controller.abort();
    await current?.task;
  });
}
