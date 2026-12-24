//! PDF export in a resource-limited child process.
//!
//! A document is a program, and a program can ask for a lot of memory or loop
//! forever. The server therefore never compiles an export inside its own
//! process: it spawns its own binary with the hidden subcommand `__export`,
//! writes the request to stdin and reads the PDF from stdout.
//!
//! On Linux the child caps its address space (`RLIMIT_AS`), CPU time
//! (`RLIMIT_CPU`), core dumps (`RLIMIT_CORE`), and asks the kernel to kill it
//! if the parent exits (`PR_SET_PDEATHSIG`). On every platform the parent
//! enforces the wall-clock deadline, parallel cap, and queue depth.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use nisaba_compile_core::{
    FileContents, FontEntry, LiveCompiler, PdfComment, PdfKind, PdfSuggestion,
};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

use base64::Engine as _;

use crate::api::{ExportMode, Problem};
use crate::config::ExportLimits;
use crate::dates::Date;

/// Everything one export compiles: the entrypoint, files, packages, extra fonts,
/// date, PDF/A flag, and optional review comments/suggestions.
pub struct ExportRequest {
    pub entrypoint: String,
    pub today: Date,
    pub files: Vec<(String, FileContents)>,
    pub packages: Vec<crate::packages::Unpacked>,
    pub fonts: Vec<Arc<Vec<u8>>>,
    pub archival: bool,
    pub annotated: bool,
    pub review: bool,
    pub comments: Vec<PdfComment>,
    pub suggestions: Vec<PdfSuggestion>,
    /// Set by [`Exporter::look`]: the pages to render, from 0.
    pub look: Option<Vec<u32>>,
}

/// What a compile gives besides a PDF: its problems, and pages as pictures.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct Look {
    pub ok: bool,
    /// Warnings too, and errors when it failed.
    pub problems: Vec<Problem>,
    pub page_count: usize,
    /// The page number, from 0, and the page as PNG in base64.
    pub pages: Vec<(u32, String)>,
}

/// The longer side of a rendered page, in pixels: about what a model reads
/// without scaling it down.
const LOOK_PX: f32 = 1568.0;

/// The hidden subcommand that runs one export.
pub const SUBCOMMAND: &str = "__export";

const EXIT_COMPILE: i32 = 2;
const EXIT_SETUP: i32 = 3;
const MAGIC: &[u8; 8] = b"nisaba3\n";
const MAX_STDERR: u64 = 64 * 1024;

/// Why an export produced no PDF.
#[derive(Debug, PartialEq, Eq)]
pub enum ExportError {
    Busy,
    Compile(Vec<Problem>),
    OutOfMemory { limit_mb: u64 },
    OutOfTime { seconds: u64 },
    Stopping,
    Failed(String),
}

impl std::fmt::Display for ExportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy => write!(
                f,
                "the server is busy with other exports; try again in a minute"
            ),
            Self::Compile(problems) => {
                let errors: Vec<_> = problems.iter().filter(|p| p.severity == "error").collect();
                match errors.as_slice() {
                    [] => write!(f, "the document has errors"),
                    [one] => write!(f, "the document has an error: {}", one.message),
                    [first, rest @ ..] => write!(
                        f,
                        "the document has {} errors; the first: {}",
                        rest.len() + 1,
                        first.message
                    ),
                }
            }
            Self::OutOfMemory { limit_mb } => write!(
                f,
                "the export ran out of memory: the document needs more than {limit_mb} MiB"
            ),
            Self::OutOfTime { seconds } => write!(
                f,
                "the export ran out of time: the document took longer than {seconds} seconds"
            ),
            Self::Stopping => write!(f, "the server is stopping; try again in a minute"),
            Self::Failed(message) => write!(f, "the export failed: {message}"),
        }
    }
}

/// Runs exports in child processes within the configured limits.
#[derive(Clone)]
pub struct Exporter {
    exe: Arc<PathBuf>,
    limits: ExportLimits,
    admitted: Arc<tokio::sync::Semaphore>,
    slots: Arc<tokio::sync::Semaphore>,
    stopping: Arc<tokio::sync::watch::Sender<bool>>,
}

