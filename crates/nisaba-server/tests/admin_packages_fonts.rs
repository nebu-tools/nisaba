//! Administration endpoints for the package cache and server fonts.

mod common;

use std::io::Write as _;

use common::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

async fn mock_registry() -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let mut tar = tar::Builder::new(Vec::new());
    for (path, data) in [
        (
            "typst.toml",
            "[package]\nname = \"shells\"\nversion = \"0.1.0\"\nentrypoint = \"lib.typ\"\n",
        ),
        ("lib.typ", "#let whelk = [Whelk]"),
    ] {
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, path, data.as_bytes()).unwrap();
    }
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&tar.into_inner().unwrap()).unwrap();
    let body = gz.finish().unwrap();
    let task = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let body = body.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let found =
                    String::from_utf8_lossy(&buf[..n]).contains("/preview/shells-0.1.0.tar.gz");
                let head = if found {
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    )
                } else {
                    "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                        .into()
                };
                let _ = socket.write_all(head.as_bytes()).await;
                if found {
                    let _ = socket.write_all(&body).await;
                }
            });
        }
    });
    (url, task)
}

#[tokio::test]
async fn admin_endpoints_reject_non_admins() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;

    let (admin, _) = sign_up(base).await;
    let res = admin
        .post(format!("{base}/api/admin/users"))
        .json(&json!({"email": "member@example.org", "name": "Member", "password": PASSWORD}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let (member, _) = log_in_as(base, "member@example.org").await;

    for (method, path, body) in [
        (reqwest::Method::GET, "/api/admin/packages", None),
        (
            reqwest::Method::POST,
            "/api/admin/packages",
            Some(json!({"spec": "@preview/shells:0.1.0"})),
        ),
        (
            reqwest::Method::DELETE,
            "/api/admin/packages/preview/shells/0.1.0",
            None,
        ),
        (reqwest::Method::GET, "/api/admin/fonts", None),
    ] {
        let mut req = member.request(method, format!("{base}{path}"));
        if let Some(body) = body {
            req = req.json(&body);
        }
        let res = req.send().await.unwrap();
        assert_eq!(res.status(), 403, "{path}");
    }
}

#[tokio::test]
async fn admin_packages_list_add_and_delete() {
    let dir = tempfile::tempdir().unwrap();
    let (registry_url, _registry) = mock_registry().await;
    let server = Server::start_with(dir.path(), &["--package-registry", &registry_url]);
    let base = &server.base;
    let (admin, _) = sign_up(base).await;

    // Initially empty list with download_enabled = true.
    let initial: Value = admin
        .get(format!("{base}/api/admin/packages"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(initial["download_enabled"], true);
    assert_eq!(initial["registry"], registry_url);
    assert_eq!(initial["packages"], json!([]));

    // Invalid spec -> 400 invalid_field on `spec`.
    let bad = admin
        .post(format!("{base}/api/admin/packages"))
        .json(&json!({"spec": "not-a-spec"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 400);
    let bad_body: Value = bad.json().await.unwrap();
    assert_eq!(bad_body["code"], "invalid_field");
    assert_eq!(bad_body["field"], "spec");

    // Missing package in registry -> 404.
    let missing = admin
        .post(format!("{base}/api/admin/packages"))
        .json(&json!({"spec": "@preview/unknown:0.1.0"}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 404);

    // Valid package -> 201 Created, then listed.
    let added = admin
        .post(format!("{base}/api/admin/packages"))
        .json(&json!({"spec": "@preview/shells:0.1.0"}))
        .send()
        .await
        .unwrap();
    assert_eq!(added.status(), 201);
    let added_body: Value = added.json().await.unwrap();
    assert_eq!(added_body["namespace"], "preview");
    assert_eq!(added_body["name"], "shells");
    assert_eq!(added_body["version"], "0.1.0");
    assert!(added_body["size"].as_u64().unwrap() > 0);

    let listed: Value = admin
        .get(format!("{base}/api/admin/packages"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["packages"].as_array().unwrap().len(), 1);
    assert_eq!(listed["packages"][0]["name"], "shells");

    // Invalid spec components on delete -> 400.
    let bad_del = admin
        .delete(format!("{base}/api/admin/packages/preview/shells/badver"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_del.status(), 400);

    // Delete existing -> 204, delete again -> 404.
    let del = admin
        .delete(format!("{base}/api/admin/packages/preview/shells/0.1.0"))
        .send()
        .await
        .unwrap();
    assert_eq!(del.status(), 204);

    let del_again = admin
        .delete(format!("{base}/api/admin/packages/preview/shells/0.1.0"))
        .send()
        .await
        .unwrap();
    assert_eq!(del_again.status(), 404);
}

#[tokio::test]
async fn admin_packages_respects_no_package_downloads_and_unreachable_registry() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start_with(dir.path(), &["--no-package-downloads"]);
    let base = &server.base;
    let (admin, _) = sign_up(base).await;

    let listed: Value = admin
        .get(format!("{base}/api/admin/packages"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["download_enabled"], false);

    let res = admin
        .post(format!("{base}/api/admin/packages"))
        .json(&json!({"spec": "@preview/shells:0.1.0"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    let body: Value = res.json().await.unwrap();
    assert_eq!(body["code"], "forbidden");
    drop(server);

    // Unreachable registry -> 502 package_unavailable.
    let dir2 = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = listener.local_addr().unwrap().port();
    drop(listener);
    let dead_url = format!("http://127.0.0.1:{dead_port}");
    let server2 = Server::start_with(dir2.path(), &["--package-registry", &dead_url]);
    let (admin2, _) = sign_up(&server2.base).await;
    let res = admin2
        .post(format!("{}/api/admin/packages", server2.base))
        .json(&json!({"spec": "@preview/shells:0.1.0"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 502);
    let body: Value = res.json().await.unwrap();
    assert_eq!(body["code"], "package_unavailable");
}

#[tokio::test]
async fn admin_fonts_reports_custom_and_bundled_fonts() {
    let dir = tempfile::tempdir().unwrap();
    let fonts_dir = dir.path().join("fonts");
    std::fs::create_dir_all(&fonts_dir).unwrap();
    // Copy one bundled font file into DATA/fonts so the server loads it as a custom font.
    let sample_dir =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/public/fonts");
    let sample_font = std::fs::read_dir(&sample_dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| matches!(e, "ttf" | "otf"))
        })
        .expect("a bundled font file in web/public/fonts");
    let ext = sample_font.extension().unwrap().to_str().unwrap();
    let custom_name = format!("custom-test.{ext}");
    std::fs::copy(&sample_font, fonts_dir.join(&custom_name)).unwrap();

    let server = Server::start(dir.path());
    let (admin, _) = sign_up(&server.base).await;
    let res = admin
        .get(format!("{}/api/admin/fonts", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let body: Value = res.json().await.unwrap();
    let custom = body["custom"].as_array().unwrap();
    let bundled = body["bundled"].as_array().unwrap();
    assert!(!custom.is_empty(), "expected custom font in {body}");
    assert_eq!(custom[0]["file"], custom_name);
    assert!(custom[0]["size"].as_u64().unwrap() > 0);
    assert!(!bundled.is_empty(), "expected bundled fonts in {body}");
    assert!(
        bundled
            .iter()
            .any(|f| f["family"].as_str().unwrap_or("").contains("Libertinus")),
        "expected Libertinus in bundled fonts"
    );
}

#[tokio::test]
async fn guests_cannot_trigger_package_downloads_but_can_read_cached_packages() {
    let dir = tempfile::tempdir().unwrap();
    let (registry_url, _registry) = mock_registry().await;
    let server = Server::start_with(dir.path(), &["--package-registry", &registry_url]);
    let base = &server.base;
    let (admin, _) = sign_up(base).await;
    let project = new_project(&admin, base).await;

    // Create a viewer share link and join as a guest.
    let link: Value = admin
        .post(format!("{base}/api/projects/{project}/share-links"))
        .json(&json!({"role": "viewer", "label": "Reader"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = link["token"].as_str().unwrap();
    let guest = browser(base);
    let joined = guest
        .post(format!("{base}/api/share/{token}/join"))
        .json(&json!({"name": "Guest Reader"}))
        .send()
        .await
        .unwrap();
    assert_eq!(joined.status(), 200);

    // Uncached package: guest gets 404 (cannot trigger upstream download).
    let miss = guest
        .get(format!("{base}/packages/preview/shells/0.1.0.tar.gz"))
        .send()
        .await
        .unwrap();
    assert_eq!(miss.status(), 404);

    // Signed-in user fetches the package, populating the cache.
    let fetched = admin
        .get(format!("{base}/packages/preview/shells/0.1.0.tar.gz"))
        .send()
        .await
        .unwrap();
    assert_eq!(fetched.status(), 200);

    // Now the guest can read the cached package.
    let hit = guest
        .get(format!("{base}/packages/preview/shells/0.1.0.tar.gz"))
        .send()
        .await
        .unwrap();
    assert_eq!(hit.status(), 200);
}
