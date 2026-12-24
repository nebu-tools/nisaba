//! Agents over MCP against the real binary: keys, what an agent sees, what it
//! may change, and how its access ends.

mod common;

use common::*;
use futures_util::SinkExt as _;
use loro::LoroValue;
use loro::awareness::EphemeralStore;
use loro::cursor::Side;
use nisaba_sync::Frame;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

/// An MCP client that holds one key.
struct Agent {
    http: reqwest::Client,
    url: String,
    token: String,
    id: String,
}

impl Agent {
    async fn new(person: &reqwest::Client, base: &str, body: Value) -> Self {
        let res = person
            .post(format!("{base}/api/agents"))
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 201, "{}", res.text().await.unwrap());
        let made: Value = res.json().await.unwrap();
        Self {
            http: reqwest::Client::new(),
            url: made["url"].as_str().unwrap().to_owned(),
            token: made["token"].as_str().unwrap().to_owned(),
            id: made["agent"]["id"].as_str().unwrap().to_owned(),
        }
    }

    fn request(&self, method: &str, params: &Value) -> reqwest::RequestBuilder {
        self.http
            .post(&self.url)
            .header("accept", "application/json, text/event-stream")
            .bearer_auth(&self.token)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))
    }

    async fn rpc(&self, method: &str, params: Value) -> Value {
        let res = self.request(method, &params).send().await.unwrap();
        assert_eq!(res.status(), 200, "{}", res.text().await.unwrap());
        let body: Value = res.json().await.unwrap();
        assert!(body["error"].is_null(), "{body}");
        body["result"].clone()
    }

    async fn call(&self, tool: &str, args: Value) -> (bool, Value) {
        let result = self
            .rpc("tools/call", json!({"name": tool, "arguments": args}))
            .await;
        (
            result["isError"] != Value::Bool(true),
            result["content"].clone(),
        )
    }

    /// The text a tool answers with, which must succeed.
    async fn ok(&self, tool: &str, args: Value) -> String {
        let (ok, content) = self.call(tool, args).await;
        assert!(ok, "{tool}: {content}");
        texts(&content)
    }

    async fn refused(&self, tool: &str, args: Value) -> String {
        let (ok, content) = self.call(tool, args).await;
        assert!(!ok, "{tool} was not refused: {content}");
        texts(&content)
    }

    async fn json(&self, tool: &str, args: Value) -> Value {
        serde_json::from_str(&self.ok(tool, args).await).unwrap()
    }
}

