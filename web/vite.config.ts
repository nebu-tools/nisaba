import { readdirSync, statSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { brotliCompress, constants, gzip } from "node:zlib"
import type { Plugin } from "vite"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vitest/config"

const OUT = "dist-server"
const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

/**
 * Writes a .br and a .gz copy next to each large output file. The server sends the best one the browser accepts.
 * The compiler module takes minutes to compress at quality 11; NISABA_NO_COMPRESS=1 skips the copies for a quick
 * local build, and CI defaults to level 1 (set NISABA_RELEASE_COMPRESS=1 to force release compression levels).
 */
function precompress(): Plugin {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? walk(path) : [path]
    })
  return {
    name: "nisaba-precompress",
    apply: "build",
    async closeBundle() {
      if (process.env.NISABA_NO_COMPRESS) return
      const fast = Boolean(process.env.CI) && !process.env.NISABA_RELEASE_COMPRESS
      const brotliQuality = Number(process.env.NISABA_BROTLI_QUALITY ?? (fast ? 1 : 11))
      const gzipLevel = Number(process.env.NISABA_GZIP_LEVEL ?? (fast ? 1 : 9))
      const files = walk(OUT).filter((path) => !/\.(br|gz|png|webp|woff2)$/.test(path) && statSync(path).size >= 1024)
      await Promise.all(
        files.map(async (path) => {
          const data = await readFile(path)
          const [br, gz] = await Promise.all([
            brotliAsync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality } }),
            gzipAsync(data, { level: gzipLevel }),
          ])
          await Promise.all([writeFile(`${path}.br`, br), writeFile(`${path}.gz`, gz)])
        }),
      )
    },
  }
}

export default defineConfig({
  plugins: [tailwindcss(), precompress()],
  // Every "loro-crdt" import goes through src/loro.ts, which loads Loro's WASM first.
  resolve: { alias: [{ find: /^loro-crdt$/, replacement: new URL("./src/loro.ts", import.meta.url).pathname }] },
  worker: { format: "es" },
  build: { outDir: OUT, emptyOutDir: true, target: "es2022" },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8080",
      "/mcp": "http://127.0.0.1:8080",
      "/fonts": "http://127.0.0.1:8080",
      "/packages": "http://127.0.0.1:8080",
      "/sync": { target: "http://127.0.0.1:8080", ws: true },
    },
  },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
})