impl Exporter {
    #[must_use]
    pub fn new(exe: PathBuf, limits: ExportLimits) -> Self {
        Self {
            exe: Arc::new(exe),
            admitted: Arc::new(tokio::sync::Semaphore::new(
                limits.parallel.saturating_add(limits.queue),
            )),
            slots: Arc::new(tokio::sync::Semaphore::new(limits.parallel)),
            stopping: Arc::new(tokio::sync::watch::Sender::new(false)),
            limits,
        }
    }

    #[must_use]
    pub fn mode(&self) -> ExportMode {
        if *self.stopping.borrow() {
            ExportMode::Off
        } else {
            ExportMode::Ready
        }
    }

    #[must_use]
    pub fn describe(&self) -> String {
        format!(
            "exports are ready: up to {} parallel, {} queued, {} MiB / {} s limit per export",
            self.limits.parallel, self.limits.queue, self.limits.memory_mb, self.limits.seconds
        )
    }

    pub fn stop(&self) {
        self.stopping.send_replace(true);
    }

    #[must_use]
    pub fn this_binary() -> PathBuf {
        if cfg!(target_os = "linux") {
            PathBuf::from("/proc/self/exe")
        } else {
            std::env::current_exe().unwrap_or_else(|_| PathBuf::from("nisaba"))
        }
    }

    /// Compiles without a PDF: says what is wrong and renders `pages`. A
    /// document that does not compile is an answer here, not an error.
    pub async fn look(
        &self,
        mut request: ExportRequest,
        pages: Vec<u32>,
    ) -> Result<Look, ExportError> {
        request.look = Some(pages);
        let out = self.run(request).await?;
        serde_json::from_slice(&out).map_err(|e| ExportError::Failed(e.to_string()))
    }

    pub async fn pdf(&self, request: ExportRequest) -> Result<Vec<u8>, ExportError> {
        self.run(request).await
    }

    async fn run(&self, request: ExportRequest) -> Result<Vec<u8>, ExportError> {
        let mut stopping = self.stopping.subscribe();
        if *stopping.borrow_and_update() {
            return Err(ExportError::Stopping);
        }
        tokio::select! {
            result = self.queue_and_run(&request) => result,
            _ = stopping.changed() => Err(ExportError::Stopping),
        }
    }

    async fn queue_and_run(&self, request: &ExportRequest) -> Result<Vec<u8>, ExportError> {
        let _admitted = Arc::clone(&self.admitted)
            .try_acquire_owned()
            .map_err(|_| ExportError::Busy)?;
        let _slot = Arc::clone(&self.slots)
            .acquire_owned()
            .await
            .map_err(|_| ExportError::Stopping)?;
        self.run_child(&encode(request)).await
    }

    async fn run_child(&self, input: &[u8]) -> Result<Vec<u8>, ExportError> {
        let failed = |e: std::io::Error| ExportError::Failed(e.to_string());
        let child = tokio::process::Command::new(&*self.exe)
            .arg(SUBCOMMAND)
            .arg(self.limits.memory_mb.to_string())
            .arg(self.limits.seconds.to_string())
            .arg(std::process::id().to_string())
            .env_clear()
            .env("MALLOC_ARENA_MAX", "2")
            .env("RAYON_NUM_THREADS", "2")
            .current_dir(std::env::temp_dir())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(failed)?;
        let mut child = Reaped(Some(child));
        let child = child.0.as_mut().expect("just spawned");
        let mut stdin = child.stdin.take().expect("piped stdin");
        let mut stdout = child.stdout.take().expect("piped stdout");
        let mut stderr = child.stderr.take().expect("piped stderr");
        let max_pdf = self.limits.memory_mb.saturating_mul(1 << 20);
        let work = async {
            let write = async {
                let _ = stdin.write_all(input).await;
                drop(stdin);
            };
            let mut pdf = Vec::new();
            let mut errors = Vec::new();
            let mut pdf_pipe = (&mut stdout).take(max_pdf);
            let mut error_pipe = (&mut stderr).take(MAX_STDERR);
            let ((), read_pdf, read_errors) = tokio::join!(
                write,
                pdf_pipe.read_to_end(&mut pdf),
                error_pipe.read_to_end(&mut errors)
            );
            read_pdf?;
            read_errors?;
            let status = child.wait().await?;
            Ok::<_, std::io::Error>((status, pdf, errors))
        };
        let deadline = Duration::from_secs(self.limits.seconds);
        let Ok(finished) = tokio::time::timeout(deadline, work).await else {
            let _ = child.kill().await;
            return Err(ExportError::OutOfTime {
                seconds: self.limits.seconds,
            });
        };
        let (status, pdf, errors) = finished.map_err(failed)?;
        let errors = String::from_utf8_lossy(&errors).trim().to_owned();
        if status.success() {
            return Ok(pdf);
        }
        Err(self.explain(status, errors))
    }

