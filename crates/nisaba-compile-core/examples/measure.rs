//! Measurements of what the preview worker does, not checks. Run them on a
//! release build:
//!
//! ```sh
//! cargo run --release -p nisaba-compile-core --example measure -- [SECTIONS] [ANNOTATIONS]
//! ```
//!
//! The document is one flat file of SECTIONS sections, as most papers are.
//! The annotations are spread evenly over it.

use std::fmt::Write as _;
use std::hint::black_box;
use std::time::{Duration, Instant};

use nisaba_compile_core::{Compiled, FileContents, FontEntry, LiveCompiler, PdfKind};

const WORDS: &[&str] = &[
    "tide", "pool", "water", "rock", "shelter", "algae", "light", "salinity", "oxygen", "wave",
    "exposure", "grazing", "larva", "shell", "surface", "night", "season", "storm", "current",
];

/// A paper of flat markup: headings, prose with emphasis, and inline math.
fn paper(sections: usize) -> String {
    let mut seed = 7usize;
    let mut word = || {
        seed = (seed * 1_103_515_245 + 12_345) % (1 << 31);
        WORDS[(seed >> 8) % WORDS.len()]
    };
    let mut out = String::from("#set page(paper: \"a4\", numbering: \"1\")\n\n");
    for s in 0..sections {
        writeln!(out, "= The {} and the {} {s}\n", word(), word()).unwrap();
        for _ in 0..4 {
            for _ in 0..5 {
                for _ in 0..12 {
                    out += word();
                    out.push(' ');
                }
                write!(out, "*{}* _{}_ $x_1 + {s}$. ", word(), word()).unwrap();
            }
            out += "\n\n";
        }
    }
    out
}

fn compile(compiler: &mut LiveCompiler, data: &[&'static [u8]]) -> Compiled {
    loop {
        let result = compiler.compile();
        if result.missing_fonts.is_empty() {
            assert!(result.ok, "{:?}", result.problems);
            return result;
        }
        for index in result.missing_fonts {
            compiler.add_font(index, data[index].to_vec()).unwrap();
        }
    }
}

fn median<T>(runs: usize, mut f: impl FnMut(usize) -> T) -> Duration {
    let mut times: Vec<_> = (0..runs)
        .map(|i| {
            let started = Instant::now();
            black_box(f(i));
            started.elapsed()
        })
        .collect();
    times.sort();
    times[runs / 2]
}

fn show(what: &str, time: Duration) {
    println!("{what:<34}{:>10.2} ms", time.as_secs_f64() * 1000.0);
}

fn main() {
    let mut args = std::env::args().skip(1).map(|a| a.parse().unwrap());
    let sections: usize = args.next().unwrap_or(40);
    let annotations: usize = args.next().unwrap_or(50);

    let mut entries = Vec::new();
    let mut data = Vec::new();
    for (n, font) in typst_assets::fonts().enumerate() {
        for entry in FontEntry::read(&n.to_string(), font) {
            entries.push(entry);
            data.push(font);
        }
    }
    let mut compiler = LiveCompiler::new("main.typ", &entries).unwrap();
    let text = paper(sections);
    let write = |c: &mut LiveCompiler, text: String| c.write("main.typ", FileContents::Text(text));
    write(&mut compiler, text.clone());

    let started = Instant::now();
    let pages = compile(&mut compiler, &data).pages.len();
    println!(
        "{pages} pages, {} KB, {annotations} annotations",
        text.len() / 1000
    );
    show("first compile", started.elapsed());

    // One more letter each time, in the middle of the document.
    let middle = text[..text.len() / 2].rfind("\n\n").unwrap() + 2;
    show("compile after a keystroke", {
        median(15, |i| {
            let mut edited = text.clone();
            edited.insert_str(middle, &"a".repeat(i + 1));
            write(&mut compiler, edited);
            compile(&mut compiler, &data)
        })
    });
    write(&mut compiler, text.clone());
    compile(&mut compiler, &data);

    show(
        "rasterise a page at 2x",
        median(15, |i| compiler.page_rgba(i % pages, 2.0)),
    );
    show(
        "text of a page",
        median(15, |i| compiler.page_text(i % pages)),
    );
    // The text is ASCII, so bytes and UTF-16 offsets agree.
    let ranges: Vec<_> = (0..annotations)
        .map(|i| {
            let start = middle.min(100) + i * (text.len() - 300) / annotations.max(1);
            (start, start + 60)
        })
        .collect();
    show("place every annotation", {
        median(3, |_| {
            for &(start, end) in &ranges {
                black_box(compiler.range_rects("main.typ", start, end));
            }
        })
    });
    show(
        "source to preview",
        median(5, |_| compiler.preview_at("main.typ", middle)),
    );
    show(
        "preview to source",
        median(5, |i| compiler.source_at(i, 200.0, 300.0)),
    );
    show(
        "select text",
        median(5, |i| {
            compiler.source_range_at(i, 100.0, 200.0, 300.0, 400.0)
        }),
    );
    show("text view", median(3, |_| compiler.reading_blocks()));
    show("pdf", median(3, |_| compiler.pdf(PdfKind::Plain)));
}
