//! Typst IDE intelligence backed by `typst-ide` and `typstyle-core`.

use ecow::EcoString;
use serde::{Deserialize, Serialize};
use typst::World;
use typst::syntax::ast::{self, AstNode as _};
use typst::syntax::package::PackageSpec;
use typst::syntax::{FileId, LinkedNode, Side, Source, SyntaxKind};
use typst_ide::{CompletionKind, IdeWorld, Tooltip};
use typst_layout::PagedDocument;
use typstyle_core::{Config, Typstyle};

use crate::text_layer::{byte_to_utf16, utf16_to_byte};
use crate::{Entry, ProjectWorld};

/// One autocompletion candidate returned by [`crate::LiveCompiler::complete`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletionItem {
    /// Kebab-case item kind (`"func"`, `"param"`, `"label"`, `"symbol"`, `"path"`, etc.).
    pub kind: String,
    /// Display label.
    pub label: String,
    /// Replacement text (may include snippet placeholders like `${x}`). Defaults to `label` when `None`.
    pub apply: Option<String>,
    /// Optional short description or symbol glyph preview.
    pub detail: Option<String>,
}

/// Autocompletion result using UTF-16 offsets matching the editor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletionResult {
    /// Start of the replacement range as a UTF-16 offset.
    pub replace_from: usize,
    /// End of the replacement range as a UTF-16 offset.
    pub replace_to: usize,
    /// Ranked completion items from `typst-ide`.
    pub items: Vec<CompletionItem>,
}

/// Hover tooltip returned by [`crate::LiveCompiler::tooltip`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TooltipInfo {
    /// `"text"` for prose documentation or `"code"` for Typst code representation.
    pub kind: String,
    /// Tooltip body text.
    pub text: String,
}

/// One heading entry extracted from a `.typ` file's syntax tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeadingEntry {
    /// Heading depth (`1` for `=`, `2` for `==`, etc.).
    pub level: usize,
    /// Plain-text title extracted from the heading body.
    pub title: String,
    /// Start of the heading node as a UTF-16 offset.
    pub start_utf16: usize,
    /// End of the heading node as a UTF-16 offset.
    pub end_utf16: usize,
    /// 1-based line number where the heading starts.
    pub line: usize,
}

impl IdeWorld for ProjectWorld {
    fn upcast(&self) -> &dyn World {
        self
    }

    fn packages(&self) -> &[(PackageSpec, Option<EcoString>)] {
        &self.package_list
    }

    fn files(&self) -> Vec<FileId> {
        self.files.keys().copied().collect()
    }
}

fn kind_name(kind: &CompletionKind) -> &'static str {
    match kind {
        CompletionKind::Syntax => "syntax",
        CompletionKind::Func => "func",
        CompletionKind::Type => "type",
        CompletionKind::Param => "param",
        CompletionKind::Constant => "constant",
        CompletionKind::Path => "path",
        CompletionKind::Package => "package",
        CompletionKind::Label => "label",
        CompletionKind::Font => "font",
        CompletionKind::Symbol(_) => "symbol",
    }
}

fn source_for<'a>(world: &'a ProjectWorld, path: &str) -> Option<&'a Source> {
    let id = crate::file_id(path).ok()?;
    match world.files.get(&id)? {
        Entry::Text(source, _) => Some(source),
        Entry::Bytes(_) => None,
    }
}

const MAX_COMPLETION_DETAIL_CHARS: usize = 80;

fn normalize_completion_detail(raw: &str) -> Option<String> {
    let normalized = normalize_title(raw);
    if normalized.is_empty() {
        return None;
    }
    if normalized.chars().count() <= MAX_COMPLETION_DETAIL_CHARS {
        return Some(normalized);
    }
    let mut truncated: String = normalized
        .chars()
        .take(MAX_COMPLETION_DETAIL_CHARS - 1)
        .collect();
    while truncated.ends_with(' ') {
        truncated.pop();
    }
    truncated.push('…');
    Some(truncated)
}