    fn explain(&self, status: std::process::ExitStatus, errors: String) -> ExportError {
        let out_of_memory = ExportError::OutOfMemory {
            limit_mb: self.limits.memory_mb,
        };
        let out_of_time = ExportError::OutOfTime {
            seconds: self.limits.seconds,
        };
        if status.code() == Some(EXIT_COMPILE) {
            let problems = serde_json::from_str(&errors).unwrap_or_else(|_| {
                vec![Problem {
                    severity: "error".into(),
                    message: errors,
                    path: None,
                    start: None,
                    end: None,
                }]
            });
            return ExportError::Compile(problems);
        }
        if errors.contains("memory allocation of") || errors.contains("capacity overflow") {
            return out_of_memory;
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt as _;
            match status.signal() {
                Some(24) => return out_of_time,
                Some(6 | 9) => return out_of_memory,
                _ => {}
            }
        }
        let last = errors.lines().last().unwrap_or("").to_owned();
        ExportError::Failed(format!("{status}: {last}"))
    }
}

struct Reaped(Option<tokio::process::Child>);

impl Drop for Reaped {
    fn drop(&mut self) {
        let Some(mut child) = self.0.take() else {
            return;
        };
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        let _ = child.start_kill();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = child.wait().await;
            });
        }
    }
}

/// The child: `nisaba __export MEMORY_MB SECONDS PARENT_PID`.
#[must_use]
pub fn child_main(args: &[String]) -> i32 {
    use std::io::{Read as _, Write as _};
    let (Some(memory_mb), Some(seconds), Some(parent)) = (
        args.first().and_then(|a| a.parse::<u64>().ok()),
        args.get(1).and_then(|a| a.parse::<u64>().ok()),
        args.get(2).and_then(|a| a.parse::<u32>().ok()),
    ) else {
        eprintln!("usage: nisaba {SUBCOMMAND} MEMORY_MB SECONDS PARENT_PID");
        return EXIT_SETUP;
    };
    if let Err(e) = die_with(parent) {
        eprintln!("cannot tie the export to the server: {e}");
        return EXIT_SETUP;
    }
    if let Err(e) = limit(memory_mb, seconds) {
        eprintln!("cannot set the export limits: {e}");
        return EXIT_SETUP;
    }
    let mut input = Vec::new();
    if let Err(e) = std::io::stdin().read_to_end(&mut input) {
        eprintln!("cannot read the request: {e}");
        return EXIT_SETUP;
    }
    let fonts = match embedded_fonts() {
        Ok(fonts) => fonts,
        Err(e) => {
            eprintln!("{e}");
            return EXIT_SETUP;
        }
    };
    let Some(request) = decode(&input) else {
        eprintln!("the request is malformed");
        return EXIT_SETUP;
    };
    drop(input);
    match compile(fonts, request) {
        Ok(pdf) => {
            let mut out = std::io::stdout().lock();
            if out.write_all(&pdf).and_then(|()| out.flush()).is_err() {
                return EXIT_SETUP;
            }
            0
        }
        Err(problems) => {
            eprintln!(
                "{}",
                serde_json::to_string(&problems).unwrap_or_else(|_| "[]".into())
            );
            EXIT_COMPILE
        }
    }
}

