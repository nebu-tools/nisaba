//! Build step N9: project archive export/import (`.zip`), project `epoch`,
//! pre-import checkpoint snapshots, close code `4409`, and archive safety
//! limits.

mod common;

use std::collections::HashMap;
use std::io::{Cursor, Read as _, Write as _};
use std::time::Duration;

use common::*;
use futures_util::{SinkExt as _, StreamExt as _};
use loro::cursor::Side;
use loro::{ExportMode, LoroDoc, LoroList, LoroMap, LoroText, LoroValue, ValueOrContainer};
use nisaba_compile_core::{FileContents, LiveCompiler, PdfKind};
use nisaba_sync::{Frame, close};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

fn read_zip_map(bytes: &[u8]) -> HashMap<String, Vec<u8>> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).expect("valid zip");
    let mut map = HashMap::new();
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).unwrap();
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).unwrap();
        map.insert(entry.name().unwrap().into_owned(), buf);
    }
    map
}

fn build_zip(entries: &[(&str, &[u8], SimpleFileOptions)]) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    let mut zip = ZipWriter::new(&mut out);
    for (name, data, opts) in entries {
        zip.start_file(*name, *opts).unwrap();
        zip.write_all(data).unwrap();
    }
    zip.finish().unwrap();
    out.into_inner()
}

/// Opens a WebSocket to `/sync/{project}` with an optional `?epoch=` query.
async fn socket_with_epoch(base: &str, cookie: &str, project: &str, epoch: Option<&str>) -> Ws {
    let ws_base = base.replacen("http", "ws", 1);
    let url = match epoch {
        Some(e) => format!("{ws_base}/sync/{project}?epoch={e}"),
        None => format!("{ws_base}/sync/{project}"),
    };
    let mut req = url.into_client_request().unwrap();
    let headers = req.headers_mut();
    headers.insert("origin", base.parse().unwrap());
    headers.insert("cookie", cookie.parse().unwrap());
    let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws
}

async fn read_close_code(ws: &mut Ws) -> Option<u16> {
    let deadline = Duration::from_secs(5);
    tokio::time::timeout(deadline, async {
        while let Some(msg) = ws.next().await {
            if let Ok(Message::Close(frame)) = msg {
                return frame.map(|f| f.code.into());
            }
        }
        None
    })
    .await
    .expect("timed out waiting for close frame")
}

