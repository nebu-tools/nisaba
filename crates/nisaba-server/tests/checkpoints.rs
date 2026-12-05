//! Build step N7: checkpoints, history, diffs, automatic checkpoints, and
//! non-destructive restore.

mod common;

use std::time::Duration;

use common::*;
use futures_util::SinkExt as _;
use loro::{LoroMap, LoroText};
use nisaba_sync::Frame;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "end-to-end checkpoint flow")]
async fn manual_checkpoints_roles_diff_and_non_destructive_restore() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, owner_cookie) = sign_up(base).await;

    // Create editor, commenter, and viewer accounts.
    for (email, name) in [
        ("editor@example.org", "Ed Editor"),
        ("commenter@example.org", "Co Commenter"),
        ("viewer@example.org", "Vi Viewer"),
    ] {
        let res = owner
            .post(format!("{base}/api/admin/users"))
            .json(&json!({"email": email, "name": name, "password": PASSWORD}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 201);
    }

    let project = project_with(
        &owner,
        base,
        json!([
            {"path": "main.typ", "text": "= Version 1\n\nOriginal line.\n"},
            {"path": "notes.typ", "text": "Early notes.\n"}
        ]),
    )
    .await;

    for (email, role) in [
        ("editor@example.org", "editor"),
        ("commenter@example.org", "commenter"),
        ("viewer@example.org", "viewer"),
    ] {
        let res = owner
            .post(format!("{base}/api/projects/{project}/members"))
            .json(&json!({"email": email, "role": role}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 201);
    }

    let (editor, _) = log_in_as(base, "editor@example.org").await;
    let (commenter, _) = log_in_as(base, "commenter@example.org").await;
    let (viewer, _) = log_in_as(base, "viewer@example.org").await;

    // Commenter and viewer cannot create checkpoints (403).
    for client in [&commenter, &viewer] {
        let res = client
            .post(format!("{base}/api/projects/{project}/checkpoints"))
            .json(&json!({"name": "Forbidden"}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 403);
    }

    // Editor creates manual checkpoint v1 (201).
    let res = editor
        .post(format!("{base}/api/projects/{project}/checkpoints"))
        .json(&json!({"name": "Draft v1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let cp_v1: Value = res.json().await.unwrap();
    assert_eq!(cp_v1["name"], "Draft v1");
    assert_eq!(cp_v1["kind"], "manual");
    assert_eq!(cp_v1["author_name"], "Ed Editor");
    let v1_id = cp_v1["id"].as_str().unwrap().to_owned();

    // All roles can list and view checkpoints.
    for client in [&owner, &editor, &commenter, &viewer] {
        let list: Value = client
            .get(format!("{base}/api/projects/{project}/checkpoints"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["id"], v1_id);
    }

    // Restoring when current frontiers already match the latest checkpoint
    // creates no safety checkpoint and returns safety_checkpoint_id: null.
    let res_noop = owner
        .post(format!(
            "{base}/api/projects/{project}/checkpoints/{v1_id}/restore"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res_noop.status(), 200);
    let restored_noop: Value = res_noop.json().await.unwrap();
    assert!(restored_noop["safety_checkpoint_id"].is_null());
    assert!(restored_noop.get("safety_checkpoint").is_none());

    // Connect a live peer and edit: modify main.typ, delete notes.typ, add extra.typ.
    let mut peer = Peer::connect(base, &owner_cookie, &project, 101).await;
    {
        let main = peer.main_text();
        main.insert(main.len_unicode(), "Added after v1.\n")
            .unwrap();
        let (notes_id, _) = peer.entry("notes.typ");
        peer.doc.get_map("files").delete(&notes_id).unwrap();
        let extra = peer
            .doc
            .get_map("files")
            .insert_container("extra1", LoroMap::new())
            .unwrap();
        extra.insert("path", "extra.typ").unwrap();
        let extra_text = extra.insert_container("text", LoroText::new()).unwrap();
        extra_text.insert(0, "Brand new file.\n").unwrap();
    }
    peer.push_saved().await;

    // Inspect v1: files match v1 and diffs describe modified/removed/added files.
    let detail: Value = viewer
        .get(format!("{base}/api/projects/{project}/checkpoints/{v1_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(detail["checkpoint"]["id"], v1_id);
    let cp_files = detail["files"].as_array().unwrap();
    assert_eq!(cp_files.len(), 2);
    assert_eq!(cp_files[0]["path"], "main.typ");
    assert_eq!(cp_files[0]["text"], "= Version 1\n\nOriginal line.\n");
    assert_eq!(cp_files[1]["path"], "notes.typ");

    let diffs = detail["diffs"].as_array().unwrap();
    assert_eq!(diffs.len(), 3);
    assert_eq!(diffs[0]["path"], "extra.typ");
    assert_eq!(diffs[0]["status"], "added");
    assert_eq!(diffs[1]["path"], "main.typ");
    assert_eq!(diffs[1]["status"], "modified");
    assert_eq!(
        diffs[1]["checkpoint_text"],
        "= Version 1\n\nOriginal line.\n"
    );
    assert_eq!(
        diffs[1]["current_text"],
        "= Version 1\n\nOriginal line.\nAdded after v1.\n"
    );
    assert_eq!(diffs[2]["path"], "notes.typ");
    assert_eq!(diffs[2]["status"], "removed");

    // Commenter and viewer cannot restore (403).
    for client in [&commenter, &viewer] {
        let res = client
            .post(format!(
                "{base}/api/projects/{project}/checkpoints/{v1_id}/restore"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 403);
    }

    // Owner restores v1 non-destructively.
    let res = owner
        .post(format!(
            "{base}/api/projects/{project}/checkpoints/{v1_id}/restore"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let restored: Value = res.json().await.unwrap();
    assert_eq!(restored["restored"]["id"], v1_id);
    let safety = &restored["safety_checkpoint"];
    assert_eq!(safety["kind"], "restore");
    let safety_id = safety["id"].as_str().unwrap().to_owned();
    assert_eq!(restored["safety_checkpoint_id"], safety_id);

    // Live peer receives the restore as a single normal Frame::Update!
    let In::Frame(Frame::Update(_)) = peer.recv().await else {
        panic!("expected live restore update frame");
    };
    assert_eq!(
        peer.main_text().to_string(),
        "= Version 1\n\nOriginal line.\n"
    );
    // notes.typ is back and extra.typ is gone.
    let _ = peer.entry("notes.typ");
    assert_eq!(
        main_text(&owner, base, &project).await,
        "= Version 1\n\nOriginal line.\n"
    );

    // Later history was NOT lost: we can inspect and restore forward to the safety checkpoint!
    let safety_detail: Value = owner
        .get(format!(
            "{base}/api/projects/{project}/checkpoints/{safety_id}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let safety_main = safety_detail["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "main.typ")
        .unwrap();
    assert_eq!(
        safety_main["text"],
        "= Version 1\n\nOriginal line.\nAdded after v1.\n"
    );

    let res = editor
        .post(format!(
            "{base}/api/projects/{project}/checkpoints/{safety_id}/restore"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    // Save checkpoint B at the current (restored-forward) state, then restore older v1 without
    // intervening edits: deduplication avoids a duplicate row while still returning B's id for revert.
    let v2: Value = owner
        .post(format!("{base}/api/projects/{project}/checkpoints"))
        .json(&serde_json::json!({ "name": "Draft 2" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let v2_id = v2["id"].as_str().unwrap().to_owned();
    let back_to_v1: Value = owner
        .post(format!(
            "{base}/api/projects/{project}/checkpoints/{v1_id}/restore"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(back_to_v1.get("safety_checkpoint").is_none());
    assert_eq!(back_to_v1["safety_checkpoint_id"], v2_id);
    // Restore forward to v2_id so the rest of the test continues from the restored-forward state.
    let res = editor
        .post(format!(
            "{base}/api/projects/{project}/checkpoints/{v2_id}/restore"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let In::Frame(Frame::Update(_)) = peer.recv().await else {
        panic!("expected live forward restore update");
    };
    assert_eq!(
        peer.main_text().to_string(),
        "= Version 1\n\nOriginal line.\nAdded after v1.\n"
    );
}

#[tokio::test]
async fn automatic_checkpoint_when_last_client_leaves_after_edits() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, cookie) = sign_up(base).await;
    let project = project_of(&owner, base, "= Auto test\n").await;

    // 1. Connect and leave with NO edits -> no auto checkpoint.
    let mut peer = Peer::connect(base, &cookie, &project, 1).await;
    let _ = peer.ws.send(Message::Close(None)).await;
    drop(peer);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let list: Value = owner
        .get(format!("{base}/api/projects/{project}/checkpoints"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 0);

    // 2. Two clients connect; first edits and leaves while second stays -> no auto checkpoint yet.
    let mut peer_a = Peer::connect(base, &cookie, &project, 2).await;
    let mut peer_b = Peer::connect(base, &cookie, &project, 3).await;
    peer_a.type_text("Session edit.\n").await;
    peer_a.saved().await;
    // Wait for peer_b to receive the fanned-out update.
    let In::Frame(Frame::Update(_)) = peer_b.recv().await else {
        panic!("expected update on peer_b");
    };
    let _ = peer_a.ws.send(Message::Close(None)).await;
    drop(peer_a);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let list: Value = owner
        .get(format!("{base}/api/projects/{project}/checkpoints"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 0);

    // 3. Last client leaves -> automatic checkpoint created!
    let _ = peer_b.ws.send(Message::Close(None)).await;
    drop(peer_b);
    let mut found = false;
    for _ in 0..30 {
        let list: Value = owner
            .get(format!("{base}/api/projects/{project}/checkpoints"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if list.as_array().unwrap().len() == 1 {
            assert_eq!(list[0]["kind"], "auto");
            assert!(list[0]["author_id"].is_null());
            found = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        found,
        "expected automatic checkpoint after last client left"
    );

    // 4. Reconnect, make no edits, leave -> no duplicate checkpoint.
    let mut peer_c = Peer::connect(base, &cookie, &project, 4).await;
    let _ = peer_c.ws.send(Message::Close(None)).await;
    drop(peer_c);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let list: Value = owner
        .get(format!("{base}/api/projects/{project}/checkpoints"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn automatic_checkpoint_after_activity_interval() {
    use nisaba_server::api::{CheckpointKind, User};
    use nisaba_server::project::{self, NewFile};
    use nisaba_server::store::Store;
    use nisaba_server::sync::Rooms;

    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let user = User {
        id: "u1".into(),
        email: "u1@example.org".into(),
        name: "User".into(),
        is_admin: false,
        has_password: true,
    };
    store.create_account(&user, "hash").unwrap().unwrap();
    let init = project::add_files(
        None,
        vec![NewFile::Text {
            path: "main.typ".into(),
            text: "Start\n".into(),
        }],
    )
    .unwrap();
    store
        .create_project_with("p1", "Timer test", "u1", Some(&init), &[])
        .unwrap();

    let rooms =
        Rooms::with_auto_checkpoint_interval(store.clone(), 1 << 20, Duration::from_millis(30));
    let room = rooms.get("p1").await.unwrap();
    let snap = room.snapshot().unwrap();
    let update = project::add_files(
        Some(&snap),
        vec![NewFile::Text {
            path: "extra.typ".into(),
            text: "More\n".into(),
        }],
    )
    .unwrap();
    room.apply(&update, &nisaba_sync::always(nisaba_sync::Role::Editor))
        .await
        .unwrap();
    rooms.note_edit("p1", room.edits());

    // Immediately: not due yet.
    rooms.checkpoint_due().await;
    assert!(store.list_checkpoints("p1").unwrap().is_empty());

    // After interval elapses: automatic checkpoint is created once.
    tokio::time::sleep(Duration::from_millis(45)).await;
    rooms.checkpoint_due().await;
    let list = store.list_checkpoints("p1").unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].kind, CheckpointKind::Auto);

    // Calling again with no further edits creates no duplicate.
    rooms.checkpoint_due().await;
    assert_eq!(store.list_checkpoints("p1").unwrap().len(), 1);
}

#[tokio::test]
async fn checkpoint_logs_hold_no_private_data() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::launch(dir.path(), &[], &[("RUST_LOG", "debug")]);
    let base = &server.base;
    let (owner, _) = sign_up(base).await;
    let secret_doc = "CONFIDENTIAL_DOC_BODY_9911";
    let secret_cp = "CONFIDENTIAL_CHECKPOINT_NAME_8822";
    let project = project_of(&owner, base, secret_doc).await;

    let cp: Value = owner
        .post(format!("{base}/api/projects/{project}/checkpoints"))
        .json(&json!({"name": secret_cp}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = cp["id"].as_str().unwrap();

    let res = owner
        .get(format!("{base}/api/projects/{project}/checkpoints/{id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    let res = owner
        .post(format!(
            "{base}/api/projects/{project}/checkpoints/{id}/restore"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    let logs = server.logs();
    assert!(
        !logs.contains(secret_doc),
        "document text leaked into logs: {logs}"
    );
    assert!(
        !logs.contains(secret_cp),
        "checkpoint name leaked into logs: {logs}"
    );
}