pub fn embedded_fonts() -> Result<(Vec<FontEntry>, Vec<Vec<u8>>), String> {
    let catalogue = crate::web::embedded_fonts();
    let data = catalogue
        .iter()
        .map(|entry| {
            crate::web::embedded_font(&entry.file)
                .map(std::borrow::Cow::into_owned)
                .ok_or_else(|| format!("font {} missing from the build", entry.file))
        })
        .collect::<Result<_, _>>()?;
    Ok((catalogue, data))
}

pub fn compile(
    fonts: (Vec<FontEntry>, Vec<Vec<u8>>),
    request: ExportRequest,
) -> Result<Vec<u8>, Vec<Problem>> {
    let failed = |message: String| {
        vec![Problem {
            severity: "error".into(),
            message,
            path: None,
            start: None,
            end: None,
        }]
    };
    let (catalogue, data) = fonts;
    let entry = if request.entrypoint.is_empty() {
        "main.typ"
    } else {
        request.entrypoint.as_str()
    };
    let mut compiler = LiveCompiler::new(entry, &catalogue).map_err(failed)?;
    for (index, bytes) in data.into_iter().enumerate() {
        compiler.add_font(index, bytes).map_err(failed)?;
    }
    for font in request.fonts {
        compiler.add_font_file(Arc::unwrap_or_clone(font));
    }
    let (year, month, day) = request.today;
    compiler.set_today(year, month, day);
    for (path, contents) in request.files {
        compiler.write(&path, contents);
    }
    for (spec, files) in request.packages {
        compiler.add_package(&spec, files).map_err(failed)?;
    }
    let result = compiler.compile();
    let problems: Vec<Problem> = result
        .problems
        .into_iter()
        .map(|p| Problem {
            severity: p.severity.into(),
            message: p.message,
            path: p.path,
            start: p.start.and_then(|n| u32::try_from(n).ok()),
            end: p.end.and_then(|n| u32::try_from(n).ok()),
        })
        .collect();
    if let Some(pages) = request.look {
        let look = Look {
            ok: result.ok,
            problems,
            page_count: result.pages.len(),
            pages: pages
                .into_iter()
                .filter_map(|n| {
                    let png = compiler.page_png(usize::try_from(n).ok()?, LOOK_PX)?;
                    Some((n, base64::engine::general_purpose::STANDARD.encode(png)))
                })
                .collect(),
        };
        return serde_json::to_vec(&look).map_err(|e| failed(e.to_string()));
    }
    if !result.ok {
        return Err(problems);
    }
    let kind = if request.archival {
        PdfKind::A2b
    } else {
        PdfKind::Plain
    };
    let pdf = if request.review {
        compiler.pdf_rendered_review(
            kind,
            &request.comments,
            &request.suggestions,
            request.annotated,
        )
    } else if request.annotated {
        compiler.pdf_with_annotations(kind, &request.comments)
    } else {
        compiler.pdf(kind)
    };
    pdf.map_err(failed)
}

pub fn compile_here(request: ExportRequest) -> Result<Vec<u8>, Vec<Problem>> {
    compile(
        embedded_fonts().map_err(|e| {
            vec![Problem {
                severity: "error".into(),
                message: e,
                path: None,
                start: None,
                end: None,
            }]
        })?,
        request,
    )
}

#[cfg(target_os = "linux")]
fn limit(memory_mb: u64, seconds: u64) -> Result<(), String> {
    use rustix::process::{Resource, Rlimit, setrlimit};
    let set = |resource, value: u64| {
        setrlimit(
            resource,
            Rlimit {
                current: Some(value),
                maximum: Some(value),
            },
        )
        .map_err(|e| e.to_string())
    };
    set(Resource::As, memory_mb.saturating_mul(1 << 20))?;
    set(Resource::Cpu, seconds.saturating_add(1))?;
    set(Resource::Core, 0)
}

