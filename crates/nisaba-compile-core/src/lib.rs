//! An incremental Typst compiler for one project, fed file by file.
//!
//! [`LiveCompiler`] is the interface the browser preview and the server export
//! share. A host writes each project file once and then only the files that
//! change. The compiler owns its Typst world for its whole life, so Typst's
//! memoized results survive between compiles. A compile keeps the laid-out
//! document and reports a fingerprint per page, so a preview re-renders only
//! the pages whose fingerprint changed.
//!
//! The compiler holds no font data of its own. The host passes the catalogue
//! of fonts it can supply, and the compiler reports in
//! [`Compiled::missing_fonts`] each font a compile asked for that the host has
//! not yet given it with [`LiveCompiler::add_font`]. The host loads those
//! fonts and compiles again.
//!
//! Packages work the same way. A compile that imports a package the host
//! has not given with [`LiveCompiler::add_package`] fails with a problem
//! that names it, and lists it in [`Compiled::missing_packages`].

mod ide;
pub mod packages;
mod pdf_review;
mod reading;
mod text_file;
mod text_layer;

pub use ide::{CompletionItem, CompletionResult, HeadingEntry, TooltipInfo, format_typst};
pub use pdf_review::{PdfComment, PdfCommentMessage, PdfSuggestion};
pub use reading::{ReadingBlock, ReadingCell, ReadingSegment};
pub use text_layer::{PageRect, SourceRange, TextRun};

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ops::Range;
use std::sync::{Mutex, OnceLock};

use typst::diag::{FileError, FileResult, PackageError, Severity, SourceDiagnostic};
use typst::foundations::{Bytes, Datetime};
use typst::syntax::package::PackageSpec;
use typst::syntax::{FileId, RootedPath, Source, Span, SpanKind, VirtualPath, VirtualRoot};
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World, WorldExt};
use typst_layout::PagedDocument;

pub use typst::text::FontInfo;

use text_file::TextFile;
use text_layer::RunSources;

/// One file of a project: Typst or other text, or binary bytes (images, data).
pub enum FileContents {
    /// UTF-8 text, such as a `.typ`, `.bib` or `.yml` file.
    Text(String),
    /// Raw bytes, such as a PNG figure.
    Bytes(Vec<u8>),
}

/// One font face the host can supply, as the build lists it in `fonts.json`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct FontEntry {
    /// The file that holds the face, relative to the fonts directory.
    pub file: String,
    /// The face's index inside the file. Not zero only for collections.
    pub index: u32,
    /// What Typst needs to pick the face without loading it.
    pub info: FontInfo,
}

impl FontEntry {
    /// Lists every face in one font file.
    #[must_use]
    pub fn read(file: &str, data: &[u8]) -> Vec<Self> {
        (0..)
            .map_while(|index| {
                Some(Self {
                    file: file.to_owned(),
                    index,
                    info: FontInfo::new(data, index)?,
                })
            })
            .collect()
    }
}

/// A compile problem, with a range into the named file when Typst gave one.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Problem {
    /// `"error"` or `"warning"`.
    pub severity: &'static str,
    /// Typst's message.
    pub message: String,
    /// Project-relative path of the file the problem points into.
    pub path: Option<String>,
    /// Start of the range, as a UTF-16 offset, matching the editor.
    pub start: Option<usize>,
    /// End of the range, as a UTF-16 offset.
    pub end: Option<usize>,
}

/// What one compile produced.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Compiled {
    /// One fingerprint per page, in page order. Equal fingerprints mean equal pages.
    pub pages: Vec<String>,
    /// Page sizes in points, `[width, height]`, in page order.
    pub sizes: Vec<[f64; 2]>,
    /// Errors and warnings. When there are errors, `pages` is the last good layout.
    pub problems: Vec<Problem>,
    /// Whether this compile succeeded.
    pub ok: bool,
    /// Catalogue indices of fonts this compile wanted and did not have. When
    /// this is not empty, the host adds those fonts and compiles again.
    pub missing_fonts: Vec<usize>,
    /// Packages this compile imported and did not have, as `@namespace/name:version`.
    pub missing_packages: Vec<String>,
    /// Packages registered in the compiler that this compile actually used.
    pub used_packages: Vec<String>,
}

/// Maximum distinct Typst packages a single compile may load (matching server export).
pub const PACKAGES_PER_COMPILE_MAX: usize = 64;

fn is_font_path(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(std::ffi::OsStr::to_str)
        .is_some_and(|e| {
            matches!(
                e.to_ascii_lowercase().as_str(),
                "ttf" | "otf" | "ttc" | "otc"
            )
        })
}

/// The kind of PDF [`LiveCompiler::pdf`] writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PdfKind {
    /// Typst's normal output.
    #[default]
    Plain,
    /// PDF/A-2b, for archiving.
    A2b,
}

