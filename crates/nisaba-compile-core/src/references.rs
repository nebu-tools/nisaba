//! Reference parsing, Hayagriva generation, key assignment, and duplicate
//! detection backed by [`pinakes`].
//!
//! Both the browser preview worker (`nisaba-compile-wasm`) and server-side PDF
//! export (`nisaba-server`) call into this module so `references.yml` is built
//! identically everywhere.

use pinakes::{Format, Reference};
use serde::{Deserialize, Serialize};

/// The virtual bibliography file exposed to Typst from the project's
/// `references` Loro map.
pub const REFERENCES_YML: &str = "references.yml";

/// A single diagnostic produced while reading an import.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportDiagnostic {
    pub severity: String,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
}

/// One parsed reference ready to be added to the project's `references` map.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportedItem {
    /// 0-based index in `ImportPreview::items`.
    pub index: usize,
    /// Assigned citation key (unique against existing entries and this batch).
    pub citation_key: String,
    /// Full CSL-JSON object string (preserving unknown/custom fields).
    pub csl_json: String,
    pub kind: String,
    pub title: String,
    pub authors: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doi: Option<String>,
}

/// A potential duplicate or related publication found by `pinakes::find_duplicates`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DuplicateMatch {
    /// 0-based index in `ImportPreview::items`.
    pub imported_index: usize,
    /// `"existing"` when matched against the project library, or `"imported"`
    /// when matched against another item in the same import batch.
    pub other_kind: String,
    /// Existing Loro map entry id (when `other_kind == "existing"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_id: Option<String>,
    /// 0-based index in `ImportPreview::items` (when `other_kind == "imported"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub other_imported_index: Option<usize>,
    /// Relation name from pinakes (`"duplicate"`, `"version"`, `"notice"`, `"comment"`, `"part"`, `"translation"`).
    pub relation: String,
    /// 100 for an exact identifier match, otherwise title similarity 0..=100.
    pub score: f64,
    pub exact: bool,
    pub reasons: Vec<String>,
}

/// Preview of an import before anything is written to the Loro document.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ImportPreview {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    pub diagnostics: Vec<ImportDiagnostic>,
    pub items: Vec<ImportedItem>,
    pub matches: Vec<DuplicateMatch>,
}

/// Lightweight summary of a BibTeX/BibLaTeX entry for `@` citation completion.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BibEntry {
    pub key: String,
    pub title: String,
    pub authors: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
}

/// Parses a single CSL-JSON item string (either a JSON object `{...}` or a
/// 1-element array `[{...}]`) into a [`Reference`].
#[must_use]
pub fn parse_csl_item(json: &str) -> Option<Reference> {
    let trimmed = json.trim();
    if trimmed.is_empty() {
        return None;
    }
    let array_text = if trimmed.starts_with('[') {
        trimmed.to_owned()
    } else {
        format!("[{trimmed}]")
    };
    let lib = pinakes::read_str(&array_text, Some(Format::CslJson));
    lib.references.into_iter().next()
}

/// Serializes one [`Reference`] as a single CSL-JSON object string, preserving
/// unknown/extra fields and `custom` metadata.
pub fn to_csl_item_json(reference: &Reference) -> Result<String, String> {
    let written = pinakes::write(std::slice::from_ref(reference), Format::CslJson)
        .map_err(|e| e.to_string())?;
    let mut parsed: serde_json::Value =
        serde_json::from_str(&written.text).map_err(|e| e.to_string())?;
    let Some(item) = parsed.as_array_mut().and_then(|arr| {
        if arr.is_empty() {
            None
        } else {
            Some(arr.remove(0))
        }
    }) else {
        return Err("pinakes produced an empty CSL-JSON array".into());
    };
    serde_json::to_string(&item).map_err(|e| e.to_string())
}