/// Populates a project with a text file citing a reference, an image asset,
/// a CSL-JSON reference, and a comment thread, returning the asset hash.
async fn populate_rich_project(
    client: &reqwest::Client,
    cookie: &str,
    base: &str,
    name: &str,
) -> (String, String, String) {
    let res = client
        .post(format!("{base}/api/projects"))
        .json(&json!({
            "name": name,
            "files": [
                {
                    "path": "main.typ",
                    "text": "= Tide Guide\n\nBarnacles live on coastal rocks @smith2020.\n\n#image(\"figures/dot.png\")\n\n#bibliography(\"refs.bib\")\n"
                },
                {
                    "path": "refs.bib",
                    "text": "@article{smith2020,\n  author = {Smith, Alice},\n  title = {Coastal Barnacles},\n  year = {2020},\n}\n"
                }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let created: Value = res.json().await.unwrap();
    let project_id = created["id"].as_str().unwrap().to_owned();
    let epoch = created["epoch"].as_str().unwrap().to_owned();
    assert!(!epoch.is_empty());

    // Upload a binary PNG asset.
    let asset_res = client
        .post(format!(
            "{base}/api/projects/{project_id}/assets?path=figures/dot.png"
        ))
        .body(DOT.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(asset_res.status(), 201);
    let asset_body: Value = asset_res.json().await.unwrap();
    let hash = asset_body["hash"].as_str().unwrap().to_owned();

    // Connect a sync peer to add a CSL-JSON reference and a comment thread.
    let mut peer = Peer::connect(base, cookie, &project_id, 201).await;
    let before = peer.doc.oplog_vv();

    // Add reference.
    let csl = json!({
        "id": "smith2020",
        "type": "article-journal",
        "title": "Coastal Barnacles",
        "author": [{"family": "Smith", "given": "Alex"}],
        "issued": {"date-parts": [[2020]]}
    });
    peer.doc
        .get_map("references")
        .insert("ref1", csl.to_string())
        .unwrap();

    // Find main.typ file id and attach a comment thread.
    let mut main_id = String::new();
    let mut main_text: Option<LoroText> = None;
    peer.doc.get_map("files").for_each(|id, val| {
        if let ValueOrContainer::Container(loro::Container::Map(entry)) = val
            && let Some(ValueOrContainer::Value(LoroValue::String(p))) = entry.get("path")
            && p.as_str() == "main.typ"
            && let Some(ValueOrContainer::Container(loro::Container::Text(t))) = entry.get("text")
        {
            id.clone_into(&mut main_id);
            main_text = Some(t);
        }
    });
    let main_text = main_text.expect("main.typ text");
    let full = main_text.to_string();
    let start_off = full.find("Barnacles").unwrap();
    let end_off = start_off + "Barnacles".len();
    let start_c = main_text.get_cursor(start_off, Side::Right).unwrap();
    let end_c = main_text.get_cursor(end_off, Side::Left).unwrap();

    let thread = peer
        .doc
        .get_map("threads")
        .insert_container("thread1", LoroMap::new())
        .unwrap();
    thread.insert("file", main_id.as_str()).unwrap();
    thread.insert("start", start_c.encode()).unwrap();
    thread.insert("end", end_c.encode()).unwrap();
    thread.insert("quote", "Barnacles").unwrap();
    thread.insert("resolved", false).unwrap();
    let msgs = thread
        .insert_container("messages", LoroList::new())
        .unwrap();
    let m1 = msgs.push_container(LoroMap::new()).unwrap();
    m1.insert("id", "msg1").unwrap();
    m1.insert("author", "u1").unwrap();
    m1.insert("time", 1_700_000_000_000_i64).unwrap();
    m1.insert("body", "Check species name.").unwrap();
    m1.insert("edited", false).unwrap();

    peer.doc.commit();
    let update = peer.doc.export(ExportMode::updates(&before)).unwrap();
    send(&mut peer.ws, &Frame::Update(update)).await;
    assert!(matches!(peer.recv().await, In::Ack(_)));
    drop(peer.ws.close(None).await);

    (project_id, epoch, hash)
}

#[tokio::test]
async fn export_with_and_without_history_and_standalone_compile() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, cookie) = sign_up(base).await;

    let (project_id, _, _) = populate_rich_project(&owner, &cookie, base, "Tide Guide").await;

    // 1. Export with history (default).
    let res = owner
        .get(format!("{base}/api/projects/{project_id}/archive.zip"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(
        res.headers().get("content-type").unwrap().to_str().unwrap(),
        "application/zip"
    );
    let disp = res
        .headers()
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    assert!(disp.contains("Tide-Guide.zip"), "disposition: {disp}");
    let zip_with_history = res.bytes().await.unwrap();
    let entries = read_zip_map(&zip_with_history);

    assert!(entries.contains_key("nisaba.json"));
    assert!(entries.contains_key("files/main.typ"));
    assert!(entries.contains_key("files/figures/dot.png"));
    assert!(entries.contains_key("references.json"));
    assert!(entries.contains_key("comments.json"));
    assert!(entries.contains_key("history.loro"));

    let manifest: Value = serde_json::from_slice(&entries["nisaba.json"]).unwrap();
    assert_eq!(manifest["version"], 1);
    assert_eq!(manifest["name"], "Tide Guide");
    assert_eq!(manifest["entrypoint"], "main.typ");
    assert!(manifest["exported_at"].as_i64().unwrap() > 0);

    let bib_refs: Value = serde_json::from_slice(&entries["references.json"]).unwrap();
    assert_eq!(bib_refs.as_array().unwrap().len(), 1);
    assert_eq!(bib_refs[0]["id"], "smith2020");

    let comments: Value = serde_json::from_slice(&entries["comments.json"]).unwrap();
    assert_eq!(comments.as_array().unwrap().len(), 1);
    assert_eq!(comments[0]["file_path"], "main.typ");
    assert_eq!(comments[0]["quote"], "Barnacles");
    assert_eq!(comments[0]["start_line"], 3);
    assert_eq!(comments[0]["start_col"], 1);
    assert_eq!(comments[0]["messages"][0]["body"], "Check species name.");

    // Verify standalone compilation of `files/` with LiveCompiler (no Nisaba).
    let (font_entries, font_files) = nisaba_server::export::embedded_fonts().unwrap();
    let mut compiler = LiveCompiler::new("main.typ", &font_entries).unwrap();
    for (idx, data) in font_files.into_iter().enumerate() {
        compiler.add_font(idx, data).unwrap();
    }
    for (path, bytes) in &entries {
        let Some(rel) = path.strip_prefix("files/") else {
            continue;
        };
        let is_text = std::path::Path::new(rel).extension().is_some_and(|ext| {
            ext.eq_ignore_ascii_case("typ")
                || ext.eq_ignore_ascii_case("yml")
                || ext.eq_ignore_ascii_case("bib")
        });
        if is_text {
            compiler.write(
                rel,
                FileContents::Text(String::from_utf8(bytes.clone()).unwrap()),
            );
        } else {
            compiler.write(rel, FileContents::Bytes(bytes.clone()));
        }
    }
    let output = compiler.compile();
    assert!(
        output.problems.is_empty(),
        "standalone compile had problems: {:?}",
        output.problems
    );
    let pdf = compiler.pdf(PdfKind::Plain).expect("standalone PDF");
    assert!(pdf.starts_with(b"%PDF-"));

    // 2. Export without history (?history=false).
    let res = owner
        .get(format!(
            "{base}/api/projects/{project_id}/archive.zip?history=false"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let zip_no_history = res.bytes().await.unwrap();
    let entries_no_hist = read_zip_map(&zip_no_history);
    assert!(!entries_no_hist.contains_key("history.loro"));
    assert!(entries_no_hist.contains_key("nisaba.json"));
    assert!(entries_no_hist.contains_key("files/main.typ"));
    assert!(entries_no_hist.contains_key("files/figures/dot.png"));
    assert!(entries_no_hist.contains_key("references.json"));
    assert!(entries_no_hist.contains_key("comments.json"));
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "tests both history and files-only round-trips"
)]
async fn round_trip_import_with_and_without_history() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, cookie) = sign_up(base).await;

    let (orig_id, _, asset_hash) = populate_rich_project(&owner, &cookie, base, "Tide Guide").await;

    // 1. Round-trip WITH history and name override.
    let zip_with = owner
        .get(format!("{base}/api/projects/{orig_id}/archive.zip"))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let res = owner
        .post(format!(
            "{base}/api/projects/import?name=Imported%20With%20History"
        ))
        .body(zip_with.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let cloned: Value = res.json().await.unwrap();
    assert_eq!(cloned["name"], "Imported With History");
    let cloned_id = cloned["id"].as_str().unwrap().to_owned();
    assert!(!cloned["epoch"].as_str().unwrap().is_empty());

    // Asset is accessible in the imported project.
    let asset_res = owner
        .get(format!(
            "{base}/api/projects/{cloned_id}/assets/{asset_hash}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(asset_res.status(), 200);
    assert_eq!(asset_res.bytes().await.unwrap().as_ref(), DOT);

    // Sync peer sees files, references, and comments.
    let peer = Peer::connect(base, &cookie, &cloned_id, 202).await;
    assert_eq!(peer.doc.get_map("references").len(), 1);
    assert_eq!(peer.doc.get_map("threads").len(), 1);
    drop(peer);

    // 2. Round-trip WITHOUT history (files-only reconstruction).
    let zip_without = owner
        .get(format!(
            "{base}/api/projects/{orig_id}/archive.zip?history=false"
        ))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(zip_without.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let rebuilt: Value = res.json().await.unwrap();
    assert_eq!(rebuilt["name"], "Tide Guide");
    let rebuilt_id = rebuilt["id"].as_str().unwrap().to_owned();

    // Generated `references.yml` should not be duplicated as a manual file.
    let files: Value = owner
        .get(format!("{base}/api/projects/{rebuilt_id}/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let paths: Vec<&str> = files
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert!(paths.contains(&"main.typ"), "{paths:?}");
    assert!(paths.contains(&"figures/dot.png"), "{paths:?}");
    assert!(
        !paths.contains(&"references.yml"),
        "synthesized references.yml should not become a duplicate file: {paths:?}"
    );

    // Asset, reference, and comment thread are all reconstructed.
    let asset_res = owner
        .get(format!(
            "{base}/api/projects/{rebuilt_id}/assets/{asset_hash}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(asset_res.status(), 200);

    let peer2 = Peer::connect(base, &cookie, &rebuilt_id, 203).await;
    assert_eq!(peer2.doc.get_map("references").len(), 1);
    assert_eq!(peer2.doc.get_map("threads").len(), 1);
    // Verify reconstructed comment thread has non-empty cursors.
    let mut found_thread = false;
    peer2.doc.get_map("threads").for_each(|_, val| {
        if let ValueOrContainer::Container(loro::Container::Map(t)) = val {
            found_thread = true;
            assert!(matches!(
                t.get("quote"),
                Some(ValueOrContainer::Value(LoroValue::String(q))) if q.as_str() == "Barnacles"
            ));
            if let Some(ValueOrContainer::Value(LoroValue::Binary(s))) = t.get("start") {
                assert!(!s.is_empty());
            } else {
                panic!("missing start cursor");
            }
        }
    });
    assert!(found_thread);
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "full replace-import lifecycle test")]
async fn replace_existing_project_import_checkpoint_epoch_and_4409() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, owner_cookie) = sign_up(base).await;

    // Create an editor account.
    let res = owner
        .post(format!("{base}/api/admin/users"))
        .json(&json!({"email": "editor@example.org", "name": "Ed", "password": PASSWORD}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let (editor, editor_cookie) = log_in_as(base, "editor@example.org").await;

    let (project_id, old_epoch, old_asset_hash) =
        populate_rich_project(&owner, &owner_cookie, base, "Original Project").await;
    let res = owner
        .post(format!("{base}/api/projects/{project_id}/members"))
        .json(&json!({"email": "editor@example.org", "role": "editor"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);

    // Create a manual checkpoint BEFORE the archive replacement.
    let cp_res = owner
        .post(format!("{base}/api/projects/{project_id}/checkpoints"))
        .json(&json!({"name": "Pre-import manual"}))
        .send()
        .await
        .unwrap();
    assert_eq!(cp_res.status(), 201);
    let manual_cp_id = cp_res.json::<Value>().await.unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Build a second project and export it as our replacement archive.
    let replacement_src = project_with(
        &owner,
        base,
        json!([{"path": "main.typ", "text": "= Brand New Document\n\nReplaced via archive.\n"}]),
    )
    .await;
    let replacement_zip = owner
        .get(format!("{base}/api/projects/{replacement_src}/archive.zip"))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();

    // Non-owner (editor) cannot replace-import (403).
    let res = editor
        .post(format!("{base}/api/projects/{project_id}/import"))
        .body(replacement_zip.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);

    // Connect a live editor sync socket with the current epoch.
    let mut live_ws = socket_with_epoch(base, &editor_cookie, &project_id, Some(&old_epoch)).await;
    live_ws
        .send(Message::Binary(
            Frame::Hello {
                protocol: nisaba_sync::PROTOCOL_VERSION,
                version: Vec::new(),
            }
            .encode()
            .into(),
        ))
        .await
        .unwrap();
    // Read Welcome frame so socket is active in the room.
    let welcome = live_ws.next().await.unwrap().unwrap();
    assert!(matches!(welcome, Message::Binary(_)));

    // Owner replaces the project document with the archive.
    let res = owner
        .post(format!("{base}/api/projects/{project_id}/import"))
        .body(replacement_zip.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let updated: Value = res.json().await.unwrap();
    let new_epoch = updated["epoch"].as_str().unwrap().to_owned();
    assert_ne!(new_epoch, old_epoch, "epoch must change on replace import");

    // 1. Live connected socket immediately receives close code 4409.
    assert_eq!(read_close_code(&mut live_ws).await, Some(close::REPLACED));

    // 2. Reconnecting client presenting the old epoch receives close code 4409.
    let mut stale_ws = socket_with_epoch(base, &editor_cookie, &project_id, Some(&old_epoch)).await;
    assert_eq!(read_close_code(&mut stale_ws).await, Some(close::REPLACED));

    // 3. Fresh client presenting the new epoch syncs cleanly and sees the new document.
    let mut fresh_ws = socket_with_epoch(base, &editor_cookie, &project_id, Some(&new_epoch)).await;
    fresh_ws
        .send(Message::Binary(
            Frame::Hello {
                protocol: nisaba_sync::PROTOCOL_VERSION,
                version: Vec::new(),
            }
            .encode()
            .into(),
        ))
        .await
        .unwrap();
    let msg = fresh_ws.next().await.unwrap().unwrap();
    assert!(matches!(msg, Message::Binary(_)));
    drop(fresh_ws.close(None).await);

    // Verify new files are live.
    let files: Value = owner
        .get(format!("{base}/api/projects/{project_id}/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        files[0]["text"]
            .as_str()
            .unwrap()
            .contains("Brand New Document")
    );

    // 4. Both the automatic `import` checkpoint AND the earlier manual checkpoint
    //    are listed, inspectable, diffable against the new document, and restorable.
    let cps: Value = owner
        .get(format!("{base}/api/projects/{project_id}/checkpoints"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cps = cps.as_array().unwrap();
    assert!(cps.len() >= 2, "{cps:?}");
    let import_cp = cps
        .iter()
        .find(|c| c["kind"] == "import")
        .expect("import checkpoint");
    assert_eq!(import_cp["name"], "Before archive import");
    let import_cp_id = import_cp["id"].as_str().unwrap().to_owned();

    for cp_id in [&import_cp_id, &manual_cp_id] {
        let detail: Value = owner
            .get(format!(
                "{base}/api/projects/{project_id}/checkpoints/{cp_id}"
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let cp_main = detail["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["path"] == "main.typ")
            .expect("pre-import main.typ");
        assert!(cp_main["text"].as_str().unwrap().contains("Tide Guide"));
        let diff_main = detail["diffs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["path"] == "main.typ")
            .expect("diff for main.typ");
        assert_eq!(diff_main["status"], "modified");
        assert!(
            diff_main["current_text"]
                .as_str()
                .unwrap()
                .contains("Brand New Document")
        );
    }

    // 5. Restore the pre-import checkpoint: original text AND asset return cleanly!
    let restore_res = owner
        .post(format!(
            "{base}/api/projects/{project_id}/checkpoints/{import_cp_id}/restore"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(restore_res.status(), 200);

    let restored_files: Value = owner
        .get(format!("{base}/api/projects/{project_id}/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let main_after = restored_files
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "main.typ")
        .unwrap();
    assert!(main_after["text"].as_str().unwrap().contains("Tide Guide"));

    // Pre-import asset is still accessible after restore!
    let asset_res = owner
        .get(format!(
            "{base}/api/projects/{project_id}/assets/{old_asset_hash}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(asset_res.status(), 200);
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "tests every archive safety rule")]
async fn archive_safety_limits_and_malformed_inputs() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, _) = sign_up(base).await;

    let def = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let valid_manifest = br#"{"version":1,"name":"Test","entrypoint":"main.typ","exported_at":1}"#;

    // 1. Corrupt / non-ZIP bytes -> 400.
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(b"not a zip file".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // 2. Missing nisaba.json -> 400.
    let no_manifest = build_zip(&[("files/main.typ", b"= Hi", def)]);
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(no_manifest)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // 3. Unsupported version -> 400.
    let bad_ver = build_zip(&[(
        "nisaba.json",
        br#"{"version":2,"name":"Test","entrypoint":"main.typ","exported_at":1}"#,
        def,
    )]);
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(bad_ver)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // 4. Zip bomb (>100:1 compression ratio: 2 MiB of zeros compresses to ~2 KiB) -> 400.
    let zeros = vec![0u8; 2 << 20];
    let bomb = build_zip(&[
        ("nisaba.json", valid_manifest, def),
        ("files/bomb.txt", &zeros, def),
    ]);
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(bomb)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    let body: Value = res.json().await.unwrap();
    assert!(
        body["message"].as_str().unwrap().contains("ratio"),
        "expected ratio error, got: {body}"
    );

    // 5. Path traversal (`../evil.typ`) -> 400.
    let traversal = build_zip(&[
        ("nisaba.json", valid_manifest, def),
        ("../evil.typ", b"= Evil", def),
    ]);
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(traversal)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // 6. Absolute path (`/etc/passwd`) -> 400.
    let abs = build_zip(&[
        ("nisaba.json", valid_manifest, def),
        ("/etc/passwd", b"root:x:0:0", def),
    ]);
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(abs)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // 7. Duplicate normalized path -> 400.
    // ZipWriter refuses duplicate names directly, so write a distinct name of
    // equal length and patch it in the local header + central directory.
    let mut dup = build_zip(&[
        ("nisaba.json", valid_manifest, def),
        ("files/main.typ", b"one", def),
        ("files/main.tyq", b"two", def),
    ]);
    for win in 0..dup.len().saturating_sub(8) {
        if &dup[win..win + 8] == b"main.tyq" {
            dup[win..win + 8].copy_from_slice(b"main.typ");
        }
    }
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(dup)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // 8. Symlink entry (unix mode S_IFLNK) -> 400.
    let symlink_zip = {
        let mut out = Cursor::new(Vec::new());
        let mut zip = ZipWriter::new(&mut out);
        zip.start_file("nisaba.json", def).unwrap();
        zip.write_all(valid_manifest).unwrap();
        zip.add_symlink("files/link.typ", "/etc/passwd", stored)
            .unwrap();
        zip.finish().unwrap();
        out.into_inner()
    };
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(symlink_zip)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    let body: Value = res.json().await.unwrap();
    assert!(
        body["message"].as_str().unwrap().contains("symbolic link"),
        "expected symlink error, got: {body}"
    );

    // 9. Too many entries (>10,000) -> 400.
    let too_many = {
        let mut out = Cursor::new(Vec::new());
        let mut zip = ZipWriter::new(&mut out);
        zip.start_file("nisaba.json", stored).unwrap();
        zip.write_all(valid_manifest).unwrap();
        for i in 0..10_005 {
            zip.start_file(format!("files/f{i}.txt"), stored).unwrap();
        }
        zip.finish().unwrap();
        out.into_inner()
    };
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(too_many)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    let body: Value = res.json().await.unwrap();
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .contains("too many entries"),
        "expected entry limit error, got: {body}"
    );

    // 10. history.loro referencing a missing or mismatched asset hash -> 400.
    let doc = LoroDoc::new();
    let entry = doc
        .get_map("files")
        .insert_container("f1", LoroMap::new())
        .unwrap();
    entry.insert("path", "figures/img.png").unwrap();
    entry
        .insert(
            "hash",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        )
        .unwrap();
    doc.commit();
    let snap = doc.export(ExportMode::Snapshot).unwrap();

    // Missing asset file.
    let missing_asset = build_zip(&[
        ("nisaba.json", valid_manifest, def),
        ("history.loro", &snap, def),
    ]);
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(missing_asset)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // Mismatched asset bytes.
    let wrong_asset = build_zip(&[
        ("nisaba.json", valid_manifest, def),
        ("history.loro", &snap, def),
        ("files/figures/img.png", b"wrong bytes", def),
    ]);
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(wrong_asset)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);

    // 11. Request body > 64 MiB -> 413 PayloadTooLarge.
    let huge = vec![0u8; (64 << 20) + 1];
    let res = owner
        .post(format!("{base}/api/projects/import"))
        .body(huge)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 413);
}

#[tokio::test]
async fn repetitive_text_file_round_trips_with_and_without_history() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, _) = sign_up(base).await;

    let repeated = "a".repeat(100 * 1024);
    let project_id = project_with(
        &owner,
        base,
        json!([
            {"path": "main.typ", "text": "= Repetitive\n"},
            {"path": "repeated.txt", "text": repeated},
        ]),
    )
    .await;

    for query in ["?history=true", "?history=false"] {
        let zip_bytes = owner
            .get(format!(
                "{base}/api/projects/{project_id}/archive.zip{query}"
            ))
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();

        let res = owner
            .post(format!("{base}/api/projects/import"))
            .body(zip_bytes.to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            201,
            "import failed for {query}: {}",
            res.text().await.unwrap_or_default()
        );
        let imported: Value = res.json().await.unwrap();
        let imported_id = imported["id"].as_str().unwrap();

        let files: Value = owner
            .get(format!("{base}/api/projects/{imported_id}/files"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let rep = files
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["path"] == "repeated.txt")
            .expect("repeated.txt");
        assert_eq!(rep["text"].as_str().unwrap().len(), 100 * 1024);
        assert_eq!(rep["text"].as_str().unwrap(), repeated);
    }
}