/// A long-lived compiler for one project.
pub struct LiveCompiler {
    world: ProjectWorld,
    entry: String,
    document: Option<PagedDocument>,
    /// Where the text of `document` comes from in the files as they are now.
    /// Cleared when either changes; made again when a question needs it.
    run_sources: OnceLock<RunSources>,
    /// Number of entries in `world.{fonts,faces,infos}` that belong to the host catalogue.
    catalogue_len: usize,
    /// Fonts added explicitly via [`LiveCompiler::add_font_file`].
    extra_fonts: Vec<Font>,
    /// Project-bundled font files tracked by normalised path so replacement/removal drops old faces.
    project_fonts: BTreeMap<String, Vec<Font>>,
}

impl LiveCompiler {
    /// Creates a compiler rooted at `entry`, with no files yet. `fonts` is the
    /// catalogue of faces the host can supply; none of them is loaded.
    pub fn new(entry: &str, fonts: &[FontEntry]) -> Result<Self, String> {
        let main = file_id(entry)?;
        let book = FontBook::from_infos(fonts.iter().map(|f| f.info.clone()));
        let catalogue_len = fonts.len();
        Ok(Self {
            world: ProjectWorld {
                library: LazyHash::new(Library::builder().build()),
                book: LazyHash::new(book),
                main,
                files: HashMap::new(),
                fonts: fonts.iter().map(|_| None).collect(),
                faces: fonts.iter().map(|f| f.index).collect(),
                infos: fonts.iter().map(|f| f.info.clone()).collect(),
                missing: Mutex::new(BTreeSet::new()),
                packages: HashMap::new(),
                package_list: Vec::new(),
                used_packages: Mutex::new(BTreeSet::new()),
                missing_packages: Mutex::new(BTreeSet::new()),
                today: None,
            },
            entry: entry.to_owned(),
            document: None,
            run_sources: OnceLock::new(),
            catalogue_len,
            extra_fonts: Vec::new(),
            project_fonts: BTreeMap::new(),
        })
    }

    fn rebuild_fonts(&mut self) {
        self.world.fonts.truncate(self.catalogue_len);
        self.world.faces.truncate(self.catalogue_len);
        self.world.infos.truncate(self.catalogue_len);
        for font in self
            .extra_fonts
            .iter()
            .chain(self.project_fonts.values().flatten())
        {
            self.world.infos.push(font.info().clone());
            self.world.faces.push(font.index());
            self.world.fonts.push(Some(font.clone()));
        }
        self.world.book = LazyHash::new(FontBook::from_infos(self.world.infos.iter().cloned()));
    }

    /// Writes or replaces one file. Writing identical text is free.
    ///
    /// Binary files with a font extension (`.ttf`, `.otf`, `.ttc`, `.otc`) are
    /// tracked by path so replacing or removing them updates the font book.
    pub fn write(&mut self, path: &str, contents: FileContents) {
        let Ok(id) = file_id(path) else { return };
        self.run_sources = OnceLock::new();
        let key = id.get().vpath().get_with_slash().to_owned();
        match contents {
            FileContents::Text(text) => {
                if self.project_fonts.remove(&key).is_some() {
                    self.rebuild_fonts();
                }
                if let Some(Entry::Text(file)) = self.world.files.get_mut(&id) {
                    file.replace(text);
                } else {
                    self.world
                        .files
                        .insert(id, Entry::Text(TextFile::new(id, text)));
                }
            }
            FileContents::Bytes(bytes) => {
                let raw = Bytes::new(bytes);
                let font_changed = if is_font_path(path) {
                    let parsed: Vec<Font> = Font::iter(raw.clone()).collect();
                    if parsed.is_empty() {
                        self.project_fonts.remove(&key).is_some()
                    } else {
                        self.project_fonts.insert(key, parsed);
                        true
                    }
                } else {
                    self.project_fonts.remove(&key).is_some()
                };
                self.world.files.insert(id, Entry::Bytes(raw));
                if font_changed {
                    self.rebuild_fonts();
                }
            }
        }
    }

    /// Removes a file. Removing a missing file does nothing.
    pub fn remove(&mut self, path: &str) {
        if let Ok(id) = file_id(path) {
            self.run_sources = OnceLock::new();
            let key = id.get().vpath().get_with_slash().to_owned();
            self.world.files.remove(&id);
            if self.project_fonts.remove(&key).is_some() {
                self.rebuild_fonts();
            }
        }
    }

    /// Gives the compiler the bytes of catalogue font `index`.
    pub fn add_font(&mut self, index: usize, data: Vec<u8>) -> Result<(), String> {
        let face = *self.world.faces.get(index).ok_or("no such font")?;
        let font = Font::new(Bytes::new(data), face).ok_or("not a font")?;
        self.world.fonts[index] = Some(font);
        Ok(())
    }