/// Formats authors as a concise display string (`"Adeyemi, A.; Lind, B."`).
#[must_use]
pub fn format_authors(reference: &Reference) -> String {
    let names = if reference.author.is_empty() {
        &reference.editor
    } else {
        &reference.author
    };
    names
        .iter()
        .map(pinakes::Name::inverted)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("; ")
}

/// Generates Hayagriva YAML (`references.yml`) from `(map_id, csl_json)` pairs
/// in deterministic key order.
///
/// Returns an empty string when there are no valid references.
#[must_use]
pub fn hayagriva_from_csl<'a>(items: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut parsed: Vec<(String, Reference)> = items
        .into_iter()
        .filter_map(|(id, json)| Some((id.to_owned(), parse_csl_item(json)?)))
        .collect();
    if parsed.is_empty() {
        return String::new();
    }
    // Sort deterministically by (citation_key / own key, id) so output is stable
    // across peers and independent of map iteration order.
    parsed.sort_by(|(id_a, a), (id_b, b)| {
        let key_a = a
            .citation_key
            .as_deref()
            .filter(|k| !k.trim().is_empty())
            .unwrap_or(a.id.as_str());
        let key_b = b
            .citation_key
            .as_deref()
            .filter(|k| !k.trim().is_empty())
            .unwrap_or(b.id.as_str());
        key_a.cmp(key_b).then_with(|| id_a.cmp(id_b))
    });
    let mut refs: Vec<Reference> = parsed.into_iter().map(|(_, r)| r).collect();
    pinakes::assign_keys(&mut refs, false);
    match pinakes::write(&refs, Format::Hayagriva) {
        Ok(written) => written.text,
        Err(_) => String::new(),
    }
}

/// Parses imported reference bytes (RIS, BibTeX, BibLaTeX, CSL-JSON, MEDLINE,
/// `PubMed` XML, Web of Science, CSV/TSV), assigns non-colliding citation keys
/// against `existing` library entries, and runs duplicate detection.
pub fn import_references(
    bytes: &[u8],
    format: Option<&str>,
    existing: &[(String, String)],
) -> Result<ImportPreview, String> {
    let parsed_format = match format.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => Some(name.parse::<Format>().map_err(|e| e.to_string())?),
        None => None,
    };

    let lib = pinakes::read(bytes, parsed_format);
    let diagnostics: Vec<ImportDiagnostic> = lib
        .diagnostics
        .into_iter()
        .map(|d| ImportDiagnostic {
            severity: d.severity.as_str().to_owned(),
            code: d.code.to_owned(),
            message: d.message,
            line: d.line,
            record: d.record,
            field: d.field,
        })
        .collect();

    // Parse existing library items in deterministic order.
    let mut existing_pairs: Vec<(String, Reference)> = existing
        .iter()
        .filter_map(|(id, json)| Some((id.clone(), parse_csl_item(json)?)))
        .collect();
    existing_pairs.sort_by(|a, b| a.0.cmp(&b.0));

    let existing_count = existing_pairs.len();
    let existing_ids: Vec<String> = existing_pairs.iter().map(|(id, _)| id.clone()).collect();

    let mut combined: Vec<Reference> = existing_pairs.into_iter().map(|(_, r)| r).collect();
    combined.extend(lib.references);

    // Assign keys across [existing..., imported...] so existing keys stay fixed
    // and newly imported items get unique keys that never collide.
    pinakes::assign_keys(&mut combined, false);

    // Run duplicate detection across [existing..., imported...].
    let dupes = pinakes::find_duplicates(&combined);
    let mut matches = Vec::new();
    for cand in dupes.pairs {
        let a_is_imported = cand.a >= existing_count;
        let b_is_imported = cand.b >= existing_count;
        if !a_is_imported && !b_is_imported {
            continue;
        }
        let reasons: Vec<String> = cand.reasons.iter().map(pinakes::Reason::describe).collect();
        let exact = cand.exact();
        let relation = cand.relation.name().to_owned();
        if !a_is_imported && b_is_imported {
            // Match between an existing entry (a) and an imported item (b).
            matches.push(DuplicateMatch {
                imported_index: cand.b - existing_count,
                other_kind: "existing".to_owned(),
                existing_id: existing_ids.get(cand.a).cloned(),
                other_imported_index: None,
                relation,
                score: cand.score,
                exact,
                reasons,
            });
        } else if a_is_imported && b_is_imported {
            // Match between two items in the same import batch.
            matches.push(DuplicateMatch {
                imported_index: cand.b - existing_count,
                other_kind: "imported".to_owned(),
                existing_id: None,
                other_imported_index: Some(cand.a - existing_count),
                relation,
                score: cand.score,
                exact,
                reasons,
            });
        }
    }

    let mut items = Vec::with_capacity(combined.len().saturating_sub(existing_count));
    for (idx, r) in combined.into_iter().skip(existing_count).enumerate() {
        let citation_key = r
            .citation_key
            .clone()
            .filter(|k| !k.trim().is_empty())
            .unwrap_or_else(|| pinakes::key_for(&r));
        let csl_json = to_csl_item_json(&r)?;
        items.push(ImportedItem {
            index: idx,
            citation_key,
            csl_json,
            kind: if r.kind.is_empty() {
                "document".into()
            } else {
                r.kind.clone()
            },
            title: r.title.clone().unwrap_or_default(),
            authors: format_authors(&r),
            year: r.year(),
            container_title: r.container_title.clone(),
            doi: r.doi.clone(),
        });
    }

    Ok(ImportPreview {
        format: lib.format.map(|f| f.name().to_owned()),
        diagnostics,
        items,
        matches,
    })
}

