/**
 * E2E tests for N6: assets, fonts, Typst package cache, and the administration
 * screen (light/dark axe checks, package add/list/delete, project font + image
 * upload, browser preview compilation with a cached package, and PDF export).
 */
import AxeBuilder from "@axe-core/playwright"
import { createServer, type Server as HttpServer } from "node:http"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { test as base, expect, type BrowserContext, type Page } from "@playwright/test"
import { Server, World, saveState } from "./harness"

/** Builds a minimal POSIX ustar `.tar.gz` archive from `(path, content)` pairs. */
function buildTarGz(files: { path: string; data: Uint8Array }[]): Buffer {
  const chunks: Buffer[] = []
  for (const { path, data } of files) {
    const header = Buffer.alloc(512, 0)
    header.write(path, 0, 100, "utf8")
    header.write("0000644\0", 100, 8, "ascii")
    header.write("0000000\0", 108, 8, "ascii")
    header.write("0000000\0", 116, 8, "ascii")
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii")
    header.write("00000000000\0", 136, 12, "ascii")
    header.fill(0x20, 148, 156)
    header.write("0", 156, 1, "ascii")
    header.write("ustar\0", 257, 6, "ascii")
    header.write("00", 263, 2, "ascii")
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]!
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii")
    chunks.push(header)
    const body = Buffer.from(data)
    chunks.push(body)
    const pad = (512 - (body.length % 512)) % 512
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

async function startMockRegistry(): Promise<{ url: string; close: () => Promise<void> }> {
  const pkgArchive = buildTarGz([
    {
      path: "typst.toml",
      data: Buffer.from('[package]\nname = "shells"\nversion = "0.1.0"\nentrypoint = "lib.typ"\n'),
    },
    {
      path: "lib.typ",
      data: Buffer.from('#let whelk = [Whelk from cached package]'),
    },
  ])

  const httpServer: HttpServer = createServer((req, res) => {
    if (req.url === "/preview/shells-0.1.0.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip", "content-length": pkgArchive.length })
      res.end(pkgArchive)
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
  const address = httpServer.address()
  if (!address || typeof address === "string") throw new Error("failed to bind mock registry")
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  }
}

async function checkAxe(page: Page, what: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme })
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
      .analyze()
    const found = results.violations.map(
      (v) => `${v.id}: ${v.help} — ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`,
    )
    expect(found, `${what}, ${colorScheme}`).toEqual([])
  }
}

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
  0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
])

function sampleFontBytes(): { name: string; bytes: Buffer } {
  const dir = join(import.meta.dirname, "../public/fonts")
  const file = readdirSync(dir).find((f) => f.endsWith(".ttf") || f.endsWith(".otf"))
  if (!file) throw new Error(`No bundled font found in ${dir}`)
  const ext = file.endsWith(".otf") ? "otf" : "ttf"
  return { name: `project-font.${ext}`, bytes: readFileSync(join(dir, file)) }
}

base.describe("assets, fonts, packages and admin screen", () => {
  base.setTimeout(180_000)

  base("admin manages package cache and inspects fonts with zero axe violations", async ({ browser, contextOptions }) => {
    const registry = await startMockRegistry()
    const server = new Server(["--package-registry", registry.url])
    const contexts: BrowserContext[] = []
    try {
      await server.start()
      const world = new World(server, browser, contexts, contextOptions)
      const ada = await world.admin()
      const page = await ada.context.newPage()
      await page.goto(`${world.base}/admin`)

      await expect(page.getByRole("heading", { name: "Accounts", exact: true })).toBeVisible()
      await expect(page.getByRole("heading", { name: "Package cache", exact: true })).toBeVisible()
      await expect(page.getByRole("heading", { name: "Fonts", exact: true })).toBeVisible()
      await expect(page.getByText("No packages are cached on this server yet.")).toBeVisible()
      await expect(page.getByRole("list", { name: "Bundled fonts" })).toBeVisible()
      await checkAxe(page, "admin screen empty cache")

      await page.getByLabel("Package spec").fill("@preview/shells:0.1.0")
      await page.getByRole("button", { name: "Add package" }).click()
      await expect(page.getByText(/Cached @preview\/shells:0\.1\.0/)).toBeVisible()
      await expect(page.getByRole("list", { name: "Cached packages" }).locator(".row-title", { hasText: "@preview/shells:0.1.0" })).toBeVisible()
      await checkAxe(page, "admin screen with cached package")

      await page.getByRole("button", { name: "Delete @preview/shells:0.1.0" }).click()
      await page.getByRole("button", { name: "Delete package" }).click()
      await expect(page.getByText("No packages are cached on this server yet.")).toBeVisible()
    } finally {
      for (const context of contexts) await context.close().catch(() => {})
      await server.dispose()
      await registry.close()
    }
  })

  base("uploads image and font assets, previews a Typst package, and exports PDF", async ({ browser, contextOptions }) => {
    const registry = await startMockRegistry()
    const server = new Server(["--package-registry", registry.url])
    const contexts: BrowserContext[] = []
    try {
      await server.start()
      const world = new World(server, browser, contexts, contextOptions)
      const ada = await world.admin()

      // Pre-cache the package through the admin API.
      await world.api(ada, "POST", "/api/admin/packages", { spec: "@preview/shells:0.1.0" }, 201)

      const project = await world.project(ada, "Coastal notes", [
        {
          path: "main.typ",
          text: '#import "@preview/shells:0.1.0": whelk\n= Coastal notes\n#whelk\n#image("dot.png", width: 1cm)\n',
        },
      ])

      const page = await world.open(ada, project)
      await expect(saveState(page)).toHaveText("Saved")

      // Upload both an image and a project font file via the file tree's upload input.
      const font = sampleFontBytes()
      const fileInput = page.locator('input[type="file"]')
      await fileInput.setInputFiles([
        { name: "dot.png", mimeType: "image/png", buffer: PNG_1X1 },
        { name: font.name, mimeType: "font/ttf", buffer: font.bytes },
      ])

      // Wait for both uploaded assets to appear in the file tree.
      await expect(page.getByRole("treeitem", { name: "dot.png" })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByRole("treeitem", { name: font.name })).toBeVisible({ timeout: 15_000 })

      // Preview compiles cleanly with the cached package + uploaded image + uploaded font.
      await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })
      await expect(page.getByText("No problems")).toBeVisible({ timeout: 30_000 })

      // Clicking the image asset shows it; clicking the font asset shows the font note.
      await page.getByRole("treeitem", { name: "dot.png" }).click()
      await expect(page.locator(".asset img")).toBeVisible()
      await page.getByRole("treeitem", { name: font.name }).click()
      await expect(page.getByText(/is a font file/)).toBeVisible()

      // Server PDF export succeeds with the same cached package + uploaded image + font.
      const res = await ada.request.get(`${world.base}/api/projects/${project.id}/export.pdf`)
      expect(res.status()).toBe(200)
      const pdfBytes = await res.body()
      expect(pdfBytes.subarray(0, 4).toString("ascii")).toBe("%PDF")
    } finally {
      for (const context of contexts) await context.close().catch(() => {})
      await server.dispose()
      await registry.close()
    }
  })
})