    /// Adds every face of a font file that is not in the catalogue, such as
    /// one the server administrator added, and loads it. Returns how many
    /// faces it added; 0 when the bytes are not a font Typst reads (TrueType
    /// or OpenType, or a collection).
    pub fn add_font_file(&mut self, data: Vec<u8>) -> usize {
        let bytes = Bytes::new(data);
        let mut added = 0;
        for font in Font::iter(bytes) {
            self.extra_fonts.push(font);
            added += 1;
        }
        if added > 0 {
            self.rebuild_fonts();
        }
        added
    }

    /// Gives the compiler the files of a package, as paths inside the
    /// package and their bytes. `spec` is `@namespace/name:version`.
    pub fn add_package(&mut self, spec: &str, files: Vec<(String, Vec<u8>)>) -> Result<(), String> {
        let spec: PackageSpec = spec.parse().map_err(|e| format!("{spec}: {e}"))?;
        let mut entries = HashMap::new();
        for (path, data) in files {
            let vpath = VirtualPath::new(&path).map_err(|e| format!("{path}: {e}"))?;
            let id = RootedPath::new(VirtualRoot::Package(spec.clone()), vpath).intern();
            let entry = match String::from_utf8(data) {
                Ok(text)
                    if std::path::Path::new(&path)
                        .extension()
                        .is_some_and(|e| e.eq_ignore_ascii_case("typ")) =>
                {
                    Entry::Text(TextFile::new(id, text))
                }
                Ok(text) => Entry::Bytes(Bytes::from_string(text)),
                Err(e) => Entry::Bytes(Bytes::new(e.into_bytes())),
            };
            entries.insert(id, entry);
        }
        self.world.packages.insert(spec, entries);
        self.world.package_list = self
            .world
            .packages
            .keys()
            .cloned()
            .map(|s| (s, None))
            .collect();
        self.world
            .package_list
            .sort_by(|a, b| a.0.to_string().cmp(&b.0.to_string()));
        Ok(())
    }

    /// Unpacks a `.tar.gz` package archive and registers its files under `spec`
    /// (`@namespace/name:version`).
    pub fn add_package_archive(&mut self, spec: &str, bytes: &[u8]) -> Result<(), String> {
        let files = packages::unpack(bytes)?;
        self.add_package(spec, files)
    }

    /// Sets the date `datetime.today()` returns. Without it, that call fails.
    pub fn set_today(&mut self, year: i32, month: u8, day: u8) {
        self.world.today = Datetime::from_ymd(year, month, day);
    }

    /// Compiles the entry file. On failure the previous layout is kept, so a
    /// preview can go on showing the last good pages next to the problems.
    pub fn compile(&mut self) -> Compiled {
        self.world.missing.lock().expect("missing fonts").clear();
        self.world
            .used_packages
            .lock()
            .expect("used packages")
            .clear();
        self.world
            .missing_packages
            .lock()
            .expect("missing packages")
            .clear();
        let result = typst::compile::<PagedDocument>(&self.world);
        typst::comemo::evict(10);
        let world = &self.world;
        let mut problems: Vec<Problem> = result
            .warnings
            .iter()
            .map(|diag| world.problem(diag))
            .collect();
        let ok = match result.output {
            Ok(document) => {
                self.document = Some(document);
                self.run_sources = OnceLock::new();
                true
            }
            Err(errors) => {
                problems.extend(errors.iter().map(|diag| world.problem(diag)));
                false
            }
        };
        let (pages, sizes) = self.document.as_ref().map_or_else(Default::default, |doc| {
            doc.pages()
                .iter()
                .map(|page| {
                    let size = page.frame.size();
                    (
                        format!("{:032x}", typst::utils::hash128(page)),
                        [size.x.to_pt(), size.y.to_pt()],
                    )
                })
                .unzip()
        });
        let missing_fonts = std::mem::take(&mut *world.missing.lock().expect("missing fonts"))
            .into_iter()
            .collect();
        let missing_packages =
            std::mem::take(&mut *world.missing_packages.lock().expect("missing packages"))
                .into_iter()
                .collect();
        let used_packages =
            std::mem::take(&mut *world.used_packages.lock().expect("used packages"))
                .into_iter()
                .collect();
        Compiled {
            pages,
            sizes,
            problems,
            ok,
            missing_fonts,
            missing_packages,
            used_packages,
        }
    }

    /// Renders one page of the last good layout as RGBA pixels at `pixel_per_pt`.
    #[must_use]
    pub fn page_rgba(&self, index: usize, pixel_per_pt: f32) -> Option<(u32, u32, Vec<u8>)> {
        let page = self.document.as_ref()?.pages().get(index)?;
        let pixmap = typst_render::render(
            page,
            &typst_render::RenderOptions {
                pixel_per_pt: typst::utils::Scalar::new(f64::from(pixel_per_pt)),
                ..Default::default()
            },
        );
        Some((pixmap.width(), pixmap.height(), pixmap.take()))
    }

