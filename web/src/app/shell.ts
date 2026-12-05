/**
 * Keeps the app's own files on this device, so a reload works while the
 * server cannot be reached. The service worker (public/sw.js) answers from
 * its cache then. This module registers it and tells it which files the
 * page loaded before the worker took over.
 */

function loadedFiles(): string[] {
  return performance
    .getEntriesByType("resource")
    .map((entry) => new URL(entry.name))
    .filter((url) => url.origin === location.origin && (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/fonts/")))
    .map((url) => url.pathname)
}

/** Asks the service worker to keep these paths, and the page itself. */
export function keep(paths: string[]): void {
  if (!("serviceWorker" in navigator)) return
  void navigator.serviceWorker.ready.then((registration) => registration.active?.postMessage({ type: "keep", paths: ["/", ...paths] })).catch(() => {})
}

export function keepShell(): void {
  // The development server changes its files all the time; nothing is kept there.
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return
  navigator.serviceWorker
    .register("/sw.js")
    .then(() => keep(loadedFiles()))
    .catch(() => {})
}
