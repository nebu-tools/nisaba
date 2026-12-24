//! One text file of a project, and where each syntax node stands in it.

use std::collections::HashMap;
use std::ops::Range;
use std::sync::OnceLock;

use typst::foundations::Bytes;
use typst::syntax::{FileId, Source, Span};

/// A text file: parsed for `#include` and `#import`, raw for `read()`.
///
/// Typst finds the range of a span by walking the syntax tree from its root,
/// past every earlier sibling. A paper is one long row of siblings, and the
/// text layer asks once per glyph, so the file keeps an index of all its
/// spans. It is made on the first question after a change.
pub(crate) struct TextFile {
    source: Source,
    bytes: Bytes,
    spans: OnceLock<HashMap<Span, Range<usize>>>,
}

impl TextFile {
    pub(crate) fn new(id: FileId, text: String) -> Self {
        Self {
            source: Source::new(id, text.clone()),
            bytes: Bytes::from_string(text),
            spans: OnceLock::new(),
        }
    }

    /// Replaces the text, parsing again only what changed. Identical text is free.
    pub(crate) fn replace(&mut self, text: String) {
        if self.source.text() == text {
            return;
        }
        self.source.replace(&text);
        self.bytes = Bytes::from_string(text);
        // An edit moves and renumbers nodes.
        self.spans = OnceLock::new();
    }

    pub(crate) fn source(&self) -> &Source {
        &self.source
    }

    pub(crate) fn bytes(&self) -> &Bytes {
        &self.bytes
    }

    /// The byte range of the node with the numbered span `span`.
    pub(crate) fn span_range(&self, span: Span) -> Option<Range<usize>> {
        self.spans
            .get_or_init(|| index(&self.source))
            .get(&span)
            .cloned()
    }
}

fn index(source: &Source) -> HashMap<Span, Range<usize>> {
    let mut spans = HashMap::new();
    let mut open = vec![(source.root(), 0)];
    while let Some((node, start)) = open.pop() {
        spans.insert(node.span(), start..start + node.len());
        let mut at = start;
        for child in node.children() {
            open.push((child, at));
            at += child.len();
        }
    }
    spans
}

#[cfg(test)]
mod tests {
    use typst::syntax::{LinkedNode, RootedPath, VirtualPath, VirtualRoot};

    use super::*;

    /// Every node has the range Typst's own search gives.
    fn agrees_with_typst(file: &TextFile) {
        let mut open = vec![LinkedNode::new(file.source.root())];
        let mut nodes = 0;
        while let Some(node) = open.pop() {
            let found = file.source.find(node.span()).map(|n| n.range());
            assert!(found.is_some());
            assert_eq!(file.span_range(node.span()), found, "{node:?}");
            open.extend(node.children());
            nodes += 1;
        }
        assert!(nodes > 20);
    }

    #[test]
    fn spans_have_the_ranges_typst_finds_before_and_after_edits() {
        let path = VirtualPath::new("main.typ").unwrap();
        let id = RootedPath::new(VirtualRoot::Project, path).intern();
        let text = "= Größe 🎉\n\nSome *bold _nested_* text, $x^2 + 1$.\n\n- a\n- b #f(1, [c])\n";
        let mut file = TextFile::new(id, text.to_owned());
        agrees_with_typst(&file);
        file.replace(text.replace("nested", "nested and longer"));
        agrees_with_typst(&file);
        file.replace(format!("#let y = {{ 1 }}\n{text} $ broken"));
        agrees_with_typst(&file);
    }
}