    /// Renders one page of the last good layout as a PNG whose longer side has
    /// at most `max_px` pixels.
    #[must_use]
    pub fn page_png(&self, index: usize, max_px: f32) -> Option<Vec<u8>> {
        const PIXEL_PER_PT: f32 = 1.75;
        let page = self.document.as_ref()?.pages().get(index)?;
        let size = page.frame.size();
        #[expect(clippy::cast_possible_truncation, reason = "a page length in points")]
        let longest = size.x.to_pt().max(size.y.to_pt()).max(1.0) as f32;
        let scale = PIXEL_PER_PT.min(max_px / longest);
        typst_render::render(
            page,
            &typst_render::RenderOptions {
                pixel_per_pt: typst::utils::Scalar::new(f64::from(scale)),
                ..Default::default()
            },
        )
        .encode_png()
        .ok()
    }

    /// Exports the last good layout as PDF of the given kind. A PDF/A file
    /// is dated with the date set by [`LiveCompiler::set_today`], at
    /// midnight UTC, so the same files on the same day give the same bytes.
    pub fn pdf(&self, kind: PdfKind) -> Result<Vec<u8>, String> {
        let document = self.document.as_ref().ok_or("nothing compiled yet")?;
        let join = |errors: &[_]| {
            errors
                .iter()
                .map(|error: &SourceDiagnostic| error.message.to_string())
                .collect::<Vec<_>>()
                .join("; ")
        };
        let mut options = typst_pdf::PdfOptions::default();
        if kind == PdfKind::A2b {
            options.standards = typst_pdf::PdfStandards::new(&[typst_pdf::PdfStandard::A_2b])
                .map_err(|e| e.message().to_string())?;
            options.timestamp = self
                .world
                .today
                .and_then(|d| Datetime::from_ymd_hms(d.year()?, d.month()?, d.day()?, 0, 0, 0))
                .map(typst_pdf::Timestamp::new_utc);
        }
        typst_pdf::pdf(document, &options).map_err(|errors| join(&errors))
    }

    /// Extracts all text runs on page `index` of the last good layout.
    #[must_use]
    pub fn page_text(&self, index: usize) -> Vec<TextRun> {
        text_layer::page_text(self.document.as_ref(), index)
    }

    /// Extracts semantic reading-order blocks with UTF-16 source ranges for
    /// the accessible Text View.
    #[must_use]
    pub fn reading_blocks(&self) -> Vec<ReadingBlock> {
        reading::reading_blocks(&self.world, self.document.as_ref())
    }

    /// Maps a point `(x, y)` in Typst points on page `index` to `(path, utf16_offset)`.
    #[must_use]
    pub fn source_at(&self, index: usize, x: f32, y: f32) -> Option<(String, usize)> {
        text_layer::source_at(&self.world, self.document.as_ref(), index, x, y)
    }

    /// Maps a UTF-16 offset in `path` to `(page_index, x_pt, y_pt)` locations in the last good layout.
    #[must_use]
    pub fn preview_at(&self, path: &str, offset: usize) -> Vec<(usize, f32, f32)> {
        text_layer::preview_at(&self.world, self.document.as_ref(), path, offset)
    }

    /// The entry file this compiler is rooted at.
    #[must_use]
    pub fn entry(&self) -> &str {
        &self.entry
    }

    /// Changes the entry file this compiler is rooted at and clears the cached layout.
    pub fn set_entry(&mut self, entry: &str) -> Result<(), String> {
        let main = file_id(entry)?;
        if self.entry != entry || self.world.main != main {
            self.world.main = main;
            entry.clone_into(&mut self.entry);
            self.document = None;
            self.run_sources = OnceLock::new();
        }
        Ok(())
    }

    /// Returns Typst autocompletion candidates at `utf16_offset` in `path`.
    #[must_use]
    pub fn complete(
        &self,
        path: &str,
        utf16_offset: usize,
        explicit: bool,
    ) -> Option<CompletionResult> {
        ide::complete(
            &self.world,
            self.document.as_ref(),
            path,
            utf16_offset,
            explicit,
        )
    }

    /// Returns hover documentation or value representation at `utf16_offset` in `path`.
    #[must_use]
    pub fn tooltip(&self, path: &str, utf16_offset: usize) -> Option<TooltipInfo> {
        ide::tooltip(&self.world, self.document.as_ref(), path, utf16_offset)
    }

    /// Extracts AST headings from `path` using `typst-syntax`.
    #[must_use]
    pub fn outline(&self, path: &str) -> Vec<HeadingEntry> {
        ide::outline(&self.world, path)
    }

