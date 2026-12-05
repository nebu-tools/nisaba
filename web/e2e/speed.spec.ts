/**
 * The speed targets of DESIGN.md section 11 that belong to the web client.
 * Chromium only: the measures use its long-task entries and its process
 * memory.
 *
 * Each test prints what it measured and fails beyond the target. On a
 * machine that is busy with other work, set SPEED_SLACK to a factor above 1;
 * the targets are multiplied by it. The long-task limit is never relaxed
 * below one task.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Page } from "@playwright/test"
import { expect, saveState, test } from "./harness"

const SLACK = Number(process.env.SPEED_SLACK ?? 1)
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN
const p95 = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))] ?? NaN
const round = (x: number): number => Math.round(x * 10) / 10

function report(name: string, values: Record<string, unknown>): void {
  console.log(`SPEED ${name} ${JSON.stringify({ ...values, slack: SLACK, load: readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ") })}`)
}

/** The 28-page sample document of the benchmark: ten chapters, figures, 60 references. */
function sample(): { name: string; files: { path: string; text?: string; base64?: string }[] } {
  const out = join(tmpdir(), `nisaba-fixture-${process.pid}.json`)
  execFileSync("node", [join(import.meta.dirname, "../bench/fixture.mjs"), out])
  return JSON.parse(readFileSync(out, "utf8"))
}

/** A project with 1 MiB of text in 16 chapter files. */
function oneMebibyte(): { path: string; text: string }[] {
  const words = "tide pool water rock shelter algae light temperature salinity oxygen wave exposure grazing predation settlement larva shell".split(" ")
  let seed = 11
  const next = (): number => (seed = (seed * 1103515245 + 12345) % 2 ** 31)
  const files: { path: string; text: string }[] = []
  let main = "= One mebibyte\n\n"
  for (let c = 0; c < 16; c++) {
    let text = `== Chapter ${c + 1}\n\n`
    while (text.length < 65536) {
      const n = 40 + (next() % 40)
      text += `${Array.from({ length: n }, () => words[next() % words.length]).join(" ")}.\n\n`
    }
    const path = `chapters/c${String(c + 1).padStart(2, "0")}.typ`
    files.push({ path, text })
    main += `#include "${path}"\n`
  }
  files.push({ path: "main.typ", text: main })
  return files
}

/** Records every long task (50 ms or more of the main thread) from now on. */
async function watchLongTasks(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __long: number[] }
    w.__long = []
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__long.push(entry.duration)
    }).observe({ type: "longtask", buffered: false })
  })
}
const longTasks = (page: Page): Promise<number[]> => page.evaluate(() => (window as unknown as { __long: number[] }).__long)

/**
 * Types `text` one key at a time and measures, for each key, the time from
 * the key press to the end of the frame that shows the character.
 */
async function typeMeasured(page: Page, text: string, gapMs: number): Promise<number[]> {
  await page.evaluate(() => {
    const w = window as unknown as { __keys: number[]; __down: number }
    w.__keys = []
    w.__down = 0
    window.addEventListener("keydown", () => (w.__down = performance.now()), true)
    new MutationObserver(() => {
      const down = w.__down
      if (!down) return
      w.__down = 0
      // The frame after the change, and one task later: the character is on screen.
      requestAnimationFrame(() => setTimeout(() => w.__keys.push(performance.now() - down)))
    }).observe(document.querySelector(".cm-content")!, { childList: true, subtree: true, characterData: true })
  })
  for (const ch of text) {
    await page.keyboard.type(ch)
    await page.waitForTimeout(gapMs)
  }
  await page.waitForTimeout(300)
  return page.evaluate(() => (window as unknown as { __keys: number[] }).__keys)
}

