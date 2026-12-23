self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()))
self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      await Promise.all((await caches.keys()).filter((key) => key.startsWith("nisaba-")).map((key) => caches.delete(key)))
      await self.registration.unregister()
    })(),
  ),
)