fn texts(content: &Value) -> String {
    content
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

async fn members(client: &reqwest::Client, base: &str, project: &str) -> Value {
    client
        .get(format!("{base}/api/projects/{project}/members"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[tokio::test]
async fn a_key_is_the_only_way_in() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (person, _) = sign_up(base).await;
    let agent = Agent::new(
        &person,
        base,
        json!({"name": "Hermit", "access": "suggest"}),
    )
    .await;

    let hello = agent
        .rpc(
            "initialize",
            json!({"protocolVersion": "2025-06-18", "capabilities": {},
                   "clientInfo": {"name": "test", "version": "1"}}),
        )
        .await;
    assert_eq!(hello["serverInfo"]["name"], "nisaba");
    assert!(
        hello["instructions"]
            .as_str()
            .unwrap()
            .contains("get_highlights")
    );
    let tools = agent.rpc("tools/list", json!({})).await;
    assert_eq!(tools["tools"].as_array().unwrap().len(), 20);

    // Neither a session cookie nor a wrong key opens it.
    let list = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}});
    let res = person.post(&agent.url).json(&list).send().await.unwrap();
    assert_eq!(res.status(), 401);
    assert_eq!(res.headers()["www-authenticate"], "Bearer");
    let res = agent
        .http
        .post(&agent.url)
        .bearer_auth("nisaba_guess")
        .json(&list)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    // A key does not open the rest of the API, nor work from another site.
    let res = agent
        .http
        .get(format!("{base}/api/agents"))
        .bearer_auth(&agent.token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
    let res = agent
        .request("tools/list", &json!({}))
        .header("origin", "https://elsewhere.example")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);

    // The key itself is nowhere in the answer of the list, nor in the log.
    let listed = person
        .get(format!("{base}/api/agents"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(listed.contains("Hermit") && !listed.contains(&agent.token));
    assert!(!server.logs().contains(&agent.token));

    let revoke = || {
        person
            .delete(format!("{base}/api/agents/{}", agent.id))
            .send()
    };
    assert_eq!(revoke().await.unwrap().status(), 204);
    assert_eq!(revoke().await.unwrap().status(), 404);
    let res = agent
        .request("tools/list", &json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "one review from start to end")]
async fn an_agent_reads_highlights_and_comments_and_suggests() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (person, cookie) = sign_up(base).await;
    let project = new_project(&person, base).await;
    let agent = Agent::new(
        &person,
        base,
        json!({"name": "Hermit", "access": "suggest"}),
    )
    .await;
    let on = |mut args: Value| {
        args["project"] = json!(project);
        args
    };

    // The person highlights a word in their editor.
    let mut editor = Peer::connect(base, &cookie, &project, 7).await;
    let text = editor.main_text();
    let mut file = String::new();
    editor
        .doc
        .get_map("files")
        .for_each(|id, _| id.clone_into(&mut file));
    let me: Value = person
        .get(format!("{base}/api/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let store = EphemeralStore::new(30_000);
    let cursor = |pos| {
        let c = text.get_cursor(pos, Side::Middle).unwrap();
        LoroValue::Binary(c.encode().into())
    };
    let state: std::collections::HashMap<String, LoroValue> = [
        ("user".to_owned(), me["user"]["id"].as_str().unwrap().into()),
        ("name".to_owned(), "a".into()),
        ("file".to_owned(), file.as_str().into()),
        ("anchor".to_owned(), cursor(14)),
        ("head".to_owned(), cursor(23)),
    ]
    .into();
    store.set("7", state);
    let frame = Frame::Presence(store.encode_all());
    editor
        .ws
        .send(Message::Binary(frame.encode().into()))
        .await
        .unwrap();
    // The answer to a heartbeat comes after the frame before it is handled.
    editor
        .ws
        .send(Message::Binary(Frame::Heartbeat.encode().into()))
        .await
        .unwrap();
    while !matches!(editor.recv().await, In::Frame(Frame::Heartbeat)) {}
    let seen = agent.json("get_highlights", on(json!({}))).await;
    assert_eq!(seen[0]["highlighted_text"], "Barnacles", "{seen}");
    assert_eq!(seen[0]["is_your_person"], true);
    assert_eq!(seen[0]["line"], 3);

    // It suggests, and the person's open editor gets the marked text.
    agent
        .ok(
            "edit_file",
            on(json!({"path": "main.typ", "edits": [
                {"old_text": "close at low tide", "new_text": "close at every low tide"},
                {"old_text": "= Tide pools", "new_text": "= Rock pools"}]})),
        )
        .await;
    while !matches!(editor.recv().await, In::Frame(Frame::Update(_))) {}
    assert_eq!(
        editor.main_text().to_string(),
        "= TideRock pools\n\nBarnacles close at every low tide.\n"
    );
    let read = agent.ok("read_file", on(json!({"path": "main.typ"}))).await;
    assert!(
        read.starts_with("1\t= Rock pools\n2\t\n3\tBarnacles close at every"),
        "{read}"
    );
    assert!(read.contains("\"adds\": \"Rock\""), "{read}");

    // Comments come back with their passage.
    agent
        .ok(
            "add_comment",
            on(json!({"path": "main.typ", "passage": "every low tide", "body": "Source?"})),
        )
        .await;
    let review = agent.json("get_review", on(json!({}))).await;
    let thread = &review["comments"][0];
    assert_eq!(thread["highlighted_text"], "every low tide");
    assert_eq!(thread["messages"][0]["author"], "you");
    assert_eq!(review["suggestions"].as_array().unwrap().len(), 2);
    let id = &thread["thread"];
    agent
        .ok(
            "reply_to_comment",
            on(json!({"thread": id, "body": "Found one."})),
        )
        .await;
    agent.ok("resolve_comment", on(json!({"thread": id}))).await;

    // It may not do what a commenter may not.
    let edits = json!([{"old_text": "Rock", "new_text": "Sea"}]);
    for (tool, args) in [
        (
            "edit_file",
            json!({"path": "main.typ", "edits": edits, "direct": true}),
        ),
        ("create_file", json!({"path": "b.typ", "text": ""})),
        ("move_file", json!({"from": "main.typ", "to": "b.typ"})),
        ("delete_file", json!({"path": "main.typ"})),
        ("save_version", json!({"name": "v"})),
        ("restore_version", json!({"version": "v"})),
        (
            "decide_suggestions",
            json!({"suggestions": [review["suggestions"][0]["suggestion"]], "decision": "accept"}),
        ),
    ] {
        let why = agent.refused(tool, on(args)).await;
        assert!(why.contains("editing access"), "{tool}: {why}");
    }

    // Others see it by name, after it is revoked too.
    let named = |all: &Value| {
        all.as_array()
            .unwrap()
            .iter()
            .find(|m| m["user_id"] == format!("agent:{}", agent.id))
            .map(|m| (m["name"].clone(), m["agent"].clone(), m["role"].clone()))
    };
    let all = members(&person, base, &project).await;
    assert_eq!(
        named(&all),
        Some((
            json!("Hermit (a@example.org)"),
            json!("active"),
            json!("commenter")
        ))
    );
    person
        .delete(format!("{base}/api/agents/{}", agent.id))
        .send()
        .await
        .unwrap();
    let all = members(&person, base, &project).await;
    assert_eq!(named(&all).unwrap().1, "gone");
}

#[tokio::test]
async fn full_access_does_what_an_editor_does() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let base = &server.base;
    let (person, _) = sign_up(base).await;
    let project = new_project(&person, base).await;
    let agent = Agent::new(&person, base, json!({"name": "Hermit", "access": "full"})).await;
    let on = |mut args: Value| {
        args["project"] = json!(project);
        args
    };

    let version = agent
        .json("save_version", on(json!({"name": "Before"})))
        .await;
    agent
        .ok(
            "create_file",
            on(json!({"path": "parts/a.typ", "text": "#let whelk = [Whelk]\n"})),
        )
        .await;
    agent
        .ok(
            "create_file",
            on(json!({"path": "dot.png", "base64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="})),
        )
        .await;
    let (_, content) = agent
        .call("read_file", on(json!({"path": "dot.png"})))
        .await;
    assert_eq!(content[0]["mimeType"], "image/png");

    // Suggested, seen by the compile, then accepted.
    let edit = |old: &str, new: &str, direct: bool| {
        on(
            json!({"path": "main.typ", "edits": [{"old_text": old, "new_text": new}], "direct": direct}),
        )
    };
    agent
        .ok(
            "edit_file",
            edit("Barnacles", "#import \"parts/a.typ\": whelk\n#whelk", false),
        )
        .await;
    let (_, content) = agent.call("check", on(json!({"pages": [1]}))).await;
    assert!(
        texts(&content).starts_with("It compiles, to 1 pages."),
        "{content}"
    );
    assert_eq!(content[2]["mimeType"], "image/png");
    let review = agent.json("get_review", on(json!({}))).await;
    agent
        .ok(
            "decide_suggestions",
            on(json!({"suggestions": [review["suggestions"][0]["suggestion"]], "decision": "accept"})),
        )
        .await;
    let text = main_text(&person, base, &project).await;
    assert!(text.contains("#whelk close at low tide"), "{text}");

    // A direct edit, and a problem named by its line.
    agent.ok("edit_file", edit("#whelk", "#limpet", true)).await;
    let said = agent.ok("check", on(json!({}))).await;
    assert!(
        said.contains("main.typ:4 `#limpet close at low tide.`"),
        "{said}"
    );
    assert!(
        agent
            .ok("search", on(json!({"text": "LIMPET"})))
            .await
            .contains("main.typ:4")
    );

    let changed = agent
        .json("read_version", on(json!({"version": version["id"]})))
        .await;
    assert_eq!(changed.as_array().unwrap().len(), 3, "{changed}");
    agent
        .ok("restore_version", on(json!({"version": version["id"]})))
        .await;
    let text = main_text(&person, base, &project).await;
    assert_eq!(text, "= Tide pools\n\nBarnacles close at low tide.\n");
}

#[tokio::test]
async fn an_agent_never_reaches_past_its_person() {
    let dir = tempfile::tempdir().unwrap();
    accounts(dir.path(), &["a@example.org", "kelp@example.org"]);
    let server = Server::start(dir.path());
    let base = &server.base;
    let (owner, _) = log_in(base).await;
    let (kelp, _) = log_in_as(base, "kelp@example.org").await;
    let (first, second, private) = (
        new_project(&owner, base).await,
        new_project(&owner, base).await,
        new_project(&owner, base).await,
    );
    for project in [&first, &second] {
        let res = owner
            .post(format!("{base}/api/projects/{project}/members"))
            .json(&json!({"email": "kelp@example.org", "role": "editor"}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 201);
    }
    // Nobody makes a key for a project they are not in, nor revokes another's.
    let res = kelp
        .post(format!("{base}/api/agents"))
        .json(&json!({"name": "x", "access": "full", "projects": [private]}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400, "{}", res.text().await.unwrap());
    let some = Agent::new(
        &kelp,
        base,
        json!({"name": "Some", "access": "full", "projects": [first]}),
    )
    .await;
    let all = Agent::new(&kelp, base, json!({"name": "All", "access": "full"})).await;
    let res = owner
        .delete(format!("{base}/api/agents/{}", all.id))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);

    assert_eq!(
        some.json("list_projects", json!({}))
            .await
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        all.json("list_projects", json!({}))
            .await
            .as_array()
            .unwrap()
            .len(),
        2
    );
    some.refused("open_project", json!({"project": second}))
        .await;
    all.ok("open_project", json!({"project": second})).await;
    all.refused("open_project", json!({"project": private}))
        .await;

    // It follows the person's role, and leaves with them.
    let kelp_id = members(&owner, base, &first)
        .await
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["email"] == "kelp@example.org")
        .unwrap()["user_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let member = format!("{base}/api/projects/{first}/members/{kelp_id}");
    let res = owner
        .patch(&member)
        .json(&json!({"role": "viewer"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    all.ok("open_project", json!({"project": first})).await;
    all.refused(
        "add_comment",
        json!({"project": first, "path": "main.typ", "passage": "low", "body": "?"}),
    )
    .await;
    assert_eq!(owner.delete(&member).send().await.unwrap().status(), 204);
    all.refused("open_project", json!({"project": first})).await;
}