test.describe("speed", () => {
  test.describe.configure({ mode: "serial" })

  test("a key press shows its character within a frame or two, the preview follows, and no task blocks the main thread", async ({ world }) => {
    test.setTimeout(240_000)
    const ada = await world.admin()
    const fixture = sample()
    const project = await world.project(ada, fixture.name, fixture.files)
    const page = await world.open(ada, project, "chapters/ch01.typ")
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 120_000 })
    await expect(saveState(page)).toHaveText("Saved")
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+Home")
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowDown")
    // Warm up: the first compiles load fonts.
    await page.keyboard.type("Warm. ")
    await page.waitForTimeout(2_000)
    await page.evaluate(() => void ((window as unknown as { __nisaba: { cycles: unknown[] } }).__nisaba.cycles.length = 0))
    await watchLongTasks(page)

    const keys = await typeMeasured(page, "Periwinkles graze at night when the pool is calm and the gulls are gone. ", 110)
    await page.waitForTimeout(1_500)
    const cycles = await page.evaluate(() => (window as unknown as { __nisaba: { cycles: { keystrokeToPaint: number; compileMs: number }[] } }).__nisaba.cycles)
    const long = await longTasks(page)
    const preview = cycles.map((c) => c.keystrokeToPaint)
    report("typing in the 28-page sample", {
      keys: keys.length,
      keyToCharacterMedianMs: round(median(keys)),
      keyToCharacterP95Ms: round(p95(keys)),
      previewCycles: cycles.length,
      editToPreviewMedianMs: round(median(preview)),
      editToPreviewP95Ms: round(p95(preview)),
      compileMedianMs: round(median(cycles.map((c) => c.compileMs))),
      longTasks: long.map(round),
    })
    expect(keys.length).toBeGreaterThan(60)
    expect(median(keys)).toBeLessThan(33 * SLACK)
    expect(p95(keys)).toBeLessThan(50 * SLACK)
    expect(median(preview)).toBeLessThan(100 * SLACK)
    expect(p95(preview)).toBeLessThan(200 * SLACK)
    // Typing never holds the main thread for 50 ms.
    expect(long.length).toBeLessThanOrEqual(SLACK > 1 ? Math.ceil(SLACK) : 0)
  })

  test("a project with 1 MiB of text opens in about a second, and typing in it stays free of long tasks", async ({ world }) => {
    test.setTimeout(300_000)
    const ada = await world.admin()
    const project = await world.project(ada, "One mebibyte", oneMebibyte())
    const page = await ada.context.newPage()
    await page.addInitScript(() => {
      const w = window as unknown as { __long: number[] }
      w.__long = []
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) w.__long.push(entry.duration)
      }).observe({ type: "longtask", buffered: true })
    })
    const open = async (): Promise<{ ms: number; long: number[] }> => {
      const t0 = Date.now()
      await page.goto(`${world.base}/p/${project.id}?file=${encodeURIComponent("chapters/c08.typ")}`)
      await page.locator(".cm-content").filter({ hasText: "Chapter 8" }).waitFor()
      const ms = Date.now() - t0
      await page.waitForTimeout(500)
      return { ms, long: await longTasks(page) }
    }
    // First: nothing on this device, the text comes from the server. Second: from the device log.
    const cold = await open()
    await expect(saveState(page)).toHaveText("Saved", { timeout: 60_000 })
    await page.waitForTimeout(500)
    const warm = await open()
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 240_000 })
    const previewMs = await page.evaluate(() => (window as unknown as { __nisaba: { firstPreviewMs: number } }).__nisaba.firstPreviewMs)
    const pages = await page.locator(".statusbar").innerText()

    await page.locator(".cm-content").click()
    await page.evaluate(() => void ((window as unknown as { __long: number[] }).__long.length = 0))
    const keys = await typeMeasured(page, "Limpets return to their scars at dusk. ", 110)
    const typingLong = await longTasks(page)
    report("a project with 1 MiB of text", {
      openFromServerMs: cold.ms,
      openFromDeviceMs: warm.ms,
      longTasksWhileOpening: { fromServer: cold.long.map(round), fromDevice: warm.long.map(round) },
      firstPreviewMs: round(previewMs),
      statusBar: pages.replace(/\s+/g, " "),
      keyToCharacterMedianMs: round(median(keys)),
      keyToCharacterP95Ms: round(p95(keys)),
      longTasksWhileTyping: typingLong.map(round),
    })
    expect(cold.ms).toBeLessThan(1500 * SLACK)
    expect(warm.ms).toBeLessThan(1000 * SLACK)
    expect(median(keys)).toBeLessThan(33 * SLACK)
    expect(typingLong.length).toBeLessThanOrEqual(SLACK > 1 ? Math.ceil(SLACK) : 0)
    // Opening may not hold the main thread for long either.
    expect(Math.max(0, ...warm.long)).toBeLessThan(100 * SLACK)
  })

  test("memory after an hour of typing stays within bounds", async ({ world, browser }) => {
    test.setTimeout(900_000)
    const ada = await world.admin()
    const fixture = sample()
    const project = await world.project(ada, fixture.name, fixture.files)
    const page = await world.open(ada, project, "chapters/ch02.typ")
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 120_000 })
    await expect(saveState(page)).toHaveText("Saved")
    const cdp = await page.context().newCDPSession(page)
    const system = await browser.newBrowserCDPSession()
    /** The JS heap of the page after a collection, and the resident memory of its process, which holds the compiler too. */
    const memory = async (): Promise<{ heapMb: number; processMb: number }> => {
      await cdp.send("HeapProfiler.collectGarbage")
      const { metrics } = await cdp.send("Performance.getMetrics")
      const heap = metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0
      const { processInfo } = await system.send("SystemInfo.getProcessInfo")
      // One page is open, so the largest renderer is this page with its preview worker.
      const rss = processInfo
        .filter((p) => p.type === "renderer")
        .map((p) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p.id}/status`, "utf8"))?.[1] ?? 0))
      return { heapMb: round(heap / 2 ** 20), processMb: round(Math.max(0, ...rss) / 1024) }
    }
    await cdp.send("Performance.enable")
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+Home")
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown")
    await page.keyboard.type("Start. ")
    await page.waitForTimeout(3_000)
    const before = await memory()

    // An hour at 200 characters a minute is 12,000 key presses: sentences, new paragraphs, and now and then a
    // word taken back. They come 5 ms apart, about forty times as fast as a person types. Without any gap the
    // browser handles nothing but input, and the page's storage callbacks wait until the typing ends.
    const sentence = "The tide falls and the pool is left to the crabs and the limpets. "
    const KEYS = Number(process.env.SPEED_KEYS ?? 12_000)
    page.on("console", (message) => message.type() === "warning" && console.log(`PAGE ${message.text()}`))
    let typed = 0
    const started = Date.now()
    let midway: { heapMb: number; processMb: number } | undefined
    while (typed < KEYS) {
      if (!midway && typed >= KEYS / 2) midway = await memory()
      await page.keyboard.type(sentence, { delay: 5 })
      typed += sentence.length
      if (typed % (sentence.length * 5) === 0) {
        await page.keyboard.press("Enter")
        await page.keyboard.press("Enter")
        typed += 2
      }
      if (typed % (sentence.length * 7) === 0) {
        for (let i = 0; i < 8; i++) await page.keyboard.press("Backspace")
        typed += 8
      }
    }
    const typingSeconds = (Date.now() - started) / 1000
    await expect(saveState(page)).toHaveText("Saved", { timeout: 120_000 })
    await page.waitForTimeout(3_000)
    const after = await memory()
    const countRows = (): Promise<number> => page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const open = indexedDB.open("nisaba")
          open.onsuccess = () => {
            const count = open.result.transaction("log").objectStore("log").count()
            count.onsuccess = () => resolve(count.result)
          }
        }),
    )
    const rows = await countRows()
    report("an hour of typing (12,000 keys) in the 28-page sample", {
      keys: typed,
      typingSeconds: round(typingSeconds),
      before,
      midway,
      after,
      heapGrowthMb: round(after.heapMb - before.heapMb),
      processGrowthMb: round(after.processMb - before.processMb),
      deviceLogRows: rows,
    })
    // The device log is compacted, so it does not grow with the typing.
    expect(rows).toBeLessThanOrEqual(110)
    expect(after.heapMb - before.heapMb).toBeLessThan(60 * SLACK)
    expect(after.processMb - before.processMb).toBeLessThan(500 * SLACK)
    expect(after.processMb).toBeLessThan(1500)
  })
})
