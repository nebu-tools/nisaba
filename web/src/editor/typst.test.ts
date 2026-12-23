import { ensureSyntaxTree, highlightingFor } from "@codemirror/language"
import { EditorState } from "@codemirror/state"
import { highlightTree } from "@lezer/highlight"
import { describe, expect, it } from "vitest"
import { isTypst, typst } from "./typst"

/** The source cut into the pieces that got a style, each with whether it is styled. */
function styled(source: string): string[] {
  const state = EditorState.create({ doc: source, extensions: typst })
  const tree = ensureSyntaxTree(state, source.length, 5_000)!
  const out: string[] = []
  highlightTree(tree, { style: (tags) => highlightingFor(state, tags) ?? null }, (from, to) => out.push(source.slice(from, to)))
  return out
}

describe("Typst colours", () => {
  it("marks comments, headings, functions, strings and math", () => {
    const pieces = styled('= Tides // note\n#set text(size: 11pt, font: "Libertinus Serif")\nAn $x^2$ and *strong* text.\n')
    expect(pieces).toContain("= Tides // note")
    expect(pieces).toContain("#set")
    expect(pieces).toContain("11pt")
    expect(pieces).toContain('"Libertinus Serif"')
    expect(pieces.join("")).toContain("x^2")
    expect(pieces).not.toContain(" text.")
  })

  it("leaves code when its brackets close, also across lines", () => {
    const pieces = styled("#figure(\n  image(\"a.png\"),\n  caption: [The *shore*],\n)\nplain words\n/* a\n block */ after\n")
    expect(pieces).toContain("#figure(")
    expect(pieces).toContain("image")
    expect(pieces).toContain('"a.png"')
    expect(pieces).toContain("/* a")
    expect(pieces).toContain(" block */")
    expect(pieces.some((p) => p.includes("plain words") || p.includes("after"))).toBe(false)
  })

  it("marks labels, references and raw text", () => {
    const pieces = styled("See @shore1960 and <sec:tides>. Raw `x = 1` here.\n```typ\n#let a = 1\n```\n")
    expect(pieces).toContain("@shore1960")
    expect(pieces).toContain("<sec:tides>")
    expect(pieces.join("|")).toContain("x = 1")
    // Inside a raw block nothing is code.
    expect(pieces).not.toContain("let")
  })

  it("never stops on odd input", () => {
    for (const odd of ["#", "$", "*", "#(", "#let", "```", "/*", "@", "<", "]", "#f(]", "\\", "= ", "#[", "a]b"]) {
      expect(() => styled(`${odd}\n${odd}`)).not.toThrow()
    }
  })

  it("matches http/https URLs before // comments", () => {
    const pieces = styled("Visit https://example.com/a/b and (http://foo.org/x) // real comment\n")
    expect(pieces).toContain("https://example.com/a/b")
    expect(pieces).toContain("http://foo.org/x")
    expect(pieces).toContain("// real comment")
    expect(pieces.some((p) => p.startsWith("//example.com"))).toBe(false)
    expect(pieces.some((p) => p.includes("and (http"))).toBe(false)
  })

  it("requires word boundaries around _ emphasis so snake_case does not italicize", () => {
    const snake = styled("Use snake_case and foo_bar_baz here.\n")
    expect(snake).toEqual([])
    const emph = styled("This is _emphasized_ and (_snake_case_).\n")
    expect(emph.join("")).toBe("_emphasized__snake_case_")
  })

  it("applies to .typ files only", () => {
    expect(isTypst("chapters/Tides.TYP")).toBe(true)
    expect(isTypst("refs.bib")).toBe(false)
  })
})
