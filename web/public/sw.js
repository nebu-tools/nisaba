// The service worker of Nisaba. It keeps the app's own files, so the page
// loads while the server cannot be reached. It keeps no answer of the API,
// no project file and nothing of the sync socket: a project's text lives
// in IndexedDB (src/sync/device-log.ts).
//
// - /assets/ and the font files carry a content hash in their name: the
//   cache answers first, the network fills it.
// - The page and every other file: the network answers first, and the last
//   good answer is kept for when it does not.
// - /shell.json lists the hashed files of the current build. After a new
//   build is seen, files of older builds are dropped.

const CACHE = "nisaba-shell-1"
const OFF_LIMITS = ["/api/", "/sync/", "/packages/"]

self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))

async function keep(paths) {
  const cache = await caches.open(CACHE)
  await Promise.all(
    paths.map(async (path) => {
      if (!(await cache.match(path))) await cache.add(path).catch(() => {})
    }),
  )
}

async function prune() {
  const response = await fetch("/shell.json", { cache: "no-cache" })
  if (!response.ok) return
  const manifest = await response.json()
  if (!Array.isArray(manifest?.assets)) return
  const assets = manifest.assets.filter((p) => typeof p === "string" && p.startsWith("/"))
  if (assets.length === 0) return
  const current = new Set(assets)
  const cache = await caches.open(CACHE)

  // Fetch the new shell HTML and every missing asset of the new build before
  // updating the cache or pruning older assets, so a failed or partial fetch
  // leaves the previous offline shell intact.
  const shellRes = await fetch("/", { cache: "no-cache" })
  if (shellRes.status !== 200) return
  const toPut = []
  for (const path of current) {
    if (await cache.match(path)) continue
    const res = await fetch(path)
    if (res.status !== 200) return
    toPut.push([path, res])
  }
  await Promise.all(toPut.map(([path, res]) => cache.put(path, res)))
  await cache.put("/", shellRes)

  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname
    if (path.startsWith("/assets/") && !current.has(path)) await cache.delete(request)
  }
}

self.addEventListener("message", (event) => {
  if (event.data?.type !== "keep" || !Array.isArray(event.data.paths)) return
  event.waitUntil(keep(event.data.paths.filter((p) => typeof p === "string" && p.startsWith("/"))).then(() => prune().catch(() => {})))
})

const hashed = (path) => path.startsWith("/assets/") || (path.startsWith("/fonts/") && path !== "/fonts/fonts.json")

async function cacheFirst(request) {
  const cache = await caches.open(CACHE)
  const hit = await cache.match(request, { ignoreVary: true })
  if (hit) return hit
  const response = await fetch(request)
  // A range answer (206) cannot be kept.
  if (response.status === 200) await cache.put(request, response.clone())
  return response
}

async function networkFirst(request, key) {
  const cache = await caches.open(CACHE)
  try {
    const response = await fetch(request)
    if (response.status === 200) await cache.put(key, response.clone())
    return response
  } catch (error) {
    const hit = await cache.match(key, { ignoreVary: true })
    if (hit) return hit
    throw error
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== "GET" || url.origin !== self.location.origin) return
  if (OFF_LIMITS.some((prefix) => url.pathname.startsWith(prefix)) || request.headers.has("range")) return
  if (hashed(url.pathname)) event.respondWith(cacheFirst(request))
  // Every address of the app is the same page.
  else if (request.mode === "navigate") event.respondWith(networkFirst(request, "/"))
  else event.respondWith(networkFirst(request, url.pathname))
})
