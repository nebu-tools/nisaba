import { describe, expect, it } from "vitest"
import { CompletionContext } from "@codemirror/autocomplete"
import { EditorState } from "@codemirror/state"
import { makeCitationCompletion, type CitationOption } from "./citations"

const CITATIONS: CitationOption[] = [
  { key: "adeyemi2019moths", title: "Moths of the forest edge", authors: "Adeyemi, Ada", year: 2019, source: "library" },
  { key: "shore1960", title: "Intertidal zones", authors: "Shore, Robin", year: 1960, source: "extra.bib" },
]

function runAt(doc: string, pos = doc.length) {
  const state = EditorState.create({ doc })
  const ctx = new CompletionContext(state, pos, false)
  const source = makeCitationCompletion(() => CITATIONS)
  return source(ctx)
}

describe("@ citation completion", () => {
  it("completes after whitespace, start of line, and opening punctuation", () => {
    for (const sample of ["@a", "See @ad", "(@", "[@sh", "{@"]) {
      const result = runAt(sample)
      expect(result, sample).not.toBeNull()
      const labels = result!.options.map((o) => o.label)
      expect(labels).toEqual(["@adeyemi2019moths", "@shore1960"])
      expect(result!.options[0]!.detail).toContain("Adeyemi, Ada")
      expect(result!.options[0]!.detail).toContain("2019")
      expect(result!.options[0]!.detail).toContain("Moths of the forest edge")
    }
  })

  it("does not trigger inside email addresses or mid-word tokens", () => {
    expect(runAt("ada@")).toBeNull()
    expect(runAt("ada@example")).toBeNull()
    expect(runAt("foo_bar@baz")).toBeNull()
  })

  it("deduplicates keys preferring the library entry", () => {
    const state = EditorState.create({ doc: "See @" })
    const ctx = new CompletionContext(state, 5, false)
    const source = makeCitationCompletion(() => [
      { key: "dup2020", title: "From Library", authors: "A", year: 2020, source: "library" },
      { key: "dup2020", title: "From Bib", authors: "B", year: 2020, source: "extra.bib" },
    ])
    const result = source(ctx)
    expect(result?.options).toHaveLength(1)
    expect(result?.options[0]!.detail).toContain("From Library")
  })

  it("completes Unicode citation keys while still excluding email addresses", () => {
    const unicodeCitations: CitationOption[] = [
      { key: "müller2020", title: "Alpenflora", authors: "Müller, A.", year: 2020, source: "library" },
    ]
    const source = makeCitationCompletion(() => unicodeCitations)

    for (const sample of ["@m", "See @mü", "(@müller"]) {
      const state = EditorState.create({ doc: sample })
      const ctx = new CompletionContext(state, sample.length, false)
      const result = source(ctx)
      expect(result, sample).not.toBeNull()
      expect(result!.options.map((o) => o.label)).toEqual(["@müller2020"])
      expect(result!.validFor).toBeInstanceOf(RegExp)
      expect((result!.validFor as RegExp).test("@müller2020")).toBe(true)
    }

    const emailState = EditorState.create({ doc: "müller@example" })
    expect(source(new CompletionContext(emailState, emailState.doc.length, false))).toBeNull()
  })
})
