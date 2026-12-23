//! End-to-end tests for revocable share links, guest authorization, immediate
//! `4004` WebSocket revocation, configurable entrypoints, materialized workspace
//! directories, and external disk reconciliation preserving comment anchors.

#![allow(clippy::too_many_lines)]

mod common;

use common::*;
use loro::cursor::Side;
use loro::{LoroList, LoroMap, ValueOrContainer};
use serde_json::{Value, json};

#[tokio::test]
async fn share_links_grant_scoped_guest_access_and_revoke_live_sockets_with_4004() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;

    let (owner, owner_cookie) = sign_up(base).await;
    let project_a = new_project(&owner, base).await;
    let project_b = new_project(&owner, base).await;
    let dot_hash = upload_dot(&owner, base, &project_a).await;

    // Owner creates a commenter share link.
    let res = owner
        .post(format!("{base}/api/projects/{project_a}/share-links"))
        .json(&json!({"role": "commenter", "label": "Peer review"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201, "{}", res.text().await.unwrap());
    let link: Value = res.json().await.unwrap();
    let link_id = link["id"].as_str().unwrap().to_owned();
    let token = link["token"].as_str().unwrap().to_owned();

    // Anonymous visitor inspects public link info.
    let guest = browser(base);
    let info: Value = guest
        .get(format!("{base}/api/share/{token}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["project_id"], project_a);
    assert_eq!(info["role"], "commenter");
    assert_eq!(info["label"], "Peer review");

    // Join as guest.
    let join_res = guest
        .post(format!("{base}/api/share/{token}/join"))
        .json(&json!({"name": "Dr. Coral"}))
        .send()
        .await
        .unwrap();
    assert_eq!(join_res.status(), 200);
    let guest_cookie = cookie_of(&join_res);
    let joined: Value = join_res.json().await.unwrap();
    assert_eq!(joined["project_id"], project_a);
    assert_eq!(joined["role"], "commenter");
    assert_eq!(joined["name"], "Dr. Coral");

    // Session endpoint reports guest state.
    let sess: Value = guest
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(sess["user"].is_null());
    assert_eq!(sess["guest"]["name"], "Dr. Coral");
    assert_eq!(sess["guest"]["project_id"], project_a);

    // Owner sees registered user emails; guest sees empty email strings and no server disk paths.
    let members: Vec<Value> = owner
        .get(format!("{base}/api/projects/{project_a}/members"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        members
            .iter()
            .any(|m| m["is_guest"] == false && !m["email"].as_str().unwrap().is_empty())
    );
    assert!(members.iter().any(|m| {
        m["is_guest"] == true && m["name"] == "Dr. Coral" && m["share_link_label"] == "Peer review"
    }));

    // Guest can read allowed project resources with private fields redacted.
    let guest_proj: Value = guest
        .get(format!("{base}/api/projects/{project_a}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        guest_proj["disk_path"].is_null(),
        "guest must not see disk_path: {guest_proj}"
    );
    assert!(
        guest_proj["disk_status"].is_null(),
        "guest must not see disk_status: {guest_proj}"
    );
    assert_eq!(
        guest
            .get(format!("{base}/api/projects/{project_a}/files"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        guest
            .get(format!("{base}/api/projects/{project_a}/assets/{dot_hash}"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let guest_members: Vec<Value> = guest
        .get(format!("{base}/api/projects/{project_a}/members"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!guest_members.is_empty());
    for m in &guest_members {
        assert_eq!(
            m["email"], "",
            "guest must not see member login emails: {m}"
        );
    }
    assert_eq!(
        guest
            .get(format!("{base}/api/projects/{project_a}/export.pdf"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    // Guest CANNOT access other projects, create/delete/rename, manage share links/members, or reconcile disk.
    for (method, path) in [
        ("GET", format!("/api/projects/{project_b}")),
        ("GET", format!("/api/projects/{project_b}/files")),
        ("POST", "/api/projects".to_owned()),
        ("PATCH", format!("/api/projects/{project_a}")),
        ("DELETE", format!("/api/projects/{project_a}")),
        ("GET", format!("/api/projects/{project_a}/share-links")),
        ("POST", format!("/api/projects/{project_a}/share-links")),
        ("GET", format!("/api/projects/{project_a}/disk/status")),
        ("POST", format!("/api/projects/{project_a}/disk/reconcile")),
    ] {
        let req = guest.request(
            reqwest::Method::from_bytes(method.as_bytes()).unwrap(),
            format!("{base}{path}"),
        );
        let status = req.send().await.unwrap().status();
        assert!(
            matches!(status.as_u16(), 400 | 401 | 403 | 404),
            "{method} {path} unexpectedly returned {status}"
        );
    }

    // Commenter guest cannot upload assets.
    assert_eq!(
        guest
            .post(format!("{base}/api/projects/{project_a}/assets?path=x.png"))
            .body(DOT)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    // Connect guest WebSocket AND owner WebSocket.
    let mut owner_peer = Peer::connect(base, &owner_cookie, &project_a, 10).await;
    let mut guest_peer = Peer::connect(base, &guest_cookie, &project_a, 11).await;

    // Guest adds a comment authored as `guest:<id>`; owner sees it.
    let guest_author = format!("guest:{}", joined["guest_id"].as_str().unwrap());
    let (file_id, _) = guest_peer.entry("main.typ");
    let text = guest_peer.main_text();
    let start_c = text.get_cursor(0, Side::Right).unwrap().encode();
    let end_c = text.get_cursor(5, Side::Left).unwrap().encode();
    let thread = guest_peer
        .doc
        .get_map("threads")
        .insert_container("t-guest", LoroMap::new())
        .unwrap();
    thread.insert("file", file_id.as_str()).unwrap();
    thread.insert("start", start_c).unwrap();
    thread.insert("end", end_c).unwrap();
    thread.insert("quote", "= Tid").unwrap();
    thread.insert("resolved", false).unwrap();
    let msgs = thread
        .insert_container("messages", LoroList::new())
        .unwrap();
    let msg = msgs.insert_container(0, LoroMap::new()).unwrap();
    msg.insert("id", "m1").unwrap();
    msg.insert("author", guest_author.as_str()).unwrap();
    msg.insert("time", 1_700_000_000_000_i64).unwrap();
    msg.insert("body", "Nice opening!").unwrap();
    guest_peer.push_saved().await;
    owner_peer.recv().await;

    // Owner revokes the share link -> guest WebSocket closes immediately with 4004!
    let revoke = owner
        .delete(format!(
            "{base}/api/projects/{project_a}/share-links/{link_id}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(revoke.status(), 204);
    assert_eq!(closed_with(&mut guest_peer.ws).await, 4004);

    // Public info is now 404.
    assert_eq!(
        browser(base)
            .get(format!("{base}/api/share/{token}"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    // Guest's existing comment remains in the Loro document and shows in `open_comments`.
    let proj_after: Value = owner
        .get(format!("{base}/api/projects/{project_a}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(proj_after["open_comments"], 1);
}

#[tokio::test]
async fn custom_entrypoint_materialization_and_disk_reconcile_preserve_comment_anchors() {
    let dir = tempfile::tempdir().unwrap();
    let papers_root = tempfile::tempdir().unwrap();
    let linked_dir = papers_root.path().join("my-paper");
    std::fs::create_dir_all(&linked_dir).unwrap();

    let server = Server::start_with(
        dir.path(),
        &["--projects-root", papers_root.path().to_str().unwrap()],
    );
    let base = &server.base;
    let (client, cookie) = sign_up(base).await;

    // Create a multi-file project with custom entrypoint and linked disk_path.
    let res = client
        .post(format!("{base}/api/projects"))
        .json(&json!({
            "name": "Linked Paper",
            "entrypoint": "paper.typ",
            "disk_path": "my-paper",
            "files": [
                {"path": "paper.typ", "text": "= Intro\n\nFirst line.\nTarget anchor sentence.\nLast line.\n"},
                {"path": "refs.bib", "text": "@book{knuth, title={TeXbook}, author={Knuth}, year={1984}}\n"}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201, "{}", res.text().await.unwrap());
    let created: Value = res.json().await.unwrap();
    let project_id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(created["entrypoint"], "paper.typ");
    assert!(created["disk_path"].as_str().unwrap().ends_with("my-paper"));

    // Files are materialized immediately on disk.
    let paper_file = linked_dir.join("paper.typ");
    assert!(paper_file.is_file());
    assert!(linked_dir.join("refs.bib").is_file());

    // Export compiles using the configured entrypoint `paper.typ`.
    let pdf_res = client
        .get(format!("{base}/api/projects/{project_id}/export.pdf"))
        .send()
        .await
        .unwrap();
    assert_eq!(pdf_res.status(), 200);
    assert!(pdf_res.bytes().await.unwrap().starts_with(b"%PDF"));

    // Add a comment anchored to "Target anchor sentence.".
    let mut peer = Peer::connect(base, &cookie, &project_id, 42).await;
    let (fid, entry) = peer.entry("paper.typ");
    let Some(ValueOrContainer::Container(loro::Container::Text(text))) = entry.get("text") else {
        panic!("missing text");
    };
    let original = text.to_string();
    let needle = "Target anchor sentence.";
    let start_idx = original[..original.find(needle).unwrap()].chars().count();
    let end_idx = start_idx + needle.chars().count();
    let start_c = text.get_cursor(start_idx, Side::Right).unwrap().encode();
    let end_c = text.get_cursor(end_idx, Side::Left).unwrap().encode();
    let thread = peer
        .doc
        .get_map("threads")
        .insert_container("t1", LoroMap::new())
        .unwrap();
    thread.insert("file", fid.as_str()).unwrap();
    thread.insert("start", start_c).unwrap();
    thread.insert("end", end_c).unwrap();
    thread.insert("quote", needle).unwrap();
    thread.insert("resolved", false).unwrap();
    peer.push_saved().await;

    // External edit on disk inserts lines before the anchored sentence and adds a new file.
    std::fs::write(
        &paper_file,
        "= Intro\n\nAdded preface.\nExtra line.\nFirst line.\nTarget anchor sentence.\nLast line.\n",
    )
    .unwrap();
    std::fs::write(linked_dir.join("appendix.typ"), "== Appendix\n").unwrap();

    let status: Value = client
        .get(format!("{base}/api/projects/{project_id}/disk/status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["linked"], true);
    assert_eq!(status["in_sync"], false);
    let changes = status["changes"].as_array().unwrap();
    assert!(
        changes
            .iter()
            .any(|c| c["path"] == "paper.typ" && c["status"] == "modified_on_disk")
    );
    assert!(
        changes
            .iter()
            .any(|c| c["path"] == "appendix.typ" && c["status"] == "added_on_disk")
    );

    // Reconcile using disk changes.
    let reconcile: Value = client
        .post(format!("{base}/api/projects/{project_id}/disk/reconcile"))
        .json(&json!({
            "resolutions": [
                {"path": "paper.typ", "action": "use_disk"},
                {"path": "appendix.typ", "action": "use_disk"}
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reconcile["applied"], 2);
    assert!(reconcile["checkpoint_id"].is_string());

    // Wait for remote update on peer and verify comment cursor stayed anchored to the exact sentence!
    let mut synced = false;
    for _ in 0..20 {
        peer.recv().await;
        if peer.entry("paper.typ").1.get("text").is_some_and(|v| {
            matches!(v, ValueOrContainer::Container(loro::Container::Text(t)) if t.to_string().contains("Added preface."))
        }) {
            synced = true;
            break;
        }
    }
    assert!(synced);
    let (_, entry_after) = peer.entry("paper.typ");
    let Some(ValueOrContainer::Container(loro::Container::Text(text_after))) =
        entry_after.get("text")
    else {
        panic!("missing text");
    };
    let s_bytes = match thread.get("start") {
        Some(ValueOrContainer::Value(loro::LoroValue::Binary(b))) => b.to_vec(),
        _ => panic!("missing start cursor"),
    };
    let e_bytes = match thread.get("end") {
        Some(ValueOrContainer::Value(loro::LoroValue::Binary(b))) => b.to_vec(),
        _ => panic!("missing end cursor"),
    };
    let s_pos = peer
        .doc
        .get_cursor_pos(&loro::cursor::Cursor::decode(&s_bytes).unwrap())
        .unwrap()
        .current
        .pos;
    let e_pos = peer
        .doc
        .get_cursor_pos(&loro::cursor::Cursor::decode(&e_bytes).unwrap())
        .unwrap()
        .current
        .pos;
    let resolved: String = text_after
        .to_string()
        .chars()
        .skip(s_pos)
        .take(e_pos - s_pos)
        .collect();
    assert_eq!(
        resolved, needle,
        "comment cursor drifted after disk reconcile"
    );

    // Disk is now back in sync.
    let status_after: Value = client
        .get(format!("{base}/api/projects/{project_id}/disk/status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status_after["in_sync"], true);
}

#[cfg(unix)]
#[tokio::test]
async fn symlink_inside_linked_dir_is_rejected_on_reconcile_and_materialize() {
    use std::os::unix::fs::symlink;

    let dir = tempfile::tempdir().unwrap();
    let papers_root = tempfile::tempdir().unwrap();
    let outside_dir = tempfile::tempdir().unwrap();
    let linked_dir = papers_root.path().join("sym-paper");
    std::fs::create_dir_all(&linked_dir).unwrap();
    let secret_file = outside_dir.path().join("secret.txt");
    std::fs::write(&secret_file, "do-not-leak-or-overwrite").unwrap();

    let server = Server::start_with(
        dir.path(),
        &["--projects-root", papers_root.path().to_str().unwrap()],
    );
    let base = &server.base;
    let (client, _cookie) = sign_up(base).await;

    let res = client
        .post(format!("{base}/api/projects"))
        .json(&json!({
            "name": "Sym Paper",
            "disk_path": "sym-paper",
            "files": [
                {"path": "main.typ", "text": "= Safe\n"}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201, "{}", res.text().await.unwrap());
    let created: Value = res.json().await.unwrap();
    let project_id = created["id"].as_str().unwrap().to_owned();

    // Place a symlink inside the linked directory pointing outside projects_root.
    let evil_link = linked_dir.join("evil.typ");
    symlink(&secret_file, &evil_link).unwrap();

    // use_disk reconcile must refuse to read through the symlink.
    let reconcile_res = client
        .post(format!("{base}/api/projects/{project_id}/disk/reconcile"))
        .json(&json!({
            "resolutions": [
                {"path": "evil.typ", "action": "use_disk"}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reconcile_res.status(), 400);
    let body: Value = reconcile_res.json().await.unwrap();
    assert!(
        body["message"].as_str().unwrap().contains("symlink"),
        "expected symlink refusal message, got: {body}"
    );

    // Replace main.typ with a symlink pointing to secret_file and call materialize directly.
    drop(server);
    let main_file = linked_dir.join("main.typ");
    std::fs::remove_file(&main_file).unwrap();
    symlink(&secret_file, &main_file).unwrap();

    let store = nisaba_server::store::Store::open(dir.path()).unwrap();
    let files = vec![nisaba_server::api::FileEntry {
        id: "f1".into(),
        path: "main.typ".into(),
        text: Some("= Overwritten!\n".into()),
        hash: None,
    }];
    let mat_err = nisaba_server::workspace_disk::materialize(
        &store,
        Some(papers_root.path()),
        &project_id,
        Some(linked_dir.to_str().unwrap()),
        &files,
    )
    .expect_err("materialize must refuse to write through symlink");
    assert!(mat_err.contains("symlink"), "{mat_err}");
    assert_eq!(
        std::fs::read_to_string(&secret_file).unwrap(),
        "do-not-leak-or-overwrite",
        "materialize must never write through a symlink"
    );

    // Symlinked intermediate directory must also be rejected.
    let dir_link = linked_dir.join("sub");
    symlink(outside_dir.path(), &dir_link).unwrap();
    let sub_files = vec![nisaba_server::api::FileEntry {
        id: "f2".into(),
        path: "sub/escape.typ".into(),
        text: Some("escaped".into()),
        hash: None,
    }];
    let sub_err = nisaba_server::workspace_disk::materialize(
        &store,
        Some(papers_root.path()),
        &project_id,
        Some(linked_dir.to_str().unwrap()),
        &sub_files,
    )
    .expect_err("materialize must refuse symlinked parent directory");
    assert!(sub_err.contains("symlink"), "{sub_err}");
    assert!(!outside_dir.path().join("escape.typ").exists());

    // Calling linked operations with projects_root == None must be refused cleanly.
    let none_err = nisaba_server::workspace_disk::resolve_project_dir(
        dir.path(),
        None,
        &project_id,
        Some(linked_dir.to_str().unwrap()),
    )
    .expect_err("linked disk_path must be refused when projects_root is None");
    assert!(none_err.contains("projects-root"), "{none_err}");
}

#[tokio::test]
async fn creating_project_with_existing_disk_path_seeds_from_disk_without_overwriting() {
    let dir = tempfile::tempdir().unwrap();
    let papers_root = tempfile::tempdir().unwrap();
    let linked_dir = papers_root.path().join("papers");
    let manuscript_dir = linked_dir.join("01-jet-sheaf-atlas/manuscript");
    std::fs::create_dir_all(&manuscript_dir).unwrap();
    std::fs::create_dir_all(linked_dir.join(".git")).unwrap();

    let real_text = "= Jet Sheaf Atlas\n\nReal manuscript content that must never be clobbered.\n";
    let main_file = manuscript_dir.join("main.typ");
    std::fs::write(&main_file, real_text).unwrap();
    std::fs::write(manuscript_dir.join("fig.png"), DOT).unwrap();
    std::fs::write(linked_dir.join(".DS_Store"), b"junk").unwrap();
    std::fs::write(linked_dir.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();

    let server = Server::start_with(
        dir.path(),
        &["--projects-root", papers_root.path().to_str().unwrap()],
    );
    let base = &server.base;
    let (client, _cookie) = sign_up(base).await;

    // Create a project linked to the pre-populated directory without supplying `files`.
    let res = client
        .post(format!("{base}/api/projects"))
        .json(&json!({
            "name": "Jet Sheaf Atlas",
            "entrypoint": "01-jet-sheaf-atlas/manuscript/main.typ",
            "disk_path": "papers"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201, "{}", res.text().await.unwrap());
    let created: Value = res.json().await.unwrap();
    let project_id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(
        created["entrypoint"],
        "01-jet-sheaf-atlas/manuscript/main.typ"
    );
    assert_eq!(created["disk_status"]["linked"], true);
    assert_eq!(created["disk_status"]["in_sync"], true);
    assert_eq!(created["disk_status"]["change_count"], 0);

    // Disk file must remain intact (never overwritten with "= Untitled").
    assert_eq!(std::fs::read_to_string(&main_file).unwrap(), real_text);

    // Loro document must be seeded directly from the existing disk files, ignoring .git/.DS_Store.
    let files: Vec<Value> = client
        .get(format!("{base}/api/projects/{project_id}/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let seeded_main = files
        .iter()
        .find(|f| f["path"] == "01-jet-sheaf-atlas/manuscript/main.typ")
        .expect("seeded main.typ missing from Loro doc");
    assert_eq!(seeded_main["text"], real_text);
    assert!(
        files
            .iter()
            .any(|f| f["path"] == "01-jet-sheaf-atlas/manuscript/fig.png" && f["hash"].is_string())
    );
    assert!(!files.iter().any(|f| f["path"] == ".DS_Store"));
    assert!(
        !files
            .iter()
            .any(|f| f["path"].as_str().unwrap().starts_with(".git"))
    );

    let status: Value = client
        .get(format!("{base}/api/projects/{project_id}/disk/status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["in_sync"], true);

    // Default entrypoint selection prefers main.typ when present, otherwise first .typ file.
    let with_main = papers_root.path().join("with-main");
    std::fs::create_dir_all(&with_main).unwrap();
    std::fs::write(with_main.join("alpha.typ"), "= Alpha\n").unwrap();
    std::fs::write(with_main.join("main.typ"), "= Main\n").unwrap();
    let res_main: Value = client
        .post(format!("{base}/api/projects"))
        .json(&json!({"name": "With Main", "disk_path": "with-main"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(res_main["entrypoint"], "main.typ");
    assert_eq!(
        std::fs::read_to_string(with_main.join("main.typ")).unwrap(),
        "= Main\n"
    );

    let no_main = papers_root.path().join("no-main");
    std::fs::create_dir_all(&no_main).unwrap();
    std::fs::write(no_main.join("beta.typ"), "= Beta\n").unwrap();
    std::fs::write(no_main.join("alpha.typ"), "= Alpha\n").unwrap();
    let res_first: Value = client
        .post(format!("{base}/api/projects"))
        .json(&json!({"name": "No Main", "disk_path": "no-main"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(res_first["entrypoint"], "alpha.typ");
    assert_eq!(
        std::fs::read_to_string(no_main.join("alpha.typ")).unwrap(),
        "= Alpha\n"
    );
}

#[tokio::test]
async fn disk_path_requires_admin_and_must_be_strict_subdirectory() {
    let dir = tempfile::tempdir().unwrap();
    let papers_root = tempfile::tempdir().unwrap();
    let linked_dir = papers_root.path().join("secret-paper");
    std::fs::create_dir_all(&linked_dir).unwrap();
    std::fs::write(linked_dir.join("main.typ"), "= Confidential\n").unwrap();

    let server = Server::start_with(
        dir.path(),
        &["--projects-root", papers_root.path().to_str().unwrap()],
    );
    let base = &server.base;
    let (admin, _) = sign_up(base).await;

    // Even an admin cannot link the projects_root directory itself.
    let root_res = admin
        .post(format!("{base}/api/projects"))
        .json(&json!({"name": "Whole Root", "disk_path": "."}))
        .send()
        .await
        .unwrap();
    assert_eq!(root_res.status(), 400);
    let root_body: Value = root_res.json().await.unwrap();
    assert_eq!(root_body["code"], "invalid_field");
    assert_eq!(root_body["field"], "disk_path");

    // Create a regular (non-admin) user.
    let create_user = admin
        .post(format!("{base}/api/admin/users"))
        .json(&json!({
            "email": "collab@example.org",
            "name": "Collaborator",
            "password": PASSWORD
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_user.status(), 201);
    let (collab, _) = log_in_as(base, "collab@example.org").await;

    // Non-admin cannot link a host directory on project create.
    let create_res = collab
        .post(format!("{base}/api/projects"))
        .json(&json!({"name": "Sneaky", "disk_path": "secret-paper"}))
        .send()
        .await
        .unwrap();
    assert_eq!(create_res.status(), 403);
    let create_body: Value = create_res.json().await.unwrap();
    assert_eq!(create_body["code"], "forbidden");

    // Non-admin can create a normal project, but cannot link it to disk_path on update.
    let proj_id = new_project(&collab, base).await;
    let patch_res = collab
        .patch(format!("{base}/api/projects/{proj_id}"))
        .json(&json!({"disk_path": "secret-paper"}))
        .send()
        .await
        .unwrap();
    assert_eq!(patch_res.status(), 403);
    let patch_body: Value = patch_res.json().await.unwrap();
    assert_eq!(patch_body["code"], "forbidden");
}
