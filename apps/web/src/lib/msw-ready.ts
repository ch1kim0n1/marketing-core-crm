// Resolved once the MSW service worker is active (or immediately outside mock
// mode). Page queries must wait for this or they race the worker startup and
// hit the real server.
let resolveReady: (() => void) | null = null;

export const mswReadyPromise: Promise<void> = new Promise((resolve) => {
  resolveReady = resolve;
});

export function markMswReady(): void {
  resolveReady?.();
}