#[cfg(target_os = "linux")]
fn die_with(parent: u32) -> Result<(), String> {
    use rustix::process::{Signal, getppid, set_parent_process_death_signal};
    set_parent_process_death_signal(Some(Signal::KILL)).map_err(|e| e.to_string())?;
    match getppid() {
        Some(p) if p.as_raw_nonzero().get().cast_unsigned() == parent => Ok(()),
        _ => Err("the server already ended".into()),
    }
}

#[cfg(not(target_os = "linux"))]
fn die_with(_parent: u32) -> Result<(), String> {
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn limit(_memory_mb: u64, _seconds: u64) -> Result<(), String> {
    Ok(())
}

fn encode(request: &ExportRequest) -> Vec<u8> {
    fn entry(out: &mut Vec<u8>, kind: u8, parts: &[&[u8]]) {
        out.push(kind);
        for part in parts {
            out.extend_from_slice(&(part.len() as u64).to_le_bytes());
            out.extend_from_slice(part);
        }
    }
    let mut out = MAGIC.to_vec();
    let (year, month, day) = request.today;
    out.extend_from_slice(&year.to_le_bytes());
    let flags = u8::from(request.archival)
        | (u8::from(request.annotated) << 1)
        | (u8::from(request.review) << 2);
    out.extend_from_slice(&[month, day, flags]);
    entry(&mut out, 4, &[request.entrypoint.as_bytes()]);
    for (path, contents) in &request.files {
        match contents {
            FileContents::Text(text) => entry(&mut out, 0, &[path.as_bytes(), text.as_bytes()]),
            FileContents::Bytes(bytes) => entry(&mut out, 1, &[path.as_bytes(), bytes]),
        }
    }
    for font in &request.fonts {
        entry(&mut out, 2, &[font]);
    }
    for (spec, files) in &request.packages {
        for (path, bytes) in files {
            entry(&mut out, 3, &[spec.as_bytes(), path.as_bytes(), bytes]);
        }
    }
    if !request.comments.is_empty()
        && let Ok(json) = serde_json::to_vec(&request.comments)
    {
        entry(&mut out, 5, &[&json]);
    }
    if !request.suggestions.is_empty()
        && let Ok(json) = serde_json::to_vec(&request.suggestions)
    {
        entry(&mut out, 6, &[&json]);
    }
    if let Some(json) = request
        .look
        .as_ref()
        .and_then(|pages| serde_json::to_vec(pages).ok())
    {
        entry(&mut out, 7, &[&json]);
    }
    out
}

fn decode(mut input: &[u8]) -> Option<ExportRequest> {
    fn take<'a>(input: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
        let (head, tail) = input.split_at_checked(n)?;
        *input = tail;
        Some(head)
    }
    fn part<'a>(input: &mut &'a [u8]) -> Option<&'a [u8]> {
        let len = u64::from_le_bytes(take(input, 8)?.try_into().ok()?);
        take(input, usize::try_from(len).ok()?)
    }
    fn text(input: &mut &[u8]) -> Option<String> {
        String::from_utf8(part(input)?.to_vec()).ok()
    }
    if take(&mut input, MAGIC.len())? != MAGIC {
        return None;
    }
    let year = i32::from_le_bytes(take(&mut input, 4)?.try_into().ok()?);
    let rest = take(&mut input, 3)?;
    let flags = rest[2];
    let mut request = ExportRequest {
        entrypoint: "main.typ".into(),
        today: (year, rest[0], rest[1]),
        files: Vec::new(),
        packages: Vec::new(),
        fonts: Vec::new(),
        archival: (flags & 1) != 0,
        annotated: (flags & 2) != 0,
        review: (flags & 4) != 0,
        comments: Vec::new(),
        suggestions: Vec::new(),
        look: None,
    };
    let mut packages: Vec<crate::packages::Unpacked> = Vec::new();
    while !input.is_empty() {
        match take(&mut input, 1)?[0] {
            0 => {
                let path = text(&mut input)?;
                request
                    .files
                    .push((path, FileContents::Text(text(&mut input)?)));
            }
            1 => {
                let path = text(&mut input)?;
                request
                    .files
                    .push((path, FileContents::Bytes(part(&mut input)?.to_vec())));
            }
            2 => request.fonts.push(Arc::new(part(&mut input)?.to_vec())),
            3 => {
                let spec = text(&mut input)?;
                let path = text(&mut input)?;
                let bytes = part(&mut input)?.to_vec();
                match packages.last_mut() {
                    Some((last, files)) if *last == spec => files.push((path, bytes)),
                    _ => packages.push((spec, vec![(path, bytes)])),
                }
            }
            4 => request.entrypoint = text(&mut input)?,
            5 => {
                request.comments = serde_json::from_slice(part(&mut input)?).ok()?;
            }
            6 => {
                request.suggestions = serde_json::from_slice(part(&mut input)?).ok()?;
            }
            7 => {
                request.look = Some(serde_json::from_slice(part(&mut input)?).ok()?);
            }
            _ => return None,
        }
    }
    request.packages = packages;
    Some(request)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_round_trip() {
        let request = ExportRequest {
            entrypoint: "paper.typ".into(),
            today: (2026, 11, 18),
            files: vec![
                ("paper.typ".to_owned(), FileContents::Text("= Hi".into())),
                ("a.png".to_owned(), FileContents::Bytes(vec![0, 1, 2])),
            ],
            packages: vec![(
                "@preview/shells:0.1.0".into(),
                vec![
                    ("typst.toml".into(), b"x".to_vec()),
                    ("lib.typ".into(), b"y".to_vec()),
                ],
            )],
            fonts: vec![Arc::new(vec![9, 9])],
            archival: true,
            annotated: true,
            review: true,
            comments: Vec::new(),
            suggestions: Vec::new(),
            look: None,
        };
        let bytes = encode(&request);
        let back = decode(&bytes).unwrap();
        assert_eq!(back.entrypoint, "paper.typ");
        assert_eq!(back.today, (2026, 11, 18));
        assert!(back.archival && back.annotated && back.review);
        assert_eq!(back.files.len(), 2);
        assert!(matches!(&back.files[0].1, FileContents::Text(t) if t == "= Hi"));
        assert!(matches!(&back.files[1].1, FileContents::Bytes(b) if b == &[0, 1, 2]));
        assert_eq!(back.packages, request.packages);
        assert_eq!(back.fonts, request.fonts);
        assert!(decode(&bytes[..bytes.len() - 1]).is_none());
        assert!(decode(b"other").is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_cancelled_waiter_gives_its_place_back() {
        use futures_util::FutureExt as _;
        let limits = ExportLimits {
            parallel: 1,
            queue: 1,
            ..ExportLimits::default()
        };
        let exporter = Exporter::new("/bin/sleep".into(), limits);
        let request = || {
            exporter.pdf(ExportRequest {
                entrypoint: "main.typ".into(),
                today: (2026, 11, 18),
                files: Vec::new(),
                packages: Vec::new(),
                fonts: Vec::new(),
                archival: false,
                annotated: false,
                review: false,
                comments: Vec::new(),
                suggestions: Vec::new(),
                look: None,
            })
        };
        let mut running = Box::pin(request());
        assert!((&mut running).now_or_never().is_none(), "holds the slot");
        for _ in 0..100 {
            let mut waiter = Box::pin(request());
            assert!((&mut waiter).now_or_never().is_none(), "queued");
        }
        let mut next = Box::pin(request());
        assert_eq!((&mut next).now_or_never(), None, "queued, not refused");
        let mut over = Box::pin(request());
        assert_eq!((&mut over).now_or_never(), Some(Err(ExportError::Busy)));
    }
}
