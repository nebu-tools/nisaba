import { LoroDoc } from "loro-crdt/nodejs"
import { describe, expect, it } from "vitest"
import {
  addReference,
  applyImportDecisions,
  applyReferenceEdit,
  defaultImportDecisions,
  deleteReference,
  extractBibEntriesFallback,
  listReferences,
  updateReference,
  type ImportPreview,
} from "./references"

describe("references Loro sync helper", () => {
  it("adds, lists, updates (preserving unknown CSL-JSON fields), and deletes entries", () => {
    const doc = new LoroDoc()
    const raw = JSON.stringify({
      id: "r1",
      type: "article-journal",
      "citation-key": "adeyemi2019moths",
      title: "Moths of the forest edge",
      author: [{ family: "Adeyemi", given: "Ada" }],
      issued: { "date-parts": [[2019, 5]] },
      "container-title": "Journal of Ecology",
      "x-custom-field": "must-survive",
      custom: { database: "PubMed" },
    })

    const id = addReference(doc, raw)
    const listed = listReferences(doc)
    expect(listed).toHaveLength(1)
    expect(listed[0]!.id).toBe(id)
    expect(listed[0]!.citationKey).toBe("adeyemi2019moths")
    expect(listed[0]!.authors).toBe("Adeyemi, Ada")
    expect(listed[0]!.year).toBe(2019)

    // Edit title, year, and DOI while preserving unknown CSL-JSON fields and month in date-parts.
    const edited = applyReferenceEdit(listed[0]!.item, {
      citationKey: "adeyemi2020moths",
      type: "article-journal",
      title: "Moths of the coastal forest",
      authors: "Adeyemi, Ada",
      year: "2020",
      containerTitle: "Journal of Ecology",
      volume: "43",
      issue: "2",
      page: "10-25",
      doi: "10.5555/moths.2020",
    })
    updateReference(doc, id, JSON.stringify(edited))

    const after = listReferences(doc)
    expect(after).toHaveLength(1)
    expect(after[0]!.citationKey).toBe("adeyemi2020moths")
    expect(after[0]!.title).toBe("Moths of the coastal forest")
    expect(after[0]!.year).toBe(2020)
    expect(after[0]!.volume).toBe("43")
    expect(after[0]!.doi).toBe("10.5555/moths.2020")
    expect(after[0]!.item["x-custom-field"]).toBe("must-survive")
    expect(after[0]!.item.custom).toEqual({ database: "PubMed" })
    expect(after[0]!.item.issued?.["date-parts"]).toEqual([[2020, 5]])

    deleteReference(doc, id)
    expect(listReferences(doc)).toHaveLength(0)
  })

  it("defaults duplicate matches to skip and applies add/replace/skip decisions", () => {
    const doc = new LoroDoc()
    const existingId = addReference(
      doc,
      JSON.stringify({
        id: "e1",
        type: "article-journal",
        "citation-key": "adeyemi2019moths",
        title: "Old title",
      }),
    )

    const preview: ImportPreview = {
      format: "ris",
      diagnostics: [],
      items: [
        {
          index: 0,
          citation_key: "adeyemi2019mothsa",
          csl_json: JSON.stringify({
            id: "adeyemi2019mothsa",
            type: "article-journal",
            "citation-key": "adeyemi2019mothsa",
            title: "Updated title",
          }),
          kind: "article-journal",
          title: "Updated title",
          authors: "Adeyemi, Ada",
          year: 2019,
        },
        {
          index: 1,
          citation_key: "lind2021tides",
          csl_json: JSON.stringify({
            id: "i1",
            type: "book",
            "citation-key": "lind2021tides",
            title: "Tide tables",
          }),
          kind: "book",
          title: "Tide tables",
          authors: "Lind, Bo",
          year: 2021,
        },
      ],
      matches: [
        {
          imported_index: 0,
          other_kind: "existing",
          existing_id: existingId,
          relation: "duplicate",
          score: 100,
          exact: true,
          reasons: ["Same DOI 10.5555/moths.2019"],
        },
      ],
    }

    const defaults = defaultImportDecisions(preview)
    expect(defaults).toEqual([{ action: "skip" }, { action: "add" }])

    // Choose to replace existing for item 0 and add item 1.
    const counts = applyImportDecisions(doc, preview.items, [
      { action: "replace", existingId },
      { action: "add" },
    ])
    expect(counts).toEqual({ added: 1, replaced: 1, skipped: 0 })

    const finalList = listReferences(doc)
    expect(finalList).toHaveLength(2)
    const replacedRec = finalList.find((r) => r.id === existingId)
    expect(replacedRec?.title).toBe("Updated title")
    // Replacing a duplicate retains the existing citation key so `@adeyemi2019moths` stays valid.
    expect(replacedRec?.citationKey).toBe("adeyemi2019moths")
    expect(replacedRec?.item["citation-key"]).toBe("adeyemi2019moths")
    expect(finalList.some((r) => r.citationKey === "lind2021tides")).toBe(true)
  })

  it("disambiguates concurrent duplicate citation keys deterministically like pinakes", () => {
    const doc = new LoroDoc()
    const map = doc.getMap("references")
    map.set(
      "id_a",
      JSON.stringify({ id: "dup2020", "citation-key": "dup2020", type: "article-journal", title: "First" }),
    )
    map.set(
      "id_b",
      JSON.stringify({ id: "dup2020", "citation-key": "dup2020", type: "article-journal", title: "Second" }),
    )
    doc.commit()

    const list = listReferences(doc)
    expect(list.map((r) => [r.id, r.citationKey])).toEqual([
      ["id_a", "dup2020"],
      ["id_b", "dup2020a"],
    ])
  })

  it("extracts keys and metadata from .bib text", () => {
    const bib = `
@preamble{"ignored"}
@article{shore1960,
  author = {Shore, Robin},
  title = {Intertidal {Z}ones},
  year = {1960},
}
@book{kelp2022,
  author = "Kelp, Sam",
  title = "Coastal Forests",
  year = 2022,
}
`
    const entries = extractBibEntriesFallback(bib)
    expect(entries).toEqual([
      { key: "shore1960", title: "Intertidal Zones", authors: "Shore, Robin", year: 1960 },
      { key: "kelp2022", title: "Coastal Forests", authors: "Kelp, Sam", year: 2022 },
    ])
  })
})
