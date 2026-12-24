//! End-to-end integration tests for two-way GitHub repository sync:
//! - URL/branch/subdir validation on the real production binary
//! - Full two-way round-trip against a local bare Git repo:
//!   connect -> pull -> edit in Nisaba -> push -> external commit -> clean pull
//!   -> behind rejection (409 `git_behind`) -> conflict detection (`modified_in_both`)
//!   -> reconcile (`keep_nisaba` and `use_disk`) -> disconnect
//! - Subdirectory monorepo sync
//! - Strict authorization checks for guests, viewers, commenters, editors, and owners

#![allow(clippy::too_many_lines)]

mod common;

use std::path::Path;
use std::process::Command;

use common::*;
use loro::cursor::Side;
use loro::{LoroList, LoroMap};
use serde_json::{Value, json};

fn git(args: &[&str], cwd: Option<&Path>) -> String {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("LC_ALL", "C");
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let out = cmd.output().expect("run git");
    assert!(
        out.status.success(),
        "git {args:?} failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn init_bare_with_files(files: &[(&str, &str)]) -> (tempfile::TempDir, std::path::PathBuf, String) {
    let tmp = tempfile::tempdir().unwrap();
    let bare = tmp.path().join("remote.git");
    let seed = tmp.path().join("seed");
    git(
        &["init", "--bare", "-b", "main", bare.to_str().unwrap()],
        None,
    );
    git(
        &["clone", bare.to_str().unwrap(), seed.to_str().unwrap()],
        None,
    );
    for (rel, content) in files {
        let p = seed.join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(p, content).unwrap();
    }
    git(&["add", "-A"], Some(&seed));
    git(
        &[
            "-c",
            "user.name=External",
            "-c",
            "user.email=ext@example.org",
            "commit",
            "-m",
            "Initial commit",
        ],
        Some(&seed),
    );
    git(&["push", "origin", "HEAD:main"], Some(&seed));
    let url = format!("file://{}", bare.display());
    (tmp, bare, url)
}

fn push_external_commit(bare: &Path, message: &str, writes: &[(&str, &str)], deletes: &[&str]) {
    let work = tempfile::tempdir().unwrap();
    git(
        &[
            "clone",
            "--branch",
            "main",
            bare.to_str().unwrap(),
            work.path().to_str().unwrap(),
        ],
        None,
    );
    for (rel, content) in writes {
        let p = work.path().join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(p, content).unwrap();
    }
    for rel in deletes {
        let p = work.path().join(rel);
        if p.exists() {
            std::fs::remove_file(p).unwrap();
        }
    }
    git(&["add", "-A"], Some(work.path()));
    git(
        &[
            "-c",
            "user.name=Collaborator",
            "-c",
            "user.email=collab@example.org",
            "commit",
            "-m",
            message,
        ],
        Some(work.path()),
    );
    git(&["push", "origin", "HEAD:main"], Some(work.path()));
}

/// Resolves every conflict of `pull` with the version from the repository.
async fn take_github_side(
    client: &reqwest::Client,
    base: &str,
    project: &str,
    pull: &Value,
) -> Value {
    let resolutions: Vec<Value> = pull["conflicts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| json!({"path": c["path"], "action": "use_disk"}))
        .collect();
    let res = client
        .post(format!("{base}/api/projects/{project}/git/reconcile"))
        .json(&json!({"resolutions": resolutions}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    res.json().await.unwrap()
}

async fn post(client: &reqwest::Client, url: String, body: Value) -> (u16, Value) {
    let res = client.post(url).json(&body).send().await.unwrap();
    (res.status().as_u16(), res.json().await.unwrap())
}

fn show(bare: &Path, spec: &str) -> String {
    git(&["--git-dir", bare.to_str().unwrap(), "show", spec], None)
}

#[tokio::test]
async fn push_never_overwrites_commits_the_project_has_not_merged() {
    let dir = tempfile::tempdir().unwrap();
    let (_tmp, remote, repo_url) = init_bare_with_files(&[("main.typ", "= From GitHub\n")]);
    let srv = InProcess::start_with_local_git(dir.path()).await;
    let base = &srv.base;
    let (owner, cookie) = sign_up(base).await;
    let project = new_project(&owner, base).await;
    let git_url = format!("{base}/api/projects/{project}/git");
    let message = json!({"message": "Push"});

    // Right after connecting nothing has been merged.
    let (status, _) = post(&owner, git_url.clone(), json!({"repo_url": repo_url})).await;
    assert_eq!(status, 200);
    let (status, body) = post(&owner, format!("{git_url}/push"), message.clone()).await;
    assert_eq!(
        (status, &body["code"]),
        (409, &json!("git_behind")),
        "{body}"
    );
    assert_eq!(show(&remote, "main:main.typ"), "= From GitHub\n");

    // A pull that stops at a conflict moves the clone, but merges nothing.
    let (_, pull) = post(&owner, format!("{git_url}/pull"), json!({})).await;
    take_github_side(&owner, base, &project, &pull).await;
    push_external_commit(&remote, "External", &[("main.typ", "= External\n")], &[]);
    let mut peer = Peer::connect(base, &cookie, &project, 7).await;
    peer.type_text("\nLocal.\n").await;
    peer.saved().await;
    let (_, pull) = post(&owner, format!("{git_url}/pull"), json!({})).await;
    assert_eq!(pull["conflicts"].as_array().unwrap().len(), 1);
    let (status, body) = post(&owner, format!("{git_url}/push"), message.clone()).await;
    assert_eq!(
        (status, &body["code"]),
        (409, &json!("git_behind")),
        "{body}"
    );
    assert_eq!(show(&remote, "main:main.typ"), "= External\n");

    // Deciding the conflict opens the way again.
    let keep = json!({"resolutions": [{"path": "main.typ", "action": "keep_nisaba"}]});
    assert_eq!(
        post(&owner, format!("{git_url}/reconcile"), keep).await.0,
        200
    );
    let (status, body) = post(&owner, format!("{git_url}/push"), message).await;
    assert_eq!((status, &body["pushed"]), (200, &json!(true)), "{body}");
    assert!(show(&remote, "main:main.typ").contains("Local."));
}

/// `.git/config` can name programs that git runs, so a project file must never land there.
#[tokio::test]
async fn project_files_never_reach_git_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("owned");
    let (_tmp, remote, repo_url) = init_bare_with_files(&[("main.typ", "= Paper\n")]);
    let srv = InProcess::start_with_local_git(dir.path()).await;
    let base = &srv.base;
    let (owner, _) = sign_up(base).await;
    let evil = format!(
        "[core]\n\trepositoryformatversion = 0\n\tfsmonitor = \"touch {}; false\"\n[remote \"origin\"]\n\turl = {repo_url}\n",
        marker.display()
    );
    let project = project_with(
        &owner,
        base,
        json!([
            {"path": "main.typ", "text": "= Paper\n"},
            {"path": ".git/config", "text": evil},
            {"path": "sub/.GIT/config", "text": "x"},
            {"path": "target/notes.typ", "text": "x"},
        ]),
    )
    .await;
    let git_url = format!("{base}/api/projects/{project}/git");
    let (_, status) = post(&owner, git_url.clone(), json!({"repo_url": repo_url})).await;
    assert_eq!(status["in_sync"], true, "{status}");
    post(&owner, format!("{git_url}/pull"), json!({})).await;
    push_external_commit(&remote, "More", &[("b.typ", "b")], &[]);
    post(&owner, format!("{git_url}/pull"), json!({})).await;
    let (code, push) = post(&owner, format!("{git_url}/push"), json!({"message": "x"})).await;
    assert_eq!(code, 200, "{push}");
    assert!(!marker.exists(), "git ran a program from a project file");
    let clone = dir.path().join("git").join(&project);
    let config = std::fs::read_to_string(clone.join(".git/config")).unwrap();
    assert!(!config.contains("fsmonitor"), "{config}");
    assert!(!clone.join("sub").exists());
}

#[tokio::test]
async fn production_binary_rejects_local_file_and_unsafe_git_inputs() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;

    let (owner, _) = sign_up(base).await;
    let project = new_project(&owner, base).await;

    for (payload, bad_field) in [
        (
            json!({"repo_url": "file:///tmp/repo", "branch": "main"}),
            "repo_url",
        ),
        (
            json!({"repo_url": "ssh://git@github.com/owner/repo.git", "branch": "main"}),
            "repo_url",
        ),
        (
            json!({"repo_url": "http://github.com/owner/repo", "branch": "main"}),
            "repo_url",
        ),
        (
            json!({"repo_url": "ext::sh -c id", "branch": "main"}),
            "repo_url",
        ),
        (
            json!({"repo_url": "https://user:pass@github.com/owner/repo", "branch": "main"}),
            "repo_url",
        ),
        (json!({"repo_url": "-u=evil", "branch": "main"}), "repo_url"),
        (
            json!({"repo_url": "https://github.com/owner/repo", "branch": "-bad"}),
            "branch",
        ),
        (
            json!({"repo_url": "https://github.com/owner/repo", "branch": "a..b"}),
            "branch",
        ),
        (
            json!({"repo_url": "https://github.com/owner/repo", "branch": "main@{0}"}),
            "branch",
        ),
        (
            json!({"repo_url": "https://github.com/owner/repo", "branch": "main", "subdir": "../up"}),
            "subdir",
        ),
        (
            json!({"repo_url": "https://github.com/owner/repo", "branch": "main", "subdir": ".git"}),
            "subdir",
        ),
    ] {
        let res = owner
            .post(format!("{base}/api/projects/{project}/git"))
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 400, "payload={payload}");
        let body: Value = res.json().await.unwrap();
        assert_eq!(body["code"], "invalid_field", "payload={payload}: {body}");
        assert_eq!(body["field"], bad_field, "payload={payload}: {body}");
    }
}

#[tokio::test]
async fn two_way_sync_roundtrip_clean_merge_conflict_and_reconcile() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo_tmp, remote_repo, repo_url) = init_bare_with_files(&[
        ("main.typ", "= Paper V1\n\nIntro paragraph.\n"),
        ("refs.bib", "@article{a, title={Alpha}}\n"),
    ]);

    let srv = InProcess::start_with_local_git(dir.path()).await;
    let base = &srv.base;

    // Create admin + non-admin researcher; researcher owns the project without NISABA_PROJECTS_ROOT.
    let (admin, _) = sign_up(base).await;
    let res = admin
        .post(format!("{base}/api/admin/users"))
        .json(&json!({"email": "researcher@example.org", "name": "Dr. Researcher", "password": PASSWORD}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let (owner, owner_cookie) = log_in_as(base, "researcher@example.org").await;
    let project = new_project(&owner, base).await;

    // Disconnected status initially.
    let st: Value = owner
        .get(format!("{base}/api/projects/{project}/git"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(st["connected"], false);
    assert_eq!(st["has_token"], false);

    // Connect with a secret token: verify token is never returned or written into .git/config.
    let secret_token = "ghp_super_secret_pat_value_12345";
    let res = owner
        .post(format!("{base}/api/projects/{project}/git"))
        .json(&json!({
            "repo_url": repo_url,
            "branch": "main",
            "token": secret_token,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "{}", res.text().await.unwrap());
    let connected: Value = res.json().await.unwrap();
    assert_eq!(connected["connected"], true);
    assert_eq!(connected["has_token"], true);
    assert_eq!(connected["branch"], "main");
    assert!(connected.get("token").is_none());
    assert!(!connected.to_string().contains(secret_token));

    let git_config =
        std::fs::read_to_string(dir.path().join("git").join(&project).join(".git/config")).unwrap();
    assert!(
        !git_config.contains(secret_token),
        "token leaked into .git/config: {git_config}"
    );

    // Pull initial files from bare repo into Nisaba.
    let pull1: Value = owner
        .post(format!("{base}/api/projects/{project}/git/pull"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    // The project already has its own main.typ, so the first pull asks instead of replacing it.
    assert_eq!(pull1["applied"], 0);
    assert_eq!(pull1["conflicts"].as_array().unwrap().len(), 2, "{pull1}");
    assert!(
        main_text(&owner, base, &project)
            .await
            .contains("Tide pools")
    );
    let first = take_github_side(&owner, base, &project, &pull1).await;
    assert_eq!(first["applied"], 2);
    assert!(first["checkpoint_id"].as_str().is_some());
    assert_eq!(
        main_text(&owner, base, &project).await,
        "= Paper V1\n\nIntro paragraph.\n"
    );

    // Add a comment anchored to "Intro" and edit main.typ in Nisaba via live WebSocket peer.
    let mut peer = Peer::connect(base, &owner_cookie, &project, 42).await;
    let (file_id, _) = peer.entry("main.typ");
    let text = peer.main_text();
    let start_pos = text.to_string().find("Intro").unwrap();
    let start_c = text.get_cursor(start_pos, Side::Right).unwrap().encode();
    let end_c = text.get_cursor(start_pos + 5, Side::Left).unwrap().encode();
    let thread = peer
        .doc
        .get_map("threads")
        .insert_container("t-intro", LoroMap::new())
        .unwrap();
    thread.insert("file", file_id).unwrap();
    thread.insert("start", start_c).unwrap();
    thread.insert("end", end_c).unwrap();
    thread.insert("quote", "Intro").unwrap();
    thread.insert("resolved", false).unwrap();
    let _msgs = thread
        .insert_container("messages", LoroList::new())
        .unwrap();
    peer.type_text("\nWritten in Nisaba.\n").await;
    peer.saved().await;

    // Push Nisaba's edit to the bare repo.
    let push1: Value = owner
        .post(format!("{base}/api/projects/{project}/git/push"))
        .json(&json!({"message": "Add paragraph from Nisaba"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(push1["pushed"], true);
    let sha1 = push1["commit"].as_str().unwrap().to_owned();
    assert_eq!(sha1.len(), 40);

    // Verify bare repo has our commit, author attribution, and content.
    let bare_main = git(
        &[
            "--git-dir",
            remote_repo.to_str().unwrap(),
            "show",
            "main:main.typ",
        ],
        None,
    );
    assert!(bare_main.contains("Written in Nisaba."), "{bare_main}");
    let bare_log = git(
        &[
            "--git-dir",
            remote_repo.to_str().unwrap(),
            "log",
            "-1",
            "--format=%s|%an|%ae",
            "main",
        ],
        None,
    );
    assert_eq!(
        bare_log.trim(),
        "Add paragraph from Nisaba|Dr. Researcher|researcher@example.org"
    );

    // Pushing again with no changes reports pushed: false.
    let push_noop: Value = owner
        .post(format!("{base}/api/projects/{project}/git/push"))
        .json(&json!({"message": "No-op"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(push_noop["pushed"], false);
    assert_eq!(push_noop["commit"], sha1);

    // External collaborator pushes a commit touching refs.bib + adding notes.typ,
    // while Nisaba concurrently edits main.typ locally.
    push_external_commit(
        &remote_repo,
        "Update refs and add notes",
        &[
            ("refs.bib", "@article{a, title={Alpha Revised}}\n"),
            ("notes.typ", "= Notes\n\nExternal note.\n"),
        ],
        &[],
    );
    peer.type_text("Local unpushed line.\n").await;
    peer.saved().await;

    // Pushing without pulling first returns 409 git_behind.
    let behind_res = owner
        .post(format!("{base}/api/projects/{project}/git/push"))
        .json(&json!({"message": "Should fail behind"}))
        .send()
        .await
        .unwrap();
    assert_eq!(behind_res.status(), 409);
    let behind_err: Value = behind_res.json().await.unwrap();
    assert_eq!(behind_err["code"], "git_behind");

    // Pulling performs a clean 3-way merge: applies refs.bib & notes.typ while preserving local main.typ!
    let pull2: Value = owner
        .post(format!("{base}/api/projects/{project}/git/pull"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pull2["conflicts"].as_array().unwrap().len(), 0);
    assert_eq!(pull2["applied"], 2);
    let files_after_pull: Vec<Value> = owner
        .get(format!("{base}/api/projects/{project}/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let get_file = |path: &str| {
        files_after_pull
            .iter()
            .find(|f| f["path"] == path)
            .and_then(|f| f["text"].as_str())
            .unwrap()
            .to_owned()
    };
    assert!(get_file("main.typ").contains("Local unpushed line."));
    assert!(get_file("refs.bib").contains("Alpha Revised"));
    assert!(get_file("notes.typ").contains("External note."));

    // Push our merged main.typ cleanly.
    let push2: Value = owner
        .post(format!("{base}/api/projects/{project}/git/push"))
        .json(&json!({"message": "Push local edit after clean pull"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(push2["pushed"], true);

    // Now create a TRUE conflict (`modified_in_both`) on main.typ!
    push_external_commit(
        &remote_repo,
        "Remote conflicting edit",
        &[(
            "main.typ",
            "= Paper V1\n\nIntro paragraph.\n\nRemote version.\n",
        )],
        &[],
    );
    // Wait for peer to catch up with any pull updates, then edit main.typ in Nisaba.
    let mut peer2 = Peer::connect(base, &owner_cookie, &project, 43).await;
    peer2.type_text("Conflicting Nisaba line.\n").await;
    peer2.saved().await;

    let pull_conflict: Value = owner
        .post(format!("{base}/api/projects/{project}/git/pull"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pull_conflict["applied"], 0);
    assert!(pull_conflict["checkpoint_id"].is_null());
    let conflicts = pull_conflict["conflicts"].as_array().unwrap();
    assert_eq!(conflicts.len(), 1, "{pull_conflict}");
    assert_eq!(conflicts[0]["path"], "main.typ");
    assert_eq!(conflicts[0]["status"], "modified_in_both");
    assert!(
        conflicts[0]["nisaba_text"]
            .as_str()
            .unwrap()
            .contains("Conflicting Nisaba line.")
    );
    assert!(
        conflicts[0]["disk_text"]
            .as_str()
            .unwrap()
            .contains("Remote version.")
    );
    // Nisaba was NOT overwritten.
    assert!(
        main_text(&owner, base, &project)
            .await
            .contains("Conflicting Nisaba line.")
    );

    // Resolve choosing `keep_nisaba`, then push resolved version to GitHub.
    let rec_keep: Value = owner
        .post(format!("{base}/api/projects/{project}/git/reconcile"))
        .json(&json!({"resolutions": [{"path": "main.typ", "action": "keep_nisaba"}]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rec_keep["applied"], 0);

    // Even if the user pulls again before pushing, keep_nisaba is preserved!
    let pull_again: Value = owner
        .post(format!("{base}/api/projects/{project}/git/pull"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pull_again["conflicts"].as_array().unwrap().len(), 0);
    assert_eq!(pull_again["applied"], 0);
    assert!(
        main_text(&owner, base, &project)
            .await
            .contains("Conflicting Nisaba line.")
    );

    let push_resolved: Value = owner
        .post(format!("{base}/api/projects/{project}/git/push"))
        .json(&json!({"message": "Resolve conflict keeping Nisaba"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(push_resolved["pushed"], true);
    let bare_after_keep = git(
        &[
            "--git-dir",
            remote_repo.to_str().unwrap(),
            "show",
            "main:main.typ",
        ],
        None,
    );
    assert!(bare_after_keep.contains("Conflicting Nisaba line."));

    // Second conflict resolved with `use_disk`: verify comment anchor on "Intro" survives!
    push_external_commit(
        &remote_repo,
        "Remote wins this time",
        &[(
            "main.typ",
            "= Paper V2\n\nIntro paragraph.\n\nChosen from GitHub.\n",
        )],
        &[],
    );
    peer2.type_text("Another local edit.\n").await;
    peer2.saved().await;

    let pull_conflict2: Value = owner
        .post(format!("{base}/api/projects/{project}/git/pull"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pull_conflict2["conflicts"].as_array().unwrap().len(), 1);
    let rec_disk: Value = owner
        .post(format!("{base}/api/projects/{project}/git/reconcile"))
        .json(&json!({"resolutions": [{"path": "main.typ", "action": "use_disk"}]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rec_disk["applied"], 1);
    assert!(rec_disk["checkpoint_id"].as_str().is_some());
    assert_eq!(
        main_text(&owner, base, &project).await,
        "= Paper V2\n\nIntro paragraph.\n\nChosen from GitHub.\n"
    );

    // Check comment anchor still points at "Intro".
    let room = srv.app.rooms().get(&project).await.unwrap();
    let anchored_slice = room.read(|doc| {
        let threads = doc.get_map("threads");
        let loro::ValueOrContainer::Container(loro::Container::Map(t)) =
            threads.get("t-intro").unwrap()
        else {
            panic!("missing thread");
        };
        let loro::ValueOrContainer::Value(loro::LoroValue::Binary(sb)) = t.get("start").unwrap()
        else {
            panic!("missing start");
        };
        let loro::ValueOrContainer::Value(loro::LoroValue::Binary(eb)) = t.get("end").unwrap()
        else {
            panic!("missing end");
        };
        let s = doc
            .get_cursor_pos(&loro::cursor::Cursor::decode(&sb).unwrap())
            .unwrap()
            .current
            .pos;
        let e = doc
            .get_cursor_pos(&loro::cursor::Cursor::decode(&eb).unwrap())
            .unwrap()
            .current
            .pos;
        let body = nisaba_server::project::files(doc)
            .into_iter()
            .find(|f| f.path == "main.typ")
            .unwrap()
            .text
            .unwrap();
        body.chars().skip(s).take(e - s).collect::<String>()
    });
    assert_eq!(anchored_slice, "Intro");

    // Disconnect removes DB config and isolated clone directory.
    let disc = owner
        .delete(format!("{base}/api/projects/{project}/git"))
        .send()
        .await
        .unwrap();
    assert_eq!(disc.status(), 204);
    assert!(!dir.path().join("git").join(&project).exists());
    let st_after: Value = owner
        .get(format!("{base}/api/projects/{project}/git"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(st_after["connected"], false);
}

#[tokio::test]
async fn subdir_sync_scopes_to_subdirectory_without_touching_root_files() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo_tmp, remote_repo, repo_url) = init_bare_with_files(&[
        ("README.md", "# Monorepo Root\n"),
        ("paper/main.typ", "= Subdir Paper\n"),
    ]);

    let srv = InProcess::start_with_local_git(dir.path()).await;
    let base = &srv.base;
    let (owner, owner_cookie) = sign_up(base).await;
    let project = new_project(&owner, base).await;

    let res = owner
        .post(format!("{base}/api/projects/{project}/git"))
        .json(&json!({"repo_url": repo_url, "branch": "main", "subdir": "paper"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "{}", res.text().await.unwrap());

    let pull: Value = owner
        .post(format!("{base}/api/projects/{project}/git/pull"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pull["conflicts"].as_array().unwrap().len(), 1, "{pull}");
    take_github_side(&owner, base, &project, &pull).await;
    let files: Vec<Value> = owner
        .get(format!("{base}/api/projects/{project}/files"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], "main.typ");
    assert_eq!(files[0]["text"], "= Subdir Paper\n");

    let mut peer = Peer::connect(base, &owner_cookie, &project, 77).await;
    peer.type_text("\nSubdir edit.\n").await;
    peer.saved().await;

    let push: Value = owner
        .post(format!("{base}/api/projects/{project}/git/push"))
        .json(&json!({"message": "Update subdir paper"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(push["pushed"], true);

    // Root README.md is untouched and paper/main.typ has the new text.
    assert_eq!(
        git(
            &[
                "--git-dir",
                remote_repo.to_str().unwrap(),
                "show",
                "main:README.md"
            ],
            None
        ),
        "# Monorepo Root\n"
    );
    assert!(
        git(
            &[
                "--git-dir",
                remote_repo.to_str().unwrap(),
                "show",
                "main:paper/main.typ"
            ],
            None
        )
        .contains("Subdir edit.")
    );
}

#[tokio::test]
async fn authorization_checks_for_guests_viewers_commenters_and_editors() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo_tmp, _bare, repo_url) = init_bare_with_files(&[("main.typ", "= Auth Test\n")]);

    let srv = InProcess::start_with_local_git(dir.path()).await;
    let base = &srv.base;
    let (owner, _) = sign_up(base).await;
    let project = new_project(&owner, base).await;

    for (email, role) in [
        ("editor@example.org", "editor"),
        ("commenter@example.org", "commenter"),
        ("viewer@example.org", "viewer"),
    ] {
        let res = owner
            .post(format!("{base}/api/admin/users"))
            .json(&json!({"email": email, "password": PASSWORD}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 201);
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

    // Create an editor share link and join as guest.
    let link: Value = owner
        .post(format!("{base}/api/projects/{project}/share-links"))
        .json(&json!({"role": "editor", "label": "Guest editor"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest = browser(base);
    let join = guest
        .post(format!(
            "{base}/api/share/{}/join",
            link["token"].as_str().unwrap()
        ))
        .json(&json!({"name": "Guest Editor"}))
        .send()
        .await
        .unwrap();
    assert_eq!(join.status(), 200);

    // Owner connects the repository first.
    let conn = owner
        .post(format!("{base}/api/projects/{project}/git"))
        .json(&json!({"repo_url": repo_url, "branch": "main", "token": "ghp_hidden"}))
        .send()
        .await
        .unwrap();
    assert_eq!(conn.status(), 200);

    // Guest is DENIED on ALL 6 /git* endpoints (even as an editor guest!).
    let endpoints: Vec<(&str, String, Option<Value>)> = vec![
        ("GET", format!("/api/projects/{project}/git"), None),
        (
            "POST",
            format!("/api/projects/{project}/git"),
            Some(json!({"repo_url": repo_url, "branch": "main"})),
        ),
        ("DELETE", format!("/api/projects/{project}/git"), None),
        ("POST", format!("/api/projects/{project}/git/pull"), None),
        (
            "POST",
            format!("/api/projects/{project}/git/push"),
            Some(json!({"message": "Guest push"})),
        ),
        (
            "POST",
            format!("/api/projects/{project}/git/reconcile"),
            Some(json!({"resolutions": []})),
        ),
    ];
    for (method, path, body) in &endpoints {
        let mut req = guest.request(
            reqwest::Method::from_bytes(method.as_bytes()).unwrap(),
            format!("{base}{path}"),
        );
        if let Some(b) = body {
            req = req.json(b);
        }
        let status = req.send().await.unwrap().status();
        assert_eq!(
            status, 401,
            "guest unexpectedly got {status} on {method} {path}"
        );
    }

    // Viewer & commenter can read GET /git (without token), but are forbidden (403) on all mutations.
    for (label, client) in [("viewer", &viewer), ("commenter", &commenter)] {
        let res = client
            .get(format!("{base}/api/projects/{project}/git"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200, "{label} GET /git");
        let st: Value = res.json().await.unwrap();
        assert_eq!(st["connected"], true);
        assert_eq!(st["has_token"], true);
        assert!(!st.to_string().contains("ghp_hidden"));

        for (method, path, body) in endpoints.iter().skip(1) {
            let mut req = client.request(
                reqwest::Method::from_bytes(method.as_bytes()).unwrap(),
                format!("{base}{path}"),
            );
            if let Some(b) = body {
                req = req.json(b);
            }
            let status = req.send().await.unwrap().status();
            assert_eq!(
                status, 403,
                "{label} unexpectedly got {status} on {method} {path}"
            );
        }
    }

    // Editor cannot connect or disconnect (403), but CAN pull, push, and reconcile!
    assert_eq!(
        editor
            .post(format!("{base}/api/projects/{project}/git"))
            .json(&json!({"repo_url": repo_url, "branch": "main"}))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        editor
            .delete(format!("{base}/api/projects/{project}/git"))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let git_url = format!("{base}/api/projects/{project}/git");
    let (code, pull) = post(&editor, format!("{git_url}/pull"), json!({})).await;
    assert_eq!(code, 200, "{pull}");
    // Leaving a file out would count it as merged without anybody deciding.
    let (code, body) = post(
        &editor,
        format!("{git_url}/reconcile"),
        json!({"resolutions": []}),
    )
    .await;
    assert_eq!(
        (code, &body["code"]),
        (400, &json!("invalid_field")),
        "{body}"
    );
    take_github_side(&editor, base, &project, &pull).await;
    assert_eq!(
        editor
            .post(format!("{base}/api/projects/{project}/git/push"))
            .json(&json!({"message": "Editor push"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        editor
            .post(format!("{base}/api/projects/{project}/git/reconcile"))
            .json(&json!({"resolutions": []}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
}

/// An owner replaces the saved token without disconnecting; after the server
/// lost its key, sync says so until a token is entered again.
#[tokio::test]
async fn a_saved_token_can_be_replaced_and_a_lost_key_is_explained() {
    let (_tmp, _bare, url) = init_bare_with_files(&[("main.typ", "Hello")]);
    let dir = tempfile::tempdir().unwrap();
    let project;
    {
        let server = InProcess::start_with_local_git(dir.path()).await;
        let (client, _) = sign_up(&server.base).await;
        project = project_of(&client, &server.base, "Hello").await;
        let git = format!("{}/api/projects/{project}/git", server.base);
        let put = |token: &str| {
            client
                .put(format!("{git}/token"))
                .json(&json!({ "token": token }))
                .send()
        };
        assert_eq!(put("first").await.unwrap().status(), 404);
        let res = client
            .post(&git)
            .json(&json!({"repo_url": url, "token": "first"}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        for bad in ["", "two words"] {
            assert_eq!(put(bad).await.unwrap().status(), 400, "{bad}");
        }
        let text = put("second").await.unwrap().text().await.unwrap();
        assert!(!text.contains("second"), "{text}");
        let status: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(status["has_token"], true);
        assert_eq!(status["token_unreadable"], false);
    }
    {
        use nisaba_server::store::{SavedToken, Store, default_key_file};
        let store = Store::open_shared(dir.path()).unwrap();
        let saved = store.get_project_git(&project).unwrap().unwrap();
        assert!(saved.token == SavedToken::Ready("second".into()));
        std::fs::remove_file(default_key_file(dir.path())).unwrap();
    }
    let copy = tempfile::tempdir().unwrap();
    {
        let conn = rusqlite::Connection::open(dir.path().join("nisaba.db")).unwrap();
        conn.execute("VACUUM INTO ?1", [copy.path().join("nisaba.db").to_str()])
            .unwrap();
    }
    let server = InProcess::start_with_local_git(copy.path()).await;
    let (client, _) = log_in(&server.base).await;
    let git = format!("{}/api/projects/{project}/git", server.base);
    let status: Value = client.get(&git).send().await.unwrap().json().await.unwrap();
    assert_eq!(status["token_unreadable"], true);
    let res = client.post(format!("{git}/pull")).send().await.unwrap();
    assert!(!res.status().is_success());
    let text = res.text().await.unwrap();
    assert!(text.contains("enter a token again"), "{text}");
    let res = client
        .put(format!("{git}/token"))
        .json(&json!({"token": "third"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let res = client.post(format!("{git}/pull")).send().await.unwrap();
    assert_eq!(res.status(), 200, "{}", res.text().await.unwrap());
}
