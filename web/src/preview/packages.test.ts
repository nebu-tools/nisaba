import { describe, expect, it, vi } from "vitest"
import { applyFile, isFontPath, type FileCompiler } from "./apply"
import type { Compiled } from "./messages"
import { compileWithDeps, memoryPackageCache, packageUrl, type DepsCompiler } from "./packages"

function emptyCompiled(overrides: Partial<Compiled> = {}): Compiled {
  return {
    pages: [],
    sizes: [],
    problems: [],
    ok: true,
    missing_fonts: [],
    missing_packages: [],
    ...overrides,
  }
}

describe("packageUrl", () => {
  it("formats valid package specs into server archive URLs", () => {
    expect(packageUrl("@preview/cetz:0.3.4")).toBe("/packages/preview/cetz/0.3.4.tar.gz")
    expect(packageUrl("@local/my_pkg-2:10.20.30")).toBe("/packages/local/my_pkg-2/10.20.30.tar.gz")
  })

  it("rejects malformed or unsafe specs", () => {
    for (const bad of [
      "preview/cetz:0.3.4",
      "@Preview/cetz:0.3.4",
      "@preview/../x:1.0.0",
      "@preview/cetz:0.3",
      "@preview/-x:1.0.0",
      "",
    ]) {
      expect(packageUrl(bad), bad).toBeUndefined()
    }
  })
})

describe("applyFile routing and font paths", () => {
  function makeCompiler(): FileCompiler {
    return {
      write_text: vi.fn(),
      write_bytes: vi.fn(),
      remove: vi.fn(),
    }
  }

  it("recognises font extensions case-insensitively and forwards bytes/text/remove to the compiler", () => {
    expect(isFontPath("fonts/Custom.TTF")).toBe(true)
    expect(isFontPath("a.otf")).toBe(true)
    expect(isFontPath("b.ttc")).toBe(true)
    expect(isFontPath("c.OTC")).toBe(true)
    expect(isFontPath("fig.png")).toBe(false)
    expect(isFontPath("web.woff2")).toBe(false)

    const compiler = makeCompiler()
    const bytes = new Uint8Array([4, 5, 6])
    applyFile(compiler, { type: "text", path: "main.typ", text: "hi" })
    applyFile(compiler, { type: "bytes", path: "fonts/Body.TTF", bytes })
    applyFile(compiler, { type: "remove", path: "fonts/Body.TTF" })
    expect(compiler.write_text).toHaveBeenCalledWith("main.typ", "hi")
    expect(compiler.write_bytes).toHaveBeenCalledWith("fonts/Body.TTF", bytes)
    expect(compiler.remove).toHaveBeenCalledWith("fonts/Body.TTF")
  })
})