/// Returns Typst autocompletion candidates at `utf16_offset` in `path`.
pub(crate) fn complete(
    world: &ProjectWorld,
    document: Option<&PagedDocument>,
    path: &str,
    utf16_offset: usize,
    explicit: bool,
) -> Option<CompletionResult> {
    let source = source_for(world, path)?;
    let byte_offset = utf16_to_byte(source.text(), utf16_offset);
    let (from_byte, completions) =
        typst_ide::autocomplete(world, document, source, byte_offset, explicit)?;

    let replace_from = byte_to_utf16(source.text(), from_byte);
    let replace_to = byte_to_utf16(source.text(), byte_offset);
    let items = completions
        .into_iter()
        .map(|item| {
            let kind = kind_name(&item.kind).to_owned();
            let detail = item
                .detail
                .as_deref()
                .and_then(normalize_completion_detail)
                .or_else(|| {
                    if let CompletionKind::Symbol(sym) = item.kind {
                        Some(sym.to_string())
                    } else {
                        None
                    }
                });
            CompletionItem {
                kind,
                label: item.label.to_string(),
                apply: item.apply.map(|a| a.to_string()),
                detail,
            }
        })
        .collect();

    Some(CompletionResult {
        replace_from,
        replace_to,
        items,
    })
}

/// Returns hover documentation or value representation at `utf16_offset` in `path`.
pub(crate) fn tooltip(
    world: &ProjectWorld,
    document: Option<&PagedDocument>,
    path: &str,
    utf16_offset: usize,
) -> Option<TooltipInfo> {
    let source = source_for(world, path)?;
    let byte_offset = utf16_to_byte(source.text(), utf16_offset);
    let tip = typst_ide::tooltip(world, document, source, byte_offset, Side::Before)
        .or_else(|| typst_ide::tooltip(world, document, source, byte_offset, Side::After))?;

    Some(match tip {
        Tooltip::Text(text) => TooltipInfo {
            kind: "text".to_owned(),
            text: text.to_string(),
        },
        Tooltip::Code(code) => TooltipInfo {
            kind: "code".to_owned(),
            text: code.to_string(),
        },
    })
}

/// Extracts AST headings from `path` using `typst-syntax`.
pub(crate) fn outline(world: &ProjectWorld, path: &str) -> Vec<HeadingEntry> {
    let Some(source) = source_for(world, path) else {
        return Vec::new();
    };
    let text = source.text();
    let lines = source.lines();
    let mut entries = Vec::new();
    let root = LinkedNode::new(source.root());
    collect_headings(&root, text, lines, &mut entries);
    entries
}

fn collect_headings(
    node: &LinkedNode<'_>,
    text: &str,
    lines: &typst::syntax::Lines<String>,
    out: &mut Vec<HeadingEntry>,
) {
    if node.kind() == SyntaxKind::Heading
        && let Some(heading) = node.cast::<ast::Heading>()
    {
        let range = node.range();
        let mut raw = String::new();
        collect_plain_text(heading.body().to_untyped(), &mut raw);
        let title = normalize_title(&raw);
        out.push(HeadingEntry {
            level: heading.depth().get(),
            title,
            start_utf16: byte_to_utf16(text, range.start),
            end_utf16: byte_to_utf16(text, range.end),
            line: lines.byte_to_line(range.start).unwrap_or(0) + 1,
        });
        return;
    }

    for child in node.children() {
        collect_headings(&child, text, lines, out);
    }
}

fn collect_plain_text(node: &typst::syntax::SyntaxNode, out: &mut String) {
    let children = node.children();
    if children.len() == 0 {
        match node.kind() {
            SyntaxKind::Star
            | SyntaxKind::Underscore
            | SyntaxKind::Dollar
            | SyntaxKind::LineComment
            | SyntaxKind::BlockComment
            | SyntaxKind::Label
            | SyntaxKind::HeadingMarker => {}
            SyntaxKind::Space | SyntaxKind::Linebreak | SyntaxKind::Parbreak => out.push(' '),
            _ => out.push_str(node.leaf_text()),
        }
        return;
    }
    for child in children {
        collect_plain_text(child, out);
    }
}