    /// Maps a UTF-16 source range in `path` to merged line bounding boxes on rendered pages.
    #[must_use]
    pub fn range_rects(&self, path: &str, start_utf16: usize, end_utf16: usize) -> Vec<PageRect> {
        text_layer::range_rects(
            &self.world,
            self.document.as_ref(),
            &self.run_sources,
            path,
            start_utf16,
            end_utf16,
        )
    }

    /// Resolves a drag/text-selection range `(x1, y1)` → `(x2, y2)` on `page` back to
    /// a UTF-16 source range in the project file.
    #[must_use]
    pub fn source_range_at(
        &self,
        page: usize,
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
    ) -> Option<SourceRange> {
        text_layer::source_range_at(&self.world, self.document.as_ref(), page, x1, y1, x2, y2)
    }

    /// Exports the last good layout with native ISO-32000 `/Highlight`, `/Popup`,
    /// and linked `/Text` annotations for each comment.
    pub fn pdf_with_annotations(
        &self,
        kind: PdfKind,
        comments: &[PdfComment],
    ) -> Result<Vec<u8>, String> {
        pdf_review::pdf_with_annotations(self, kind, comments)
    }

    /// Exports a self-contained rendered review PDF with visual highlight overlays,
    /// numbered comment badges, tracked-change tints/strikethroughs, optional native
    /// PDF annotations, and a Typst-typeset summary appendix.
    pub fn pdf_rendered_review(
        &self,
        kind: PdfKind,
        comments: &[PdfComment],
        suggestions: &[PdfSuggestion],
        include_annotations: bool,
    ) -> Result<Vec<u8>, String> {
        pdf_review::pdf_rendered_review(self, kind, comments, suggestions, include_annotations)
    }
}

fn file_id(path: &str) -> Result<FileId, String> {
    let vpath = VirtualPath::new(path).map_err(|e| format!("{path}: {e}"))?;
    Ok(RootedPath::new(VirtualRoot::Project, vpath).intern())
}

enum Entry {
    /// A text file: parsed for `#include` and `#import`, raw for `read()`.
    Text(TextFile),
    Bytes(Bytes),
}

/// The Typst world: the project's files in memory and the fonts loaded so far.
struct ProjectWorld {
    library: LazyHash<Library>,
    book: LazyHash<FontBook>,
    main: FileId,
    files: HashMap<FileId, Entry>,
    fonts: Vec<Option<Font>>,
    faces: Vec<u32>,
    infos: Vec<FontInfo>,
    missing: Mutex<BTreeSet<usize>>,
    packages: HashMap<PackageSpec, HashMap<FileId, Entry>>,
    package_list: Vec<(PackageSpec, Option<ecow::EcoString>)>,
    used_packages: Mutex<BTreeSet<String>>,
    missing_packages: Mutex<BTreeSet<String>>,
    today: Option<Datetime>,
}

impl ProjectWorld {
    fn entry(&self, id: FileId) -> FileResult<&Entry> {
        let rooted = id.get();
        let not_found = || FileError::NotFound(rooted.vpath().get_without_slash().into());
        if let VirtualRoot::Package(spec) = rooted.root() {
            let spec_str = spec.to_string();
            let mut used = self.used_packages.lock().expect("used packages");
            let already_used = used.contains(&spec_str);
            if !already_used && used.len() >= PACKAGES_PER_COMPILE_MAX {
                return Err(FileError::Package(PackageError::Other(Some(
                    format!(
                        "document imports more than {PACKAGES_PER_COMPILE_MAX} packages; \
                         {spec} was not loaded"
                    )
                    .into(),
                ))));
            }
            if let Some(files) = self.packages.get(spec) {
                used.insert(spec_str);
                return files.get(&id).ok_or_else(not_found);
            }
            drop(used);
            self.missing_packages
                .lock()
                .expect("missing packages")
                .insert(spec_str);
            return Err(FileError::Package(PackageError::Other(Some(
                format!(
                    "package {spec} is not available: the server could not find or \
                     download it, or this device has no copy of it while offline"
                )
                .into(),
            ))));
        }
        self.files.get(&id).ok_or_else(not_found)
    }

    /// The byte range of `span` in its file. The same answer as
    /// [`WorldExt::range`], which searches the syntax tree on every call;
    /// this is cheap enough to ask for every glyph of a document.
    fn span_range(&self, span: Span) -> Option<Range<usize>> {
        match span.get() {
            SpanKind::Detached => None,
            SpanKind::Number { id, .. } => match self.entry(id).ok()? {
                Entry::Text(file) => file.span_range(span),
                Entry::Bytes(_) => None,
            },
            SpanKind::Range { range, .. } => Some(range),
        }
    }