describe("compileWithDeps", () => {
  it("loads missing fonts and transitive packages, caching archives for offline use", async () => {
    const loadedFonts = new Set<number>()
    const loadedPackages = new Set<string>()
    const compiler: DepsCompiler = {
      set_today: vi.fn(),
      add_font(index) {
        loadedFonts.add(index)
      },
      add_package_archive(spec) {
        loadedPackages.add(spec)
      },
      compile() {
        if (!loadedFonts.has(0)) return JSON.stringify(emptyCompiled({ ok: false, missing_fonts: [0] }))
        if (!loadedPackages.has("@preview/outer:0.1.0")) {
          return JSON.stringify(emptyCompiled({ ok: false, missing_packages: ["@preview/outer:0.1.0"] }))
        }
        if (!loadedPackages.has("@preview/inner:0.2.0")) {
          return JSON.stringify(emptyCompiled({ ok: false, missing_packages: ["@preview/inner:0.2.0"] }))
        }
        return JSON.stringify(emptyCompiled({ ok: true, pages: ["p1"], sizes: [[595, 842]] }))
      },
    }

    const cache = memoryPackageCache()
    const fetchPackage = vi.fn(async (url: string) => new TextEncoder().encode(`archive:${url}`))
    const fetchFont = vi.fn(async () => new Uint8Array([1, 2, 3]))

    const result = await compileWithDeps(compiler, {
      catalogue: [{ file: "font0.ttf" }],
      cache,
      fetchFont,
      fetchPackage,
    })

    expect(result.ok).toBe(true)
    expect(fetchFont).toHaveBeenCalledTimes(1)
    expect(fetchPackage).toHaveBeenCalledTimes(2)
    expect(fetchPackage).toHaveBeenCalledWith("/packages/preview/outer/0.1.0.tar.gz")
    expect(fetchPackage).toHaveBeenCalledWith("/packages/preview/inner/0.2.0.tar.gz")

    // Second compile with a fresh compiler and offline network uses cached packages.
    loadedPackages.clear()
    const offlineFetch = vi.fn(async () => {
      throw new Error("offline")
    })
    const offlineResult = await compileWithDeps(compiler, {
      catalogue: [{ file: "font0.ttf" }],
      cache,
      fetchFont,
      fetchPackage: offlineFetch,
    })
    expect(offlineResult.ok).toBe(true)
    expect(offlineFetch).not.toHaveBeenCalled()
  })

  it("does not loop when a package is unavailable or fails to unpack", async () => {
    let compiles = 0
    const compiler: DepsCompiler = {
      set_today: vi.fn(),
      add_font: vi.fn(),
      add_package_archive() {
        throw new Error("corrupt archive")
      },
      compile() {
        compiles++
        return JSON.stringify(
          emptyCompiled({
            ok: false,
            missing_packages: ["@preview/missing:0.1.0", "@preview/corrupt:0.1.0"],
            problems: [{ severity: "error", message: "package not available" }],
          }),
        )
      },
    }

    const cache = memoryPackageCache()
    await cache.put("@preview/corrupt:0.1.0", new Uint8Array([9, 9, 9]))

    const result = await compileWithDeps(compiler, {
      catalogue: [],
      cache,
      fetchFont: vi.fn(),
      fetchPackage: vi.fn(async () => undefined),
    })

    expect(result.ok).toBe(false)
    expect(result.problems[0]?.message).toBe("package not available")
    expect(compiles).toBe(1)
    // Corrupt cached entry was evicted.
    expect(await cache.get("@preview/corrupt:0.1.0")).toBeUndefined()
  })

  it("enforces the per-compile package cap", async () => {
    const loaded = new Set<string>()
    let next = 0
    const compiler: DepsCompiler = {
      set_today: vi.fn(),
      add_font: vi.fn(),
      add_package_archive(spec) {
        loaded.add(spec)
      },
      compile() {
        const spec = `@preview/pkg${next++}:0.1.0`
        return JSON.stringify(emptyCompiled({ ok: false, missing_packages: [spec] }))
      },
    }

    const result = await compileWithDeps(compiler, {
      catalogue: [],
      cache: memoryPackageCache(),
      fetchFont: vi.fn(),
      fetchPackage: vi.fn(async () => new Uint8Array([1])),
      maxPackages: 3,
    })

    expect(result.ok).toBe(false)
    expect(loaded.size).toBe(3)
  })

  it("counts packages already used in the compile against the cap", async () => {
    const loaded = new Set<string>()
    const compiler: DepsCompiler = {
      set_today: vi.fn(),
      add_font: vi.fn(),
      add_package_archive(spec) {
        loaded.add(spec)
      },
      compile() {
        return JSON.stringify(
          emptyCompiled({
            ok: false,
            used_packages: ["@preview/a:0.1.0", "@preview/b:0.1.0", "@preview/c:0.1.0"],
            missing_packages: ["@preview/d:0.1.0"],
          }),
        )
      },
    }

    const fetchPackage = vi.fn(async () => new Uint8Array([1]))
    const result = await compileWithDeps(compiler, {
      catalogue: [],
      cache: memoryPackageCache(),
      fetchFont: vi.fn(),
      fetchPackage,
      maxPackages: 3,
    })

    expect(result.ok).toBe(false)
    expect(loaded.size).toBe(0)
    expect(fetchPackage).not.toHaveBeenCalled()
  })
})
