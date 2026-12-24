//! The agent panel against the real binary: a browser and a Pi of one
//! account hear each other, and nobody else does.

mod common;

use std::time::Duration;

use common::*;
use futures_util::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::{self, Message, client::IntoClientRequest as _};

async fn key(person: &reqwest::Client, base: &str, body: Value) -> (String, String) {
    let res = person
        .post(format!("{base}/api/agents"))
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let made: Value = res.json().await.unwrap();
    let of = |v: &Value| v.as_str().unwrap().to_owned();
    (of(&made["agent"]["id"]), of(&made["token"]))
}

async fn connect_pi(base: &str, token: &str) -> Result<Ws, tungstenite::Error> {
    let url = format!("{}/mcp/pi", base.replace("http://", "ws://"));
    let mut req = url.into_client_request().unwrap();
    let bearer = format!("Bearer {token}").parse().unwrap();
    req.headers_mut().insert("authorization", bearer);
    tokio_tungstenite::connect_async(req)
        .await
        .map(|(ws, _)| ws)
}

async fn panel(base: &str, cookie: &str, project: &str) -> Ws {
    socket(base, cookie, &format!("{project}/pi"))
        .await
        .unwrap()
}

async fn say(ws: &mut Ws, frame: Value) {
    ws.send(Message::Text(frame.to_string().into()))
        .await
        .unwrap();
}

/// The next frame but for pings, or the close code.
async fn hear(ws: &mut Ws) -> Result<Value, u16> {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("a frame within 10 s");
        match message {
            Some(Ok(Message::Text(text))) => {
                let frame: Value = serde_json::from_str(&text).unwrap();
                if frame["type"] != "ping" {
                    return Ok(frame);
                }
            }
            Some(Ok(Message::Close(Some(frame)))) => return Err(frame.code.into()),
            Some(Ok(_)) => {}
            other => panic!("ended without a close code: {other:?}"),
        }
    }
}