    fn problem(&self, diag: &SourceDiagnostic) -> Problem {
        let severity = match diag.severity {
            Severity::Error => "error",
            Severity::Warning => "warning",
        };
        let id = diag.span.id();
        let text = id.and_then(|id| match self.entry(id) {
            Ok(Entry::Text(file)) => Some(file.source().text()),
            _ => None,
        });
        let range = self.range(diag.span);
        let to_utf16 = |byte: usize| text.map(|text| text_layer::byte_to_utf16(text, byte));
        Problem {
            severity,
            message: diag.message.to_string(),
            path: id.map(|id| {
                let rooted = id.get();
                let path = rooted.vpath().get_without_slash();
                match rooted.root() {
                    VirtualRoot::Project => path.to_owned(),
                    VirtualRoot::Package(spec) => format!("{spec}/{path}"),
                }
            }),
            start: range.as_ref().and_then(|r| to_utf16(r.start)),
            end: range.as_ref().and_then(|r| to_utf16(r.end)),
        }
    }
}

impl World for ProjectWorld {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }

    fn book(&self) -> &LazyHash<FontBook> {
        &self.book
    }

    fn main(&self) -> FileId {
        self.main
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        match self.entry(id)? {
            Entry::Text(file) => Ok(file.source().clone()),
            Entry::Bytes(_) => Err(FileError::NotSource),
        }
    }

    fn file(&self, id: FileId) -> FileResult<Bytes> {
        match self.entry(id)? {
            Entry::Text(file) => Ok(file.bytes().clone()),
            Entry::Bytes(bytes) => Ok(bytes.clone()),
        }
    }

    fn font(&self, index: usize) -> Option<Font> {
        let font = self.fonts.get(index)?.clone();
        if font.is_none() {
            self.missing.lock().expect("missing fonts").insert(index);
        }
        font
    }

    fn today(&self, _offset: Option<typst::foundations::Duration>) -> Option<Datetime> {
        self.today
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalogue() -> (Vec<FontEntry>, Vec<&'static [u8]>) {
        let mut entries = Vec::new();
        let mut data = Vec::new();
        for (n, font) in typst_assets::fonts().enumerate() {
            for entry in FontEntry::read(&format!("{n}"), font) {
                entries.push(entry);
                data.push(font);
            }
        }
        (entries, data)
    }

    /// A compiler that loads each font the first time a compile asks for it,
    /// the way the browser worker does.
    struct Host {
        compiler: LiveCompiler,
        data: Vec<&'static [u8]>,
        loaded: usize,
    }

    impl Host {
        fn new() -> Self {
            let (entries, data) = catalogue();
            Self {
                compiler: LiveCompiler::new("main.typ", &entries).unwrap(),
                data,
                loaded: 0,
            }
        }

        fn text(&mut self, path: &str, text: &str) {
            self.compiler
                .write(path, FileContents::Text(text.to_owned()));
        }

        fn compile(&mut self) -> Compiled {
            loop {
                let result = self.compiler.compile();
                if result.missing_fonts.is_empty() {
                    return result;
                }
                for index in result.missing_fonts {
                    self.compiler
                        .add_font(index, self.data[index].to_vec())
                        .unwrap();
                    self.loaded += 1;
                }
            }
        }
    }

    #[test]
    fn fonts_load_only_when_asked_for() {
        let mut host = Host::new();
        host.text("main.typ", "Hello");
        let first = host.compiler.compile();
        assert!(!first.missing_fonts.is_empty());
        assert!(first.missing_fonts.len() < host.data.len());
        assert!(host.compile().ok);
        assert!(host.loaded < host.data.len(), "loaded every font");
        assert!(host.compiler.compile().missing_fonts.is_empty());
    }

    #[test]
    fn unchanged_pages_keep_their_fingerprints() {
        let mut host = Host::new();
        host.text("main.typ", "= One\nfirst\n#pagebreak()\n= Two\nsecond");
        let before = host.compile();
        assert!(before.ok);
        assert_eq!(before.pages.len(), 2);
        host.text(
            "main.typ",
            "= One\nfirst\n#pagebreak()\n= Two\nsecond, edited",
        );
        let after = host.compile();
        assert_eq!(before.pages[0], after.pages[0]);
        assert_ne!(before.pages[1], after.pages[1]);
        let (width, height, pixels) = host.compiler.page_rgba(1, 1.0).unwrap();
        assert_eq!(pixels.len(), (width * height * 4) as usize);
    }

    #[test]
    fn a_failed_compile_keeps_the_last_good_pages() {
        let mut host = Host::new();
        host.text("main.typ", "hello");
        assert!(host.compile().ok);
        host.text("main.typ", "a\n#let x = (");
        let failed = host.compile();
        assert!(!failed.ok);
        assert_eq!(failed.pages.len(), 1);
        let problem = &failed.problems[0];
        assert_eq!(problem.path.as_deref(), Some("main.typ"));
        assert!(problem.start.is_some());
    }

    #[test]
    fn reads_bibliography_and_images_from_written_files() {
        let mut host = Host::new();
        host.text(
            "refs.bib",
            "@book{knuth1984, title={The TeXbook}, author={Knuth, Donald}, year={1984}, publisher={Addison-Wesley}}",
        );
        host.compiler.write(
            "fig.svg",
            FileContents::Bytes(
                br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>"#.to_vec(),
            ),
        );
        host.text(
            "main.typ",
            "#image(\"fig.svg\", width: 2cm)\nSee @knuth1984.\n#bibliography(\"refs.bib\")",
        );
        let result = host.compile();
        assert!(result.ok, "{:?}", result.problems);
        assert!(
            host.compiler
                .pdf(PdfKind::Plain)
                .unwrap()
                .starts_with(b"%PDF")
        );
    }

    #[test]
    fn today_is_what_the_host_set() {
        let mut host = Host::new();
        host.text("main.typ", "#datetime.today().display()");
        assert!(!host.compile().ok);
        host.compiler.set_today(2026, 1, 2);
        assert!(host.compile().ok);
    }

    #[test]
    fn removed_files_are_gone() {
        let mut host = Host::new();
        host.text("part.typ", "part");
        host.text("main.typ", "#include \"part.typ\"");
        assert!(host.compile().ok);
        host.compiler.remove("part.typ");
        assert!(!host.compile().ok);
    }
}

