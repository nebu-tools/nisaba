//! Integration tests for N8: invitations, password-reset links, optional OIDC
//! (Authorization Code + PKCE S256 with a real local mock provider), legacy
//! schema migration, and log hygiene.

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use common::*;
use futures_util::StreamExt as _;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair as _};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_tungstenite::tungstenite::Message;

/// Migrating a legacy database where `users.password_hash` had `NOT NULL`
/// preserves every existing row and foreign key and allows OIDC-only users
/// with `password_hash = NULL`.
#[test]
fn migrates_legacy_not_null_password_hash() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("nisaba.db");
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE users (
               id TEXT PRIMARY KEY,
               email TEXT NOT NULL UNIQUE,
               name TEXT NOT NULL,
               password_hash TEXT NOT NULL,
               is_admin INTEGER NOT NULL DEFAULT 0,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE projects (
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL
             );
             CREATE TABLE members (
               project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
               user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               role TEXT NOT NULL,
               PRIMARY KEY (project_id, user_id)
             );
             INSERT INTO users VALUES ('u1', 'a@example.org', 'Alice', 'hash1', 1, 100);
             INSERT INTO projects VALUES ('p1', 'Proj', 100, 100);
             INSERT INTO members VALUES ('p1', 'u1', 'owner');",
        )
        .unwrap();
    }
    let store = nisaba_server::store::Store::open(dir.path()).unwrap();
    let accounts = store.accounts().unwrap();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].email, "a@example.org");
    assert_eq!(store.projects_for("u1").unwrap().len(), 1);

    // OIDC-only user with NULL password_hash inserts cleanly.
    let oidc_user = nisaba_server::api::User {
        id: "u2".into(),
        email: "oidc@example.org".into(),
        name: "OIDC User".into(),
        is_admin: false,
        has_password: false,
    };
    store
        .create_oidc_user_and_session(&oidc_user, "https://idp.example.org", "sub-1", "sess-tok")
        .unwrap()
        .unwrap();
    assert!(store.password_hash("u2").unwrap().is_none());
    assert_eq!(
        store
            .find_identity("https://idp.example.org", "sub-1")
            .unwrap()
            .unwrap()
            .id,
        "u2"
    );
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "end-to-end invitation flow")]
async fn invitations_owner_only_single_use_upgrade_and_revoke() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;

    let (owner, _) = sign_up(base).await;
    let project = project_of(&owner, base, "= Invite test").await;

    // Create a viewer user and add them to the project.
    let res = owner
        .post(format!("{base}/api/admin/users"))
        .json(&json!({"email": "viewer@example.org", "name": "Viewer", "password": PASSWORD}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let viewer_user: Value = res.json().await.unwrap();
    let viewer_id = viewer_user["id"].as_str().unwrap().to_owned();
    assert_eq!(
        owner
            .post(format!("{base}/api/projects/{project}/members"))
            .json(&json!({"email": "viewer@example.org", "role": "viewer"}))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
    let (viewer, _) = log_in_as(base, "viewer@example.org").await;

    // Non-owner cannot create, list, or revoke invitations.
    assert_eq!(
        viewer
            .post(format!("{base}/api/projects/{project}/invitations"))
            .json(&json!({"role": "editor"}))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        viewer
            .get(format!("{base}/api/projects/{project}/invitations"))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    // Owner creates an invitation and lists it; no token/hash leaked.
    let res = owner
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "editor"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let created: Value = res.json().await.unwrap();
    let inv_id = created["id"].as_str().unwrap().to_owned();
    let inv_url = created["url"].as_str().unwrap().to_owned();
    let inv_token = inv_url.rsplit('/').next().unwrap().to_owned();
    assert!(inv_url.starts_with(&format!("{base}/invite/")));

    let list: Vec<Value> = owner
        .get(format!("{base}/api/projects/{project}/invitations"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list.len(), 1);
    let list_json = serde_json::to_string(&list).unwrap();
    assert!(!list_json.contains(&inv_token));
    assert_eq!(list[0]["status"], "valid");

    // Public GET returns metadata.
    let anon = browser(base);
    let info: Value = anon
        .get(format!("{base}/api/invitations/{inv_token}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["project_id"], project);
    assert_eq!(info["role"], "editor");
    assert_eq!(info["status"], "valid");

    // Unknown token -> 404.
    assert_eq!(
        anon.get(format!("{base}/api/invitations/does-not-exist"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    // Signed-in viewer accepts editor invite -> upgraded to editor!
    let res = viewer
        .post(format!("{base}/api/invitations/{inv_token}/accept"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let accepted: Value = res.json().await.unwrap();
    assert_eq!(accepted["project_id"], project);
    assert_eq!(accepted["role"], "editor");

    // Cannot revoke a used invitation (410).
    assert_eq!(
        owner
            .delete(format!(
                "{base}/api/projects/{project}/invitations/{inv_id}"
            ))
            .send()
            .await
            .unwrap()
            .status(),
        410
    );

    // Signed-in owner accepting a viewer invite is NEVER demoted!
    let created2: Value = owner
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "viewer"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tok2 = created2["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();
    let accepted2: Value = owner
        .post(format!("{base}/api/invitations/{tok2}/accept"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(accepted2["role"], "owner");

    // Revoking an unused invitation works and makes GET 404.
    let created3: Value = owner
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "commenter"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id3 = created3["id"].as_str().unwrap();
    let tok3 = created3["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap();
    assert_eq!(
        owner
            .delete(format!("{base}/api/projects/{project}/invitations/{id3}"))
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    assert_eq!(
        anon.get(format!("{base}/api/invitations/{tok3}"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    // Signed-out register mode + email collision does NOT consume invite.
    let created4: Value = owner
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "commenter"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tok4 = created4["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();
    let dup = anon
        .post(format!("{base}/api/invitations/{tok4}/accept"))
        .json(&json!({
            "mode": "register",
            "name": "Dup",
            "email": "viewer@example.org",
            "password": PASSWORD
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dup.status(), 409);

    // Same invitation still works for a fresh email.
    let newbie = browser(base);
    let reg = newbie
        .post(format!("{base}/api/invitations/{tok4}/accept"))
        .json(&json!({
            "mode": "register",
            "name": "Newbie",
            "email": "newbie@example.org",
            "password": PASSWORD
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg.status(), 200);
    let sess: Value = newbie
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess["user"]["email"], "newbie@example.org");

    // Signed-out login mode accepts invite and upgrades role.
    let created5: Value = owner
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "editor"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tok5 = created5["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();
    let fresh_client = browser(base);
    let login_res = fresh_client
        .post(format!("{base}/api/invitations/{tok5}/accept"))
        .json(&json!({
            "mode": "login",
            "email": "newbie@example.org",
            "password": PASSWORD
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(login_res.status(), 200);
    let login_acc: Value = login_res.json().await.unwrap();
    assert_eq!(login_acc["role"], "editor");

    // Concurrent single-use atomicity: 8 racing accepts -> exactly 1 succeeds (200), 7 get 410.
    let created6: Value = owner
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "viewer"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tok6 = created6["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();
    let mut handles = Vec::new();
    for _ in 0..8 {
        let client = viewer.clone();
        let url = format!("{base}/api/invitations/{tok6}/accept");
        handles.push(tokio::spawn(async move {
            client
                .post(url)
                .json(&json!({}))
                .send()
                .await
                .unwrap()
                .status()
                .as_u16()
        }));
    }
    let mut statuses = Vec::new();
    for h in handles {
        statuses.push(h.await.unwrap());
    }
    assert_eq!(
        statuses.iter().filter(|&&s| s == 200).count(),
        1,
        "statuses: {statuses:?}"
    );
    assert_eq!(
        statuses.iter().filter(|&&s| s == 410).count(),
        7,
        "statuses: {statuses:?}"
    );

    // Expired invitation returns status=expired on GET and 410 on accept.
    let created7: Value = owner
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "viewer"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id7 = created7["id"].as_str().unwrap().to_owned();
    let tok7 = created7["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();
    {
        let conn = rusqlite::Connection::open(dir.path().join("nisaba.db")).unwrap();
        conn.execute(
            "UPDATE invitations SET expires_at = 1 WHERE id = ?1",
            [&id7],
        )
        .unwrap();
    }
    let exp_info: Value = anon
        .get(format!("{base}/api/invitations/{tok7}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(exp_info["status"], "expired");
    assert_eq!(
        viewer
            .post(format!("{base}/api/invitations/{tok7}/accept"))
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        410
    );
    let _ = viewer_id;
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "end-to-end password-reset flow")]
async fn password_reset_invalidates_sessions_and_closes_sync_sockets_with_4401() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;

    let (admin, _) = sign_up(base).await;
    let project = project_of(&admin, base, "= Reset test").await;
    let res = admin
        .post(format!("{base}/api/admin/users"))
        .json(&json!({"email": "bob@example.org", "name": "Bob", "password": PASSWORD}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let bob_user: Value = res.json().await.unwrap();
    let bob_id = bob_user["id"].as_str().unwrap().to_owned();
    assert_eq!(
        admin
            .post(format!("{base}/api/projects/{project}/members"))
            .json(&json!({"email": "bob@example.org", "role": "editor"}))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );

    let (bob, bob_cookie) = log_in_as(base, "bob@example.org").await;

    // Non-admin cannot create reset links.
    assert_eq!(
        bob.post(format!("{base}/api/admin/users/{bob_id}/reset-link"))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    // Open a live sync socket as Bob.
    let mut peer = Peer::connect(base, &bob_cookie, &project, 55).await;

    // Admin generates a password-reset link.
    let res = admin
        .post(format!("{base}/api/admin/users/{bob_id}/reset-link"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let link: Value = res.json().await.unwrap();
    let reset_url = link["url"].as_str().unwrap();
    let reset_tok = reset_url.rsplit('/').next().unwrap().to_owned();

    // Public GET returns user_name and expires_at.
    let anon = browser(base);
    let info: Value = anon
        .get(format!("{base}/api/password-resets/{reset_tok}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["user_name"], "Bob");

    // Complete password reset.
    let new_pw = "brand new secure passphrase";
    let res = anon
        .post(format!("{base}/api/password-resets/{reset_tok}"))
        .json(&json!({"password": new_pw}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let reset_user: Value = res.json().await.unwrap();
    assert_eq!(reset_user["id"], bob_id);

    // Bob's open sync socket closes with 4401!
    let close_code = loop {
        match tokio::time::timeout(Duration::from_secs(5), peer.ws.next())
            .await
            .unwrap()
        {
            Some(Ok(Message::Close(frame))) => break frame.map(|f| u16::from(f.code)),
            Some(Ok(_)) => {}
            other => panic!("expected close 4401, got {other:?}"),
        }
    };
    assert_eq!(close_code, Some(4401));

    // Bob's old session is invalidated; anon now holds a fresh valid session.
    let old_sess: Value = bob
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(old_sess["user"].is_null());
    let new_sess: Value = anon
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(new_sess["user"]["id"], bob_id);

    // Old password fails, new password works.
    assert_eq!(
        try_log_in(base, "bob@example.org", PASSWORD).await.status(),
        401
    );
    assert_eq!(
        try_log_in(base, "bob@example.org", new_pw).await.status(),
        200
    );

    // Reusing the reset token fails with 410.
    assert_eq!(
        anon.get(format!("{base}/api/password-resets/{reset_tok}"))
            .send()
            .await
            .unwrap()
            .status(),
        410
    );
    assert_eq!(
        anon.post(format!("{base}/api/password-resets/{reset_tok}"))
            .json(&json!({"password": "another long passphrase"}))
            .send()
            .await
            .unwrap()
            .status(),
        410
    );
}

/// Real local mock OIDC provider with ES256 signing, PKCE S256 verification,
/// discovery, and JWKS endpoints.
struct MockOidc {
    issuer: String,
    state: Arc<Mutex<MockOidcState>>,
    _task: tokio::task::JoinHandle<()>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MockTokenAuth {
    Basic,
    Post,
    None,
}

struct MockOidcState {
    issuer: String,
    expected_client_id: String,
    expected_client_secret: String,
    /// Value advertised in `token_endpoint_auth_methods_supported` (`None` omits the field,
    /// which defaults to `["client_secret_basic"]` per OIDC Discovery §3).
    auth_methods_supported: Option<Vec<String>>,
    /// Which token endpoint authentication mode `/token` enforces.
    token_auth: MockTokenAuth,
    key: EcdsaKeyPair,
    wrong_key: EcdsaKeyPair,
    /// Next identity to issue on `/token`.
    next_sub: String,
    next_email: Option<String>,
    next_name: Option<String>,
    /// Optional fault injection.
    tamper_nonce: bool,
    tamper_sig: bool,
    /// Issued auth codes -> (nonce, `code_challenge`).
    codes: HashMap<String, (String, String)>,
}

impl MockOidc {
    async fn start(client_id: &str, client_secret: &str) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let issuer = format!("http://{addr}");
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .unwrap();
        let pkcs8_bad =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let wrong_key =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8_bad.as_ref(), &rng)
                .unwrap();

        let state = Arc::new(Mutex::new(MockOidcState {
            issuer: issuer.clone(),
            expected_client_id: client_id.into(),
            expected_client_secret: client_secret.into(),
            auth_methods_supported: None,
            token_auth: MockTokenAuth::Basic,
            key,
            wrong_key,
            next_sub: "oidc-sub-1".into(),
            next_email: Some("sso-user@example.org".into()),
            next_name: Some("SSO Person".into()),
            tamper_nonce: false,
            tamper_sig: false,
            codes: HashMap::new(),
        }));

        let app = Router::new()
            .route("/.well-known/openid-configuration", get(mock_discovery))
            .route("/jwks", get(mock_jwks))
            .route("/token", post(mock_token))
            .with_state(state.clone());

        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            issuer,
            state,
            _task: task,
        }
    }

    fn set_user(&self, sub: &str, email: Option<&str>, name: Option<&str>) {
        let mut s = self.state.lock().unwrap();
        s.next_sub = sub.into();
        s.next_email = email.map(str::to_owned);
        s.next_name = name.map(str::to_owned);
        s.tamper_nonce = false;
        s.tamper_sig = false;
    }

    /// Simulates the user authenticating at the `IdP`'s authorization URL and
    /// returns the authorization `code` and `state` to pass to `/api/oidc/callback`.
    fn authorize(&self, auth_url: &str) -> (String, String) {
        let parsed = url::Url::parse(auth_url).unwrap();
        let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        assert_eq!(
            params.get("response_type").map(String::as_str),
            Some("code")
        );
        assert_eq!(
            params.get("code_challenge_method").map(String::as_str),
            Some("S256")
        );
        let state = params["state"].clone();
        let nonce = params["nonce"].clone();
        let challenge = params["code_challenge"].clone();
        let code = format!("auth-code-{}", rand::random::<u64>());
        self.state
            .lock()
            .unwrap()
            .codes
            .insert(code.clone(), (nonce, challenge));
        (code, state)
    }
}

async fn mock_discovery(State(state): State<Arc<Mutex<MockOidcState>>>) -> Json<Value> {
    let s = state.lock().unwrap();
    let issuer = s.issuer.clone();
    let mut doc = json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/authorize"),
        "token_endpoint": format!("{issuer}/token"),
        "jwks_uri": format!("{issuer}/jwks"),
    });
    if let Some(ref methods) = s.auth_methods_supported {
        doc["token_endpoint_auth_methods_supported"] = json!(methods);
    }
    Json(doc)
}

async fn mock_jwks(State(state): State<Arc<Mutex<MockOidcState>>>) -> Json<Value> {
    let s = state.lock().unwrap();
    let pub_bytes = s.key.public_key().as_ref();
    Json(json!({
        "keys": [{
            "kty": "EC",
            "use": "sig",
            "kid": "mock-k1",
            "crv": "P-256",
            "x": URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]),
            "y": URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]),
        }]
    }))
}

async fn mock_token(
    State(state): State<Arc<Mutex<MockOidcState>>>,
    headers: HeaderMap,
    body: String,
) -> axum::response::Response {
    let params: HashMap<String, String> = url::form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect();
    let mut s = state.lock().unwrap();
    match s.token_auth {
        MockTokenAuth::Basic => {
            if params.contains_key("client_secret") {
                return (StatusCode::BAD_REQUEST, "unexpected client_secret in body")
                    .into_response();
            }
            let encoded_id: String =
                url::form_urlencoded::byte_serialize(s.expected_client_id.as_bytes()).collect();
            let encoded_secret: String =
                url::form_urlencoded::byte_serialize(s.expected_client_secret.as_bytes()).collect();
            let expected_hdr = format!(
                "Basic {}",
                BASE64_STANDARD.encode(format!("{encoded_id}:{encoded_secret}").as_bytes())
            );
            let got_hdr = headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok());
            if got_hdr != Some(expected_hdr.as_str()) {
                return (StatusCode::UNAUTHORIZED, "bad basic auth").into_response();
            }
        }
        MockTokenAuth::Post => {
            if headers.contains_key(header::AUTHORIZATION) {
                return (StatusCode::BAD_REQUEST, "unexpected authorization header")
                    .into_response();
            }
            if params.get("client_id").map(String::as_str) != Some(s.expected_client_id.as_str())
                || params.get("client_secret").map(String::as_str)
                    != Some(s.expected_client_secret.as_str())
            {
                return (StatusCode::UNAUTHORIZED, "bad client credentials").into_response();
            }
        }
        MockTokenAuth::None => {
            if headers.contains_key(header::AUTHORIZATION) {
                return (StatusCode::BAD_REQUEST, "unexpected authorization header")
                    .into_response();
            }
            if params.contains_key("client_secret") {
                return (StatusCode::BAD_REQUEST, "unexpected client_secret in body")
                    .into_response();
            }
            if params.get("client_id").map(String::as_str) != Some(s.expected_client_id.as_str()) {
                return (StatusCode::UNAUTHORIZED, "bad client_id").into_response();
            }
        }
    }
    let Some(code) = params.get("code") else {
        return (StatusCode::BAD_REQUEST, "missing code").into_response();
    };
    let Some((nonce, expected_challenge)) = s.codes.remove(code) else {
        return (StatusCode::BAD_REQUEST, "unknown code").into_response();
    };
    let Some(verifier) = params.get("code_verifier") else {
        return (StatusCode::BAD_REQUEST, "missing verifier").into_response();
    };
    let actual_challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    if actual_challenge != expected_challenge {
        return (StatusCode::BAD_REQUEST, "PKCE mismatch").into_response();
    }
    let now = nisaba_server::store::now_secs();
    let header = json!({"alg": "ES256", "kid": "mock-k1"});
    let claims = json!({
        "iss": s.issuer,
        "sub": s.next_sub,
        "aud": s.expected_client_id,
        "exp": now + 300,
        "iat": now,
        "nonce": if s.tamper_nonce { "wrong-nonce".to_owned() } else { nonce },
        "email": s.next_email,
        "name": s.next_name,
    });
    let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
    let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
    let input = format!("{h}.{p}");
    let rng = SystemRandom::new();
    let signer = if s.tamper_sig { &s.wrong_key } else { &s.key };
    let sig = signer.sign(&rng, input.as_bytes()).unwrap();
    let id_token = format!("{input}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()));
    Json(json!({
        "access_token": "unused",
        "token_type": "Bearer",
        "id_token": id_token,
    }))
    .into_response()
}

fn no_redirect_client(base: &str) -> reqwest::Client {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("origin", base.parse().unwrap());
    reqwest::Client::builder()
        .cookie_store(true)
        .default_headers(headers)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

async fn run_oidc_flow(
    client: &reqwest::Client,
    base: &str,
    idp: &MockOidc,
    invite: Option<&str>,
) -> reqwest::Response {
    let start_url = match invite {
        Some(tok) => format!("{base}/api/oidc/start?invite={tok}"),
        None => format!("{base}/api/oidc/start"),
    };
    let start_res = client.get(&start_url).send().await.unwrap();
    assert_eq!(start_res.status(), 302);
    let auth_url = start_res.headers()["location"].to_str().unwrap().to_owned();
    let (code, state) = idp.authorize(&auth_url);
    client
        .get(format!(
            "{base}/api/oidc/callback?code={code}&state={state}"
        ))
        .send()
        .await
        .unwrap()
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "end-to-end OIDC PKCE flow")]
async fn oidc_full_pkce_flow_and_security_checks() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;

    let (admin, _) = sign_up(base).await;
    let project = project_of(&admin, base, "= OIDC project").await;
    let idp = MockOidc::start("nisaba-client", "super-secret-oidc-key").await;

    // Initially OIDC is disabled on /api/session and /api/admin/oidc.
    let sess: Value = admin
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess["oidc_enabled"], false);

    // Configure OIDC (open_signup = false).
    let res = admin
        .put(format!("{base}/api/admin/oidc"))
        .json(&json!({
            "issuer": idp.issuer,
            "client_id": "nisaba-client",
            "client_secret": "super-secret-oidc-key",
            "open_signup": false,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let cfg: Value = res.json().await.unwrap();
    assert_eq!(cfg["enabled"], true);
    assert_eq!(cfg["client_secret_set"], true);
    assert!(
        !serde_json::to_string(&cfg)
            .unwrap()
            .contains("super-secret-oidc-key")
    );

    let sess: Value = admin
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess["oidc_enabled"], true);

    // 1. Unknown user without invite when open_signup=false -> blocked with invitation_required.
    let visitor = no_redirect_client(base);
    let cb = run_oidc_flow(&visitor, base, &idp, None).await;
    assert_eq!(cb.status(), 302);
    assert_eq!(
        cb.headers()["location"].to_str().unwrap(),
        "/?oidc_error=invitation_required"
    );
    let s: Value = visitor
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(s["user"].is_null());

    // 2. Unknown user with valid invite -> account created (password_hash=NULL), joined project!
    let inv: Value = admin
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "editor"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let inv_tok = inv["url"].as_str().unwrap().rsplit('/').next().unwrap();
    let cb = run_oidc_flow(&visitor, base, &idp, Some(inv_tok)).await;
    assert_eq!(cb.status(), 302);
    assert_eq!(
        cb.headers()["location"].to_str().unwrap(),
        format!("/p/{project}")
    );
    let s: Value = visitor
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s["user"]["email"], "sso-user@example.org");
    assert_eq!(s["user"]["name"], "SSO Person");

    // Local password login for OIDC-only user fails safely with 401.
    assert_eq!(
        try_log_in(base, "sso-user@example.org", PASSWORD)
            .await
            .status(),
        401
    );
    // Password change on OIDC-only user returns clear error.
    let pw_change = visitor
        .post(format!("{base}/api/account/password"))
        .json(&json!({"current_password": PASSWORD, "new_password": "new long password"}))
        .send()
        .await
        .unwrap();
    assert_eq!(pw_change.status(), 401);

    // 3. Returning OIDC user signs in without an invite even when open_signup=false!
    let returning = no_redirect_client(base);
    let cb = run_oidc_flow(&returning, base, &idp, None).await;
    assert_eq!(cb.status(), 302);
    assert_eq!(cb.headers()["location"].to_str().unwrap(), "/");
    let s: Value = returning
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s["user"]["email"], "sso-user@example.org");

    // 4. Enable open_signup (omitting client_secret preserves the existing secret!).
    let res = admin
        .put(format!("{base}/api/admin/oidc"))
        .json(&json!({
            "issuer": idp.issuer,
            "client_id": "nisaba-client",
            "open_signup": true,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let cfg: Value = res.json().await.unwrap();
    assert_eq!(cfg["client_secret_set"], true);
    assert_eq!(cfg["open_signup"], true);

    idp.set_user("oidc-sub-open", Some("open@example.org"), Some("Open User"));
    let open_client = no_redirect_client(base);
    let cb = run_oidc_flow(&open_client, base, &idp, None).await;
    assert_eq!(cb.status(), 302);
    assert_eq!(cb.headers()["location"].to_str().unwrap(), "/");
    let s: Value = open_client
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s["user"]["email"], "open@example.org");

    // 5. Unknown OIDC identity with email matching existing local user is NEVER silently linked.
    idp.set_user("oidc-sub-collision", Some("a@example.org"), Some("Spoofer"));
    let spoofer = no_redirect_client(base);
    let cb = run_oidc_flow(&spoofer, base, &idp, None).await;
    assert_eq!(cb.status(), 302);
    assert_eq!(
        cb.headers()["location"].to_str().unwrap(),
        "/?oidc_error=email_taken"
    );

    // 6. Security rejections: missing binding cookie, bad nonce, bad signature.
    idp.set_user("oidc-sub-sec", Some("sec@example.org"), Some("Sec"));
    let c1 = no_redirect_client(base);
    let start_res = c1
        .get(format!("{base}/api/oidc/start"))
        .send()
        .await
        .unwrap();
    let (code, state) = idp.authorize(start_res.headers()["location"].to_str().unwrap());
    // Call callback from a different client without the binding cookie -> invalid_state.
    let c2 = no_redirect_client(base);
    let cb = c2
        .get(format!(
            "{base}/api/oidc/callback?code={code}&state={state}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(
        cb.headers()["location"].to_str().unwrap(),
        "/?oidc_error=invalid_state"
    );

    // Bad nonce -> auth_failed.
    idp.state.lock().unwrap().tamper_nonce = true;
    let cb = run_oidc_flow(&c1, base, &idp, None).await;
    assert_eq!(
        cb.headers()["location"].to_str().unwrap(),
        "/?oidc_error=auth_failed"
    );

    // Bad JWT signature -> auth_failed.
    {
        let mut s = idp.state.lock().unwrap();
        s.tamper_nonce = false;
        s.tamper_sig = true;
    }
    let cb = run_oidc_flow(&c1, base, &idp, None).await;
    assert_eq!(
        cb.headers()["location"].to_str().unwrap(),
        "/?oidc_error=auth_failed"
    );

    // Delete OIDC config -> disabled again.
    assert_eq!(
        admin
            .delete(format!("{base}/api/admin/oidc"))
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    let sess: Value = admin
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess["oidc_enabled"], false);
}

/// Verifies that debug logs hold no invitation tokens, password-reset tokens,
/// OIDC client secrets, authorization codes, ID tokens, or email addresses.
#[tokio::test]
#[expect(clippy::too_many_lines, reason = "end-to-end log hygiene test")]
async fn logs_hold_no_invitation_reset_or_oidc_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::launch(
        dir.path(),
        &["--log-format", "text"],
        &[("RUST_LOG", "debug")],
    );
    let base = &server.base;

    let (admin, _) = sign_up(base).await;
    let project = project_of(&admin, base, "= Log hygiene").await;

    // Create and accept an invitation.
    let inv: Value = admin
        .post(format!("{base}/api/projects/{project}/invitations"))
        .json(&json!({"role": "editor"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let inv_tok = inv["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();
    let invitee = browser(base);
    assert_eq!(
        invitee
            .get(format!("{base}/api/invitations/{inv_tok}"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        invitee
            .post(format!("{base}/api/invitations/{inv_tok}/accept"))
            .json(&json!({
                "mode": "register",
                "name": "Invitee",
                "email": "invitee-secret@example.org",
                "password": "invitee-secret-password"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    // Create and complete a password reset.
    let users: Vec<Value> = admin
        .get(format!("{base}/api/admin/users"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let invitee_id = users
        .iter()
        .find(|u| u["email"] == "invitee-secret@example.org")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    let rst: Value = admin
        .post(format!("{base}/api/admin/users/{invitee_id}/reset-link"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rst_tok = rst["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();
    let anon = browser(base);
    assert_eq!(
        anon.get(format!("{base}/api/password-resets/{rst_tok}"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        anon.post(format!("{base}/api/password-resets/{rst_tok}"))
            .json(&json!({"password": "reset-secret-password"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    // Configure OIDC and run full sign-in.
    let oidc_secret = "oidc-very-secret-client-credential";
    let idp = MockOidc::start("nisaba-log-test", oidc_secret).await;
    idp.set_user(
        "sub-log-1",
        Some("oidc-private-email@example.org"),
        Some("OIDC Private"),
    );
    assert_eq!(
        admin
            .put(format!("{base}/api/admin/oidc"))
            .json(&json!({
                "issuer": idp.issuer,
                "client_id": "nisaba-log-test",
                "client_secret": oidc_secret,
                "open_signup": true,
            }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let oidc_client = no_redirect_client(base);
    let start_res = oidc_client
        .get(format!("{base}/api/oidc/start"))
        .send()
        .await
        .unwrap();
    let (auth_code, state) = idp.authorize(start_res.headers()["location"].to_str().unwrap());
    let cb = oidc_client
        .get(format!(
            "{base}/api/oidc/callback?code={auth_code}&state={state}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(cb.status(), 302);

    tokio::time::sleep(Duration::from_millis(200)).await;
    let logs = server.logs();
    for secret in [
        inv_tok.as_str(),
        rst_tok.as_str(),
        oidc_secret,
        auth_code.as_str(),
        "invitee-secret@example.org",
        "invitee-secret-password",
        "reset-secret-password",
        "oidc-private-email@example.org",
    ] {
        assert!(!logs.contains(secret), "log leaked {secret:?}:\n{logs}");
    }
}

/// Regression tests for callback extra parameters (`iss`, `session_state`, `scope`),
/// RFC 9207 `iss` mismatch rejection, `client_secret_basic` vs `client_secret_post`,
/// exact issuer trailing-slash comparison, and `User.has_password` lifecycle.
#[tokio::test]
#[expect(clippy::too_many_lines, reason = "end-to-end OIDC regression suite")]
async fn oidc_callback_params_auth_methods_issuer_exact_match_and_has_password() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;

    let (admin, _) = sign_up(base).await;

    // 1. Provider using client_secret_basic with RFC 6749 §2.3.1 special chars in credentials.
    let idp_basic = MockOidc::start("client:id+1", "sec/ret=val+2").await;
    let res = admin
        .put(format!("{base}/api/admin/oidc"))
        .json(&json!({
            "issuer": idp_basic.issuer,
            "client_id": "client:id+1",
            "client_secret": "sec/ret=val+2",
            "open_signup": true,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    // Callback with extra provider query params (`iss`, `session_state`, `scope`) succeeds when `iss` matches.
    idp_basic.set_user(
        "sub-extra-ok",
        Some("extra@example.org"),
        Some("Extra User"),
    );
    let visitor = no_redirect_client(base);
    let start_res = visitor
        .get(format!("{base}/api/oidc/start"))
        .send()
        .await
        .unwrap();
    assert_eq!(start_res.status(), 302);
    let (code, state) = idp_basic.authorize(start_res.headers()["location"].to_str().unwrap());
    let mut cb_url = url::Url::parse(&format!("{base}/api/oidc/callback")).unwrap();
    cb_url
        .query_pairs_mut()
        .append_pair("code", &code)
        .append_pair("state", &state)
        .append_pair("iss", &idp_basic.issuer)
        .append_pair("session_state", "sess-abc-123")
        .append_pair("scope", "openid email profile");
    let cb = visitor.get(cb_url.as_str()).send().await.unwrap();
    assert_eq!(cb.status(), 302);
    assert_eq!(cb.headers()["location"].to_str().unwrap(), "/");

    // Verify User.has_password is false for the OIDC-only user.
    let sess: Value = visitor
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess["user"]["email"], "extra@example.org");
    assert_eq!(sess["user"]["has_password"], false);
    let oidc_user_id = sess["user"]["id"].as_str().unwrap().to_owned();

    // After completing a password-reset link, User.has_password becomes true.
    let reset_res: Value = admin
        .post(format!("{base}/api/admin/users/{oidc_user_id}/reset-link"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let reset_tok = reset_res["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();
    let reset_client = browser(base);
    let done = reset_client
        .post(format!("{base}/api/password-resets/{reset_tok}"))
        .json(&json!({"password": "new local passphrase"}))
        .send()
        .await
        .unwrap();
    assert_eq!(done.status(), 200);
    let done_user: Value = done.json().await.unwrap();
    assert_eq!(done_user["has_password"], true);
    let sess_after: Value = reset_client
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess_after["user"]["has_password"], true);

    // Callback with mismatched `iss` query param is rejected (RFC 9207).
    let visitor2 = no_redirect_client(base);
    let start_res = visitor2
        .get(format!("{base}/api/oidc/start"))
        .send()
        .await
        .unwrap();
    assert_eq!(start_res.status(), 302);
    let (code, state) = idp_basic.authorize(start_res.headers()["location"].to_str().unwrap());
    let mut bad_cb_url = url::Url::parse(&format!("{base}/api/oidc/callback")).unwrap();
    bad_cb_url
        .query_pairs_mut()
        .append_pair("code", &code)
        .append_pair("state", &state)
        .append_pair("iss", &format!("{}/", idp_basic.issuer));
    let cb = visitor2.get(bad_cb_url.as_str()).send().await.unwrap();
    assert_eq!(cb.status(), 302);
    assert_eq!(
        cb.headers()["location"].to_str().unwrap(),
        "/?oidc_error=auth_failed"
    );

    // 2. Provider advertising only `client_secret_post` succeeds via form body auth.
    let idp_post = MockOidc::start("post-client", "post-secret").await;
    {
        let mut s = idp_post.state.lock().unwrap();
        s.auth_methods_supported = Some(vec!["client_secret_post".into()]);
        s.token_auth = MockTokenAuth::Post;
    }
    idp_post.set_user("sub-post", Some("post@example.org"), Some("Post User"));
    assert_eq!(
        admin
            .put(format!("{base}/api/admin/oidc"))
            .json(&json!({
                "issuer": idp_post.issuer,
                "client_id": "post-client",
                "client_secret": "post-secret",
                "open_signup": true,
            }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let post_visitor = no_redirect_client(base);
    let cb = run_oidc_flow(&post_visitor, base, &idp_post, None).await;
    assert_eq!(cb.status(), 302);
    assert_eq!(cb.headers()["location"].to_str().unwrap(), "/");

    // 3. Exact issuer check rejects trailing-slash mismatch between configured issuer and discovery.
    let res = admin
        .put(format!("{base}/api/admin/oidc"))
        .json(&json!({
            "issuer": format!("{}/", idp_post.issuer),
            "client_id": "post-client",
            "client_secret": "post-secret",
            "open_signup": true,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let saved_cfg: Value = res.json().await.unwrap();
    assert_eq!(saved_cfg["issuer"], format!("{}/", idp_post.issuer));

    let slash_visitor = no_redirect_client(base);
    let start_res = slash_visitor
        .get(format!("{base}/api/oidc/start"))
        .send()
        .await
        .unwrap();
    assert_eq!(start_res.status(), 302);
    assert_eq!(
        start_res.headers()["location"].to_str().unwrap(),
        "/?oidc_error=provider_error"
    );

    // 4. Clearing a saved secret via `"client_secret": ""` enables public-client (`none`) auth.
    let idp_public = MockOidc::start("public-client", "").await;
    {
        let mut s = idp_public.state.lock().unwrap();
        s.auth_methods_supported = Some(vec!["none".into()]);
        s.token_auth = MockTokenAuth::None;
    }
    idp_public.set_user(
        "sub-public-1",
        Some("public1@example.org"),
        Some("Public One"),
    );
    let res = admin
        .put(format!("{base}/api/admin/oidc"))
        .json(&json!({
            "issuer": idp_public.issuer,
            "client_id": "public-client",
            "client_secret": "",
            "open_signup": true,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let pub_cfg: Value = res.json().await.unwrap();
    assert_eq!(pub_cfg["enabled"], true);
    assert_eq!(pub_cfg["client_secret_set"], false);

    let pub_visitor1 = no_redirect_client(base);
    let cb = run_oidc_flow(&pub_visitor1, base, &idp_public, None).await;
    assert_eq!(cb.status(), 302);
    assert_eq!(cb.headers()["location"].to_str().unwrap(), "/");

    // 5. Fresh secretless configuration (after DELETE, omitting client_secret) also enables OIDC.
    assert_eq!(
        admin
            .delete(format!("{base}/api/admin/oidc"))
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    let res = admin
        .put(format!("{base}/api/admin/oidc"))
        .json(&json!({
            "issuer": idp_public.issuer,
            "client_id": "public-client",
            "open_signup": true,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let fresh_pub_cfg: Value = res.json().await.unwrap();
    assert_eq!(fresh_pub_cfg["enabled"], true);
    assert_eq!(fresh_pub_cfg["client_secret_set"], false);

    idp_public.set_user(
        "sub-public-2",
        Some("public2@example.org"),
        Some("Public Two"),
    );
    let pub_visitor2 = no_redirect_client(base);
    let cb = run_oidc_flow(&pub_visitor2, base, &idp_public, None).await;
    assert_eq!(cb.status(), 302);
    assert_eq!(cb.headers()["location"].to_str().unwrap(), "/");
    let sess: Value = pub_visitor2
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess["user"]["email"], "public2@example.org");
    assert_eq!(sess["oidc_enabled"], true);
}
