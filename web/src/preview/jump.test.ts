import { describe, expect, it } from "vitest"
import { clientToPagePoints, isFreshCompile, pageScalePxPerPt, spanTransform, textRunLayout } from "./jump"

describe("preview jump helpers", () => {
  it("converts client coordinates to Typst page points and clamps within page bounds", () => {
    const rect = { left: 100, top: 200, width: 595, height: 842 }
    const size: [number, number] = [595, 842]

    expect(clientToPagePoints(100, 200, rect, size)).toEqual({ x: 0, y: 0 })
    expect(clientToPagePoints(397.5, 621, rect, size)).toEqual({ x: 297.5, y: 421 })
    expect(clientToPagePoints(695, 1042, rect, size)).toEqual({ x: 595, y: 842 })

    // Scaled down by 2x
    const halfRect = { left: 50, top: 40, width: 297.5, height: 421 }
    expect(clientToPagePoints(198.75, 250.5, halfRect, size)).toEqual({ x: 297.5, y: 421 })

    // Invalid inputs return undefined
    expect(clientToPagePoints(100, 200, { left: 0, top: 0, width: 0, height: 100 }, size)).toBeUndefined()
    expect(clientToPagePoints(100, 200, rect, undefined)).toBeUndefined()
    expect(clientToPagePoints(100, 200, rect, [0, 842])).toBeUndefined()
  })

  it("computes page scale, text run percentages, and transforms", () => {
    expect(pageScalePxPerPt(595, 595)).toBe(1)
    expect(pageScalePxPerPt(297.5, 595)).toBe(0.5)
    expect(pageScalePxPerPt(0, 595)).toBe(1)

    const layout = textRunLayout(
      { text: "Hello", x: 59.5, y: 84.2, width: 40, height: 14, size: 11, transform: [1, 0, 0, 1] },
      [595, 842],
    )
    expect(layout.leftPct).toBeCloseTo(10, 5)
    expect(layout.topPct).toBeCloseTo(10, 5)
    expect(layout.lineHeight).toBeCloseTo(14 / 11, 5)
    expect(layout.transform).toEqual([1, 0, 0, 1])

    expect(spanTransform([1, 0, 0, 1], 1)).toBe("")
    expect(spanTransform([1, 0, 0, 1], 1.15)).toBe("scaleX(1.15)")
    expect(spanTransform([0, 1, -1, 0], 0.9)).toBe("matrix(0, 0.9, -1, 0, 0, 0)")
    expect(spanTransform([-1, 0, 0, 1], 1.1)).toBe("matrix(-1.1, 0, 0, 1, 0, 0)")
    expect(spanTransform([1.2, 0.4, -0.3, 0.8], 0.5)).toBe("matrix(0.6, 0.2, -0.3, 0.8, 0, 0)")
  })

  it("rejects stale compileIds", () => {
    expect(isFreshCompile(0, 0)).toBe(false)
    expect(isFreshCompile(2, 3)).toBe(false)
    expect(isFreshCompile(3, 2)).toBe(false)
    expect(isFreshCompile(3, 3)).toBe(true)
  })
})