#[cfg(test)]
mod packages_fonts_and_archival_pdf {
    use super::*;

    /// A compiler with every bundled font loaded.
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
        c.set_today(2026, 11, 18);
        c
    }

    #[test]
    fn a_missing_package_is_named_and_a_given_one_is_used() {
        let mut c = compiler();
        c.write(
            "main.typ",
            FileContents::Text("#import \"@preview/shells:0.1.0\": whelk\n#whelk".into()),
        );
        let first = c.compile();
        assert!(!first.ok);
        assert_eq!(first.missing_packages, ["@preview/shells:0.1.0"]);
        assert!(
            first.problems[0].message.contains("@preview/shells:0.1.0"),
            "{:?}",
            first.problems
        );
        c.add_package(
            "@preview/shells:0.1.0",
            vec![
                (
                    "typst.toml".into(),
                    b"[package]\nname = \"shells\"\nversion = \"0.1.0\"\nentrypoint = \"lib.typ\"\n"
                        .to_vec(),
                ),
                ("lib.typ".into(), b"#let whelk = [Whelk]".to_vec()),
            ],
        )
        .unwrap();
        let second = c.compile();
        assert!(second.ok, "{:?}", second.problems);
        assert!(second.missing_packages.is_empty());
        assert!(c.add_package("not a spec", vec![]).is_err());
    }

    #[test]
    fn package_archives_support_transitive_imports() {
        use std::io::Write as _;

        let tar_gz = |files: &[(&str, &[u8])]| {
            let mut tar = tar::Builder::new(Vec::new());
            for (path, data) in files {
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                tar.append_data(&mut header, path, *data).unwrap();
            }
            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            gz.write_all(&tar.into_inner().unwrap()).unwrap();
            gz.finish().unwrap()
        };

        let pkg_a = tar_gz(&[
            (
                "typst.toml",
                b"[package]\nname = \"outer\"\nversion = \"0.1.0\"\nentrypoint = \"lib.typ\"\n",
            ),
            (
                "lib.typ",
                b"#import \"@preview/inner:0.2.0\": pearl\n#let shell = [Outer: #pearl]",
            ),
        ]);
        let pkg_b = tar_gz(&[
            (
                "typst.toml",
                b"[package]\nname = \"inner\"\nversion = \"0.2.0\"\nentrypoint = \"lib.typ\"\n",
            ),
            ("lib.typ", b"#let pearl = [Pearl]"),
        ]);

        let mut c = compiler();
        c.write(
            "main.typ",
            FileContents::Text("#import \"@preview/outer:0.1.0\": shell\n#shell".into()),
        );
        let first = c.compile();
        assert!(!first.ok);
        assert_eq!(first.missing_packages, ["@preview/outer:0.1.0"]);

        c.add_package_archive("@preview/outer:0.1.0", &pkg_a)
            .unwrap();
        let second = c.compile();
        assert!(!second.ok);
        assert_eq!(second.missing_packages, ["@preview/inner:0.2.0"]);

        c.add_package_archive("@preview/inner:0.2.0", &pkg_b)
            .unwrap();
        let third = c.compile();
        assert!(third.ok, "{:?}", third.problems);
        assert!(third.missing_packages.is_empty());
    }

    #[test]
    fn a_font_file_adds_its_faces() {
        let mut c = LiveCompiler::new("main.typ", &[]).unwrap();
        assert_eq!(c.add_font_file(b"not a font".to_vec()), 0);
        let font = typst_assets::fonts().next().unwrap().to_vec();
        assert!(c.add_font_file(font) >= 1);
        c.write("main.typ", FileContents::Text("Periwinkle".into()));
        let result = c.compile();
        assert!(result.ok, "{:?}", result.problems);
        assert!(result.missing_fonts.is_empty());
    }

    #[test]
    fn a_pdf_a_is_dated_by_today_and_repeatable() {
        let mut c = compiler();
        c.write("main.typ", FileContents::Text("= Rock pools".into()));
        assert!(c.compile().ok);
        let a = c.pdf(PdfKind::A2b).unwrap();
        assert_eq!(a, c.pdf(PdfKind::A2b).unwrap());
        let text = String::from_utf8_lossy(&a);
        assert!(text.contains("pdfaid:part"), "no PDF/A identification");
        assert!(text.contains("2026-11-18"), "not dated by today");
        let plain = c.pdf(PdfKind::Plain).unwrap();
        assert!(!String::from_utf8_lossy(&plain).contains("pdfaid:part"));
    }

    #[test]
    fn project_fonts_update_on_replace_and_remove() {
        let mut c = LiveCompiler::new("main.typ", &[]).unwrap();
        let fonts: Vec<Vec<u8>> = typst_assets::fonts().take(2).map(<[u8]>::to_vec).collect();
        let first_family = Font::iter(Bytes::new(fonts[0].clone()))
            .next()
            .unwrap()
            .info()
            .family
            .clone();
        c.write("fonts/custom.ttf", FileContents::Bytes(fonts[0].clone()));
        assert!(c.world.infos.iter().any(|info| info.family == first_family));

        // Replacing the project font drops the old face(s) and loads the new one(s).
        let before_count = c.world.infos.len();
        c.write(
            "fonts/custom.ttf",
            FileContents::Bytes(b"not a font".to_vec()),
        );
        assert_eq!(c.world.infos.len(), 0);
        assert!(before_count >= 1);

        // Adding again and removing drops its faces cleanly.
        c.write("fonts/custom.ttf", FileContents::Bytes(fonts[0].clone()));
        assert!(c.world.infos.iter().any(|info| info.family == first_family));
        c.remove("fonts/custom.ttf");
        assert!(c.world.infos.is_empty());
    }

    #[test]
    fn enforces_64_package_cap_across_repeated_compiles() {
        use std::fmt::Write as _;
        let mut c = compiler();
        let mut source = String::new();
        for i in 0..=PACKAGES_PER_COMPILE_MAX {
            let name = format!("p{i}");
            let spec = format!("@preview/{name}:0.1.0");
            c.add_package(
                &spec,
                vec![
                    (
                        "typst.toml".into(),
                        format!(
                            "[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nentrypoint = \"lib.typ\"\n"
                        )
                        .into_bytes(),
                    ),
                    ("lib.typ".into(), format!("#let v = {i}\n").into_bytes()),
                ],
            )
            .unwrap();
            let _ = writeln!(source, "#import \"{spec}\": v as v{i}");
        }
        source.push_str("ok\n");
        c.write("main.typ", FileContents::Text(source));

        let first = c.compile();
        assert!(!first.ok, "65 packages must fail on compile 1");
        assert_eq!(first.used_packages.len(), PACKAGES_PER_COMPILE_MAX);
        assert!(first.missing_packages.is_empty());

        // A second compile on the same long-lived compiler must still reject package 65.
        let second = c.compile();
        assert!(!second.ok, "65 packages must still fail on compile 2");
        assert_eq!(second.used_packages.len(), PACKAGES_PER_COMPILE_MAX);
    }

    #[test]
    fn set_entry_switches_root_and_clears_cached_layout() {
        let mut c = compiler();
        c.write("main.typ", FileContents::Text("= Main Entry\nHello".into()));
        c.write(
            "alt.typ",
            FileContents::Text("= Alt Entry\n#pagebreak()\nPage two".into()),
        );
        assert_eq!(c.entry(), "main.typ");
        let first = c.compile();
        assert!(first.ok, "{:?}", first.problems);
        assert_eq!(first.pages.len(), 1);

        c.set_entry("alt.typ").unwrap();
        assert_eq!(c.entry(), "alt.typ");
        // Cached layout is cleared until recompile.
        assert!(c.page_text(0).is_empty());
        assert!(c.pdf(PdfKind::Plain).is_err());

        let second = c.compile();
        assert!(second.ok, "{:?}", second.problems);
        assert_eq!(second.pages.len(), 2);
        assert!(c.page_text(0).iter().any(|r| r.text.contains("Alt")));
        assert!(c.set_entry("../escape.typ").is_err());
    }
}