fn normalize_title(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for word in raw.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

/// Formats a Typst source string with `typstyle-core`.
pub fn format_typst(source: &str) -> Result<String, String> {
    let formatter = Typstyle::new(Config::default());
    formatter
        .format_text(source)
        .render()
        .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{FileContents, FontEntry, LiveCompiler};

    fn compiler() -> LiveCompiler {
        let mut fonts = Vec::new();
        let mut data = Vec::new();
        for (i, bytes) in typst_assets::fonts().enumerate() {
            for entry in FontEntry::read(&format!("{i}.ttf"), bytes) {
                fonts.push(entry);
                data.push(bytes.to_vec());
            }
        }
        let mut c = LiveCompiler::new("main.typ", &fonts).unwrap();
        for (i, bytes) in data.into_iter().enumerate() {
            c.add_font(i, bytes).unwrap();
        }
        c
    }

    #[test]
    fn complete_covers_stdlib_labels_and_bib_citations() {
        let mut c = compiler();
        c.write(
            "refs.bib",
            FileContents::Text(
                "@book{knuth1984, title={The TeXbook}, author={Knuth, Donald}, year={1984}, publisher={Addison-Wesley}}\n\
                 @article{lamport1994, title={LaTeX}, author={Lamport, Leslie}, year={1994}}\n"
                    .into(),
            ),
        );
        c.write("chapter.typ", FileContents::Text("== Chapter".into()));
        // First compile a valid document so labels & bibliography keys are indexed.
        let valid_main = concat!(
            "= Intro <sec-intro>\n\n",
            "See @knuth1984.\n\n",
            "#bibliography(\"refs.bib\")\n"
        );
        c.write("main.typ", FileContents::Text(valid_main.into()));
        let compiled = c.compile();
        assert!(compiled.ok, "{:?}", compiled.problems);

        // Now simulate mid-keystroke edits; completion still sees labels & citations
        // from the last good compiled document.
        let main = concat!(
            "= Intro <sec-intro>\n\n",
            "🦀 #tex\n\n",
            "See @kn\n\n",
            "#text(fi)\n\n",
            "$al$\n\n",
            "#include \"ch\"\n\n",
            "#bibliography(\"refs.bib\")\n"
        );
        c.write("main.typ", FileContents::Text(main.into()));

        let pos_u16 = |needle: &str| {
            let b = main.find(needle).unwrap() + needle.len();
            main[..b].encode_utf16().count()
        };

        // Stdlib function completion after `#tex` (preceded by astral emoji).
        let fn_u16 = pos_u16("#tex");
        let fn_res = c
            .complete("main.typ", fn_u16, true)
            .expect("fn completions");
        assert!(
            fn_res
                .items
                .iter()
                .any(|i| i.label == "text" && i.kind == "func"),
            "missing text() in {:?}",
            fn_res.items
        );
        assert!(fn_res.replace_to == fn_u16 && fn_res.replace_from < fn_res.replace_to);

        // Citation and label completion after `@kn` and `@`.
        let cite_res = c
            .complete("main.typ", pos_u16("@kn"), true)
            .expect("citation completions");
        assert!(
            cite_res
                .items
                .iter()
                .any(|i| i.label.contains("knuth1984") && i.kind == "label"),
            "missing @knuth1984 in {:?}",
            cite_res.items
        );
        let at_u16 = main[..=main.find("@kn").unwrap()].encode_utf16().count();
        let all_labels = c.complete("main.typ", at_u16, true).expect("all labels");
        assert!(
            all_labels.items.iter().any(|i| i.label == "sec-intro"),
            "missing sec-intro label in {:?}",
            all_labels.items
        );

        // Parameter, math symbol, and file path completions.
        let param_res = c
            .complete("main.typ", pos_u16("#text(fi"), true)
            .expect("param completions");
        assert!(
            param_res
                .items
                .iter()
                .any(|i| i.label == "fill" && i.kind == "param"),
            "missing fill param in {:?}",
            param_res.items
        );
        let math_res = c
            .complete("main.typ", pos_u16("$al"), true)
            .expect("math completions");
        assert!(
            math_res
                .items
                .iter()
                .any(|i| i.label == "alpha" && i.kind == "symbol"),
            "missing alpha symbol in {:?}",
            math_res.items
        );
        let path_res = c
            .complete("main.typ", pos_u16("\"ch"), true)
            .expect("path completions");
        assert!(
            path_res
                .items
                .iter()
                .any(|i| i.label.contains("chapter.typ") && i.kind == "path"),
            "missing chapter.typ path in {:?}",
            path_res.items
        );
    }

    #[test]
    fn complete_normalizes_and_truncates_long_label_details() {
        assert_eq!(normalize_completion_detail("   \n\t  "), None);
        let exact_80 = "α".repeat(80);
        assert_eq!(normalize_completion_detail(&exact_80), Some(exact_80));
        let long = format!("  {}\n\t{}\n", "word ".repeat(20), "tail ".repeat(20));
        let truncated = normalize_completion_detail(&long).expect("truncated");
        assert!(truncated.ends_with('…'), "got: {truncated:?}");
        assert!(
            truncated.chars().count() <= MAX_COMPLETION_DETAIL_CHARS,
            "len {}: {truncated:?}",
            truncated.chars().count()
        );
        assert!(!truncated.contains('\n') && !truncated.contains("  "));

        let mut c = compiler();
        let long_body = "Step description with substantial algorithmic detail. ".repeat(10);
        let valid_main = format!(
            "#figure(block[{long_body}], caption: [{long_body}]) <alg-long>\n\nSee @alg-long.\n"
        );
        c.write("main.typ", FileContents::Text(valid_main));
        let compiled = c.compile();
        assert!(compiled.ok, "{:?}", compiled.problems);

        let src = format!(
            "#figure(block[{long_body}], caption: [{long_body}]) <alg-long>\n\nSee @alg-\n"
        );
        c.write("main.typ", FileContents::Text(src.clone()));
        let pos = src[..src.find("@alg-").unwrap() + "@alg-".len()]
            .encode_utf16()
            .count();
        let res = c
            .complete("main.typ", pos, true)
            .expect("label completions");
        let item = res
            .items
            .iter()
            .find(|i| i.label == "alg-long")
            .expect("alg-long label");
        let detail = item
            .detail
            .as_deref()
            .expect("expected long caption detail from typst-ide");
        assert!(detail.ends_with('…'), "expected ellipsis in {detail:?}");
        assert!(
            detail.chars().count() <= MAX_COMPLETION_DETAIL_CHARS,
            "detail too long ({}): {detail:?}",
            detail.chars().count()
        );
        assert!(!detail.contains('\n') && !detail.contains('\t'));
    }

    #[test]
    fn tooltip_returns_docs_for_stdlib_function() {
        let mut c = compiler();
        let src = "#let greet = \"hello\"\n#text(fill: red)[Hi]\n";
        c.write("main.typ", FileContents::Text(src.into()));
        assert!(c.compile().ok);

        let text_byte = src.find("#text").unwrap() + 2;
        let text_u16 = src[..text_byte].encode_utf16().count();
        let tip = c.tooltip("main.typ", text_u16).expect("expected tooltip");
        assert!(!tip.text.is_empty());
        assert!(tip.kind == "text" || tip.kind == "code");

        // Parameter tooltip.
        let fill_byte = src.find("fill").unwrap() + 1;
        let fill_u16 = src[..fill_byte].encode_utf16().count();
        let fill_tip = c
            .tooltip("main.typ", fill_u16)
            .expect("expected param tooltip");
        assert!(!fill_tip.text.is_empty());
    }

    #[test]
    fn outline_extracts_ast_headings_with_utf16_offsets() {
        let mut c = compiler();
        let src = "Intro 🦀🦀\n\n= *Bold* Title <sec-1>\n\nBody\n\n== _Sub_ Section // note\n\n=== Deep\n";
        c.write("main.typ", FileContents::Text(src.into()));

        let headings = c.outline("main.typ");
        assert_eq!(headings.len(), 3, "{headings:?}");
        assert_eq!(headings[0].level, 1);
        assert_eq!(headings[0].title, "Bold Title");
        assert_eq!(headings[0].line, 3);
        let expected_start = src[..src.find("= *Bold*").unwrap()].encode_utf16().count();
        assert_eq!(headings[0].start_utf16, expected_start);

        assert_eq!(headings[1].level, 2);
        assert_eq!(headings[1].title, "Sub Section");
        assert_eq!(headings[1].line, 7);

        assert_eq!(headings[2].level, 3);
        assert_eq!(headings[2].title, "Deep");
        assert_eq!(headings[2].line, 9);
    }

    #[test]
    fn outline_strips_math_dollar_delimiters() {
        let mut c = compiler();
        let src = "= Scale-up ($d = 100$)\n\n== Matrix-Free DPLR ($d = 100$ to $500$)\n";
        c.write("main.typ", FileContents::Text(src.into()));

        let headings = c.outline("main.typ");
        assert_eq!(headings.len(), 2, "{headings:?}");
        assert_eq!(headings[0].title, "Scale-up (d = 100)");
        assert_eq!(headings[1].title, "Matrix-Free DPLR (d = 100 to 500)");
    }

    #[test]
    fn format_typst_formats_valid_source_and_rejects_syntax_errors() {
        let formatted = format_typst("#let   x=1+2\n#text(  fill:red  )[hi]").unwrap();
        assert!(formatted.contains("#let x = 1 + 2"), "got:\n{formatted}");
        assert!(
            formatted.contains("#text(fill: red)[hi]"),
            "got:\n{formatted}"
        );
        assert!(format_typst("#let x = (").is_err());
    }
}