fn refused(result: Result<Ws, tungstenite::Error>) -> u16 {
    match result {
        Err(tungstenite::Error::Http(res)) => res.status().as_u16(),
        other => panic!("not refused: {other:?}"),
    }
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "one conversation from start to end")]
async fn a_panel_and_a_pi_of_one_person_talk() {
    let dir = tempfile::tempdir().unwrap();
    accounts(dir.path(), &["a@example.org", "kelp@example.org"]);
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, cookie) = log_in(base).await;
    let (kelp, kelp_cookie) = log_in_as(base, "kelp@example.org").await;
    let project = new_project(&owner, base).await;
    let other = new_project(&owner, base).await;
    let res = owner
        .post(format!("{base}/api/projects/{project}/members"))
        .json(&json!({"email": "kelp@example.org", "role": "viewer"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);

    let mut browser = panel(base, &cookie, &project).await;
    let mut stranger = panel(base, &kelp_cookie, &project).await;
    let nobody = json!({"type": "pi", "name": null, "allowed": false});
    assert_eq!(hear(&mut browser).await.unwrap(), nobody);
    assert_eq!(hear(&mut stranger).await.unwrap(), nobody);
    say(&mut browser, json!({"type": "say", "text": "Anyone?"})).await;
    assert_eq!(hear(&mut browser).await.unwrap()["type"], "refused");

    // This key opens only the first project.
    let (id, token) = key(
        &owner,
        base,
        json!({"name": "Pi", "access": "suggest", "projects": [project]}),
    )
    .await;
    let mut pi = connect_pi(base, &token).await.unwrap();
    assert_eq!(
        hear(&mut browser).await.unwrap(),
        json!({"type": "pi", "name": "Pi", "allowed": true})
    );
    assert_eq!(hear(&mut pi).await.unwrap()["type"], "sync");

    // A message arrives with its project and its passage; the answer comes back.
    let about = json!({"path": "main.typ", "line": 3, "text": "low tide"});
    say(
        &mut browser,
        json!({"type": "say", "text": "A secret barnacle", "path": "main.typ", "about": about}),
    )
    .await;
    assert_eq!(
        hear(&mut pi).await.unwrap(),
        json!({"type": "prompt", "text": "A secret barnacle", "project": project,
               "project_name": "Tide pools", "path": "main.typ", "about": about})
    );
    let entry = json!({"id": "1", "role": "assistant", "text": "Ebb", "state": "running"});
    let message = json!({"type": "message", "message": entry});
    let mut padded = message.clone();
    padded["extra"] = json!("not passed on");
    say(&mut pi, padded).await;
    say(&mut pi, json!({"type": "delta", "id": "1", "text": "."})).await;
    assert_eq!(hear(&mut browser).await.unwrap(), message);
    assert_eq!(hear(&mut browser).await.unwrap()["type"], "delta");
    say(&mut browser, json!({"type": "stop"})).await;
    assert_eq!(hear(&mut pi).await.unwrap()["type"], "stop");

    // In a project outside the key, it is seen but gets nothing.
    let mut elsewhere = panel(base, &cookie, &other).await;
    assert_eq!(hear(&mut elsewhere).await.unwrap()["allowed"], false);
    assert_eq!(hear(&mut pi).await.unwrap()["type"], "sync");
    say(&mut elsewhere, json!({"type": "say", "text": "Here?"})).await;
    assert_eq!(hear(&mut elsewhere).await.unwrap()["type"], "refused");
    let long = "x".repeat(20_001);
    say(&mut browser, json!({"type": "say", "text": long})).await;
    assert_eq!(hear(&mut browser).await.unwrap()["type"], "refused");

    // The newest Pi of a person takes over.
    let (_, second) = key(&owner, base, json!({"name": "New", "access": "suggest"})).await;
    let mut newer = connect_pi(base, &second).await.unwrap();
    assert_eq!(hear(&mut pi).await, Err(4409));
    assert_eq!(hear(&mut browser).await.unwrap()["name"], "New");
    let mut pi = connect_pi(base, &token).await.unwrap();
    assert_eq!(hear(&mut browser).await.unwrap()["name"], "Pi");
    while hear(&mut newer).await != Err(4409) {}

    // Revoking the key ends it now, and the key opens nothing after.
    let res = owner
        .delete(format!("{base}/api/agents/{id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 204);
    let code = loop {
        if let Err(code) = hear(&mut pi).await {
            break code;
        }
    };
    assert_eq!(code, 4401);
    assert_eq!(hear(&mut browser).await.unwrap(), nobody);
    assert_eq!(refused(connect_pi(base, &token).await), 401);

    // The other member of the project heard none of it, nor did the log.
    say(&mut stranger, json!({"type": "stop"})).await;
    assert_eq!(hear(&mut stranger).await.unwrap()["type"], "refused");
    assert!(!server.logs().contains("barnacle"));

    // The panel ends with the membership and with the session.
    let me: Value = kelp
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let kelp_id = me["user"]["id"].as_str().unwrap();
    owner
        .delete(format!("{base}/api/projects/{project}/members/{kelp_id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(hear(&mut stranger).await, Err(4004));
    owner
        .post(format!("{base}/api/logout"))
        .send()
        .await
        .unwrap();
    assert_eq!(hear(&mut browser).await, Err(4401));
}

#[tokio::test]
async fn the_panel_is_for_accounts_and_pages_of_this_server() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, cookie) = sign_up(base).await;
    let project = new_project(&owner, base).await;
    let (_, token) = key(&owner, base, json!({"name": "Pi", "access": "full"})).await;

    // No session, then a share-link guest, then a page of another site.
    let mut ws = panel(base, "x=y", &project).await;
    assert_eq!(hear(&mut ws).await, Err(4401));
    let link: Value = owner
        .post(format!("{base}/api/projects/{project}/share-links"))
        .json(&json!({"role": "editor"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest = browser(base);
    let res = guest
        .post(format!(
            "{base}/api/share/{}/join",
            link["token"].as_str().unwrap()
        ))
        .json(&json!({"name": "Guest"}))
        .send()
        .await
        .unwrap();
    assert!(res.status().is_success(), "{}", res.status());
    let mut ws = panel(base, &cookie_of(&res), &project).await;
    assert_eq!(hear(&mut ws).await, Err(4401));
    let url = format!("{}/sync/{project}/pi", base.replace("http://", "ws://"));
    let mut req = url.into_client_request().unwrap();
    let headers = req.headers_mut();
    headers.insert("cookie", cookie.parse().unwrap());
    headers.insert("origin", "https://elsewhere.example".parse().unwrap());
    let crossed = tokio_tungstenite::connect_async(req)
        .await
        .map(|(ws, _)| ws);
    assert_eq!(refused(crossed), 403);

    // What is not a frame of the panel ends the socket.
    let mut pi = connect_pi(base, &token).await.unwrap();
    say(&mut pi, json!({"type": "pi", "name": "Someone else"})).await;
    assert_eq!(hear(&mut pi).await, Err(4000));
    let mut ws = panel(base, &cookie, &project).await;
    hear(&mut ws).await.unwrap();
    say(&mut ws, json!({"type": "prompt"})).await;
    assert_eq!(hear(&mut ws).await, Err(4000));

    // A stopping server does not wait for them.
    let _pi = connect_pi(base, &token).await.unwrap();
    let mut ws = panel(base, &cookie, &project).await;
    hear(&mut ws).await.unwrap();
    assert!(server.terminate(4).success());
}
