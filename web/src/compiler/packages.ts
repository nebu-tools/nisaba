import { setLocalToday } from "./apply"
import type { Compiled } from "./protocol"

/** Maximum number of packages loaded during one compile (matches server). */
export const MAX_PACKAGES_PER_COMPILE = 64

const SPEC_RE = /^@([a-z0-9_][a-z0-9_-]{0,63})\/([a-z0-9_][a-z0-9_-]{0,63}):(\d{1,9}\.\d{1,9}\.\d{1,9})$/

/** Converts `@namespace/name:version` to the server's package endpoint path. */
export function packageUrl(spec: string): string | undefined {
  const m = SPEC_RE.exec(spec)
  if (!m) return undefined
  return `/packages/${m[1]}/${m[2]}/${m[3]}.tar.gz`
}

export interface PackageCache {
  get(spec: string): Promise<Uint8Array | undefined>
  put(spec: string, bytes: Uint8Array): Promise<void>
  delete(spec: string): Promise<void>
}

export function memoryPackageCache(): PackageCache {
  const store = new Map<string, Uint8Array>()
  return {
    get: async (spec) => store.get(spec),
    put: async (spec, bytes) => {
      store.set(spec, bytes.slice())
    },
    delete: async (spec) => {
      store.delete(spec)
    },
  }
}
export interface DepsCompiler {
  set_today(year: number, month: number, day: number): void
  compile(): string
  add_font(index: number, bytes: Uint8Array): void
  add_package_archive(spec: string, bytes: Uint8Array): void
}

export interface DepsLoader {
  catalogue: { file: string }[]
  fetchFont(file: string): Promise<Uint8Array>
  fetchPackage(url: string): Promise<Uint8Array | undefined>
  cache: PackageCache
  now?: () => Date
  maxPackages?: number
}

/**
 * Compiles until every requested catalogue font and available package is
 * loaded. Unavailable or invalid packages are skipped for this compile so
 * Typst's own diagnostic is surfaced without looping.
 */
export async function compileWithDeps(compiler: DepsCompiler, deps: DepsLoader): Promise<Compiled> {
  const maxPackages = deps.maxPackages ?? MAX_PACKAGES_PER_COMPILE
  const failedPackages = new Set<string>()
  const loadedInPass = new Set<string>()

  for (;;) {
    setLocalToday(compiler, deps.now ? deps.now() : new Date())
    const result = JSON.parse(compiler.compile()) as Compiled
    const missingFonts = result.missing_fonts ?? []
    const missingPackages = (result.missing_packages ?? []).filter((spec) => !failedPackages.has(spec))
    const activeCount = new Set([...(result.used_packages ?? []), ...loadedInPass]).size
    const remainingBudget = Math.max(0, maxPackages - activeCount)
    const packagesToLoad = missingPackages.slice(0, remainingBudget)

    if (missingFonts.length === 0 && packagesToLoad.length === 0) return result

    let progress = false

    if (missingFonts.length > 0) {
      const files = await Promise.all(missingFonts.map((i) => deps.fetchFont(deps.catalogue[i]!.file)))
      missingFonts.forEach((index, n) => {
        compiler.add_font(index, files[n]!)
        progress = true
      })
    }

    for (const spec of packagesToLoad) {
      let bytes = await deps.cache.get(spec).catch(() => undefined)
      const fromCache = bytes !== undefined
      if (!bytes) {
        const url = packageUrl(spec)
        if (!url) {
          failedPackages.add(spec)
          continue
        }
        try {
          bytes = await deps.fetchPackage(url)
        } catch {
          bytes = undefined
        }
        if (!bytes) {
          failedPackages.add(spec)
          continue
        }
        await deps.cache.put(spec, bytes).catch(() => {})
      }
      try {
        compiler.add_package_archive(spec, bytes)
        loadedInPass.add(spec)
        progress = true
      } catch {
        failedPackages.add(spec)
        if (fromCache) await deps.cache.delete(spec).catch(() => {})
      }
    }

    if (!progress) return result
  }
}