/// Extracts citation keys and metadata from a `.bib` file using `pinakes`.
#[must_use]
pub fn extract_bib_entries(text: &str) -> Vec<BibEntry> {
    let lib = pinakes::read_str(text, Some(Format::Bibtex));
    lib.references
        .into_iter()
        .filter_map(|r| {
            let key = r
                .citation_key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
                .or_else(|| {
                    let id = r.id.trim();
                    (!id.is_empty()).then_some(id)
                })?
                .to_owned();
            Some(BibEntry {
                key,
                title: r.title.clone().unwrap_or_default(),
                authors: format_authors(&r),
                year: r.year(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_RIS: &[u8] = b"TY  - JOUR\nTI  - Moths of the forest edge\nAU  - Adeyemi, Ada\nPY  - 2019\nJO  - Journal of Ecology\nVL  - 42\nIS  - 3\nSP  - 101\nEP  - 118\nDO  - 10.5555/moths.2019\nER  - \n";

    #[test]
    fn hayagriva_is_deterministic_and_preserves_unknown_csl_fields() {
        let item_a = r#"{"id":"a","type":"article-journal","citation-key":"zhao2021tide","title":"Tide pools","author":[{"family":"Zhao","given":"Mei"}],"issued":{"date-parts":[[2021]]},"custom-field":"keep-me"}"#;
        let item_b = r#"{"id":"b","type":"book","citation-key":"adeyemi2019moths","title":"Moths","author":[{"family":"Adeyemi","given":"Ada"}],"issued":{"date-parts":[[2019]]}}"#;

        // Roundtrip preserves unknown CSL-JSON fields.
        let parsed = parse_csl_item(item_a).expect("valid csl item");
        let roundtripped = to_csl_item_json(&parsed).expect("serialize");
        let val: serde_json::Value = serde_json::from_str(&roundtripped).unwrap();
        assert_eq!(val["custom-field"], "keep-me");

        // Hayagriva output is identical regardless of input order.
        let yml1 = hayagriva_from_csl([("id1", item_a), ("id2", item_b)]);
        let yml2 = hayagriva_from_csl([("id2", item_b), ("id1", item_a)]);
        assert_eq!(yml1, yml2);
        assert!(yml1.contains("adeyemi2019moths:"));
        assert!(yml1.contains("zhao2021tide:"));
        assert!(
            yml1.find("adeyemi2019moths:").unwrap() < yml1.find("zhao2021tide:").unwrap(),
            "keys should be ordered deterministically"
        );
    }

    #[test]
    fn import_detects_duplicates_and_assigns_non_colliding_keys() {
        let existing_item = r#"{"id":"e1","type":"article-journal","citation-key":"adeyemi2019moths","title":"Moths of the forest edge","author":[{"family":"Adeyemi","given":"Ada"}],"issued":{"date-parts":[[2019]]},"DOI":"10.5555/moths.2019"}"#;
        let preview = import_references(
            SAMPLE_RIS,
            None,
            &[("ref-1".to_owned(), existing_item.to_owned())],
        )
        .expect("import preview");
        assert_eq!(preview.format.as_deref(), Some("ris"));
        assert_eq!(preview.items.len(), 1);
        assert_eq!(preview.items[0].citation_key, "adeyemi2019mothsa");
        assert_eq!(preview.matches.len(), 1);
        assert_eq!(preview.matches[0].other_kind, "existing");
        assert_eq!(preview.matches[0].existing_id.as_deref(), Some("ref-1"));
        assert_eq!(preview.matches[0].relation, "duplicate");
        assert!(preview.matches[0].exact);
    }

    #[test]
    fn import_surfaces_diagnostics_for_malformed_input() {
        let preview = import_references(b"not a valid bibliography format at all", None, &[])
            .expect("preview returns diagnostics instead of failing");
        assert!(preview.items.is_empty());
        assert!(!preview.diagnostics.is_empty());
        assert_eq!(preview.diagnostics[0].severity, "error");
    }

    #[test]
    fn extract_bib_entries_reads_keys_and_metadata() {
        let bib = "@article{shore1960,\n  author = {Shore, Robin},\n  title = {Intertidal zones},\n  year = {1960},\n}\n";
        let entries = extract_bib_entries(bib);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].key, "shore1960");
        assert_eq!(entries[0].title, "Intertidal zones");
        assert_eq!(entries[0].year, Some(1960));
    }

    #[test]
    fn live_compiler_compiles_generated_references_yml_and_bib_files() {
        let fonts: Vec<crate::FontEntry> = typst_assets::fonts()
            .enumerate()
            .flat_map(|(i, data)| crate::FontEntry::read(&format!("f{i}.ttf"), data))
            .collect();
        let mut compiler = crate::LiveCompiler::new("main.typ", &fonts).unwrap();
        for (i, data) in typst_assets::fonts().enumerate() {
            compiler.add_font_file(data.to_vec());
            let _ = i;
        }
        let item = r#"{"id":"r1","type":"article-journal","citation-key":"adeyemi2019moths","title":"Moths of the forest edge","author":[{"family":"Adeyemi","given":"Ada"}],"issued":{"date-parts":[[2019]]},"container-title":"Journal of Ecology"}"#;
        let yml = hayagriva_from_csl([("ref1", item)]);
        let bib = "@article{shore1960,\n  author = {Shore, Robin},\n  title = {Intertidal zones},\n  year = {1960},\n}\n";

        compiler.write(REFERENCES_YML, crate::FileContents::Text(yml));
        compiler.write("extra.bib", crate::FileContents::Text(bib.to_owned()));
        compiler.write(
            "main.typ",
            crate::FileContents::Text(
                "= Study\n\nSee @adeyemi2019moths and @shore1960.\n\n#bibliography((\"references.yml\", \"extra.bib\"))\n".to_owned(),
            ),
        );
        let out = compiler.compile();
        assert!(out.ok, "problems: {:?}", out.problems);
        assert!(!out.pages.is_empty());
        let pdf = compiler.pdf(crate::PdfKind::Plain).unwrap();
        assert!(pdf.starts_with(b"%PDF-"));
    }
}
