//! The agent panel: a chat, in the browser, with the Pi a person runs on
//! their own machine.
//!
//! Pi and its login stay with the person. Their Pi loads the extension
//! `nisaba-pi.js` and opens `/mcp/pi` with its agent key; their browser opens
//! `/sync/{project}/pi` with their session. This module carries messages
//! between the two sockets of one account, and between no others.
//!
//! It keeps no conversation: Pi has it, and sends it whenever a browser asks.
//! So nothing said here is stored or logged by the server.
//!
//! ```text
//! browser → server   say, stop, new
//! server  → Pi       prompt, stop, new, sync
//! Pi      → browser  state, message, delta, busy
//! server  → browser  pi (who is connected), refused
//! ```
//!
//! What crosses is parsed into the types here, never passed on as it came.
//! The server pings each side, and closes one that falls silent.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Extension;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket};
use axum::extract::{State, WebSocketUpgrade};
use axum::http::HeaderMap;
use nisaba_sync::close;
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc};
use tokio::time::{Instant, MissedTickBehavior};
use tower_sessions::Session as TowerSession;

use super::socket::{SocketSlot, refuse};
use super::{Answer, App, Fail, Path, signed_in};
use crate::access::Grant;
use crate::api::ErrorCode;
use crate::auth::AuthSession;
use crate::limits::{MAX_PANEL_FRAME, MAX_PANEL_STATE, PANEL_TEXT_MAX};
use crate::store::AgentCaller;
use crate::sync::close_with;

const PING_EVERY: Duration = Duration::from_secs(20);
const SILENCE: Duration = Duration::from_secs(60);
const SEND_WAIT: Duration = Duration::from_secs(30);
/// Frames a browser may fall behind before it asks Pi for everything again.
const BEHIND: usize = 256;
/// Orders that may wait for Pi to read them.
const ORDERS: usize = 32;

type Upgrade = Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>;

// ---- Frames ---------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Speaker {
    User,
    Assistant,
    Tool,
    Error,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Progress {
    Running,
    Done,
    Failed,
}

#[derive(Debug, Serialize, Deserialize)]
struct Entry {
    id: String,
    role: Speaker,
    text: String,
    state: Progress,
}

/// What Pi says, which is also what the browser hears.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum FromPi {
    /// The whole conversation.
    State {
        busy: bool,
        model: Option<String>,
        messages: Vec<Entry>,
    },
    /// A new entry, or a new version of one.
    Message {
        message: Entry,
    },
    /// More text at the end of an entry.
    Delta {
        id: String,
        text: String,
    },
    Busy {
        busy: bool,
    },
    Pong,
}

/// The passage a message is about: what was selected in the source.
#[derive(Debug, Serialize, Deserialize)]
struct About {
    path: String,
    line: u32,
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum FromBrowser {
    Say {
        text: String,
        /// The file that is open.
        path: Option<String>,
        about: Option<About>,
    },
    Stop,
    New,
    Pong,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ToPi {
    Prompt {
        text: String,
        project: String,
        project_name: String,
        path: Option<String>,
        about: Option<About>,
    },
    Stop,
    New,
    Sync,
    Ping,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ToBrowser<'a> {
    /// Which Pi is connected, and whether its key opens this project.
    Pi {
        name: Option<&'a str>,
        allowed: bool,
    },
    Refused {
        message: &'a str,
    },
    Ping,
}

fn text(frame: &impl Serialize) -> Utf8Bytes {
    // Strings, numbers and lists of them always serialise.
    serde_json::to_string(frame).unwrap_or_default().into()
}

// ---- Who is connected -----------------------------------------------------

/// The open panels and Pis, by account.
#[derive(Default)]
pub struct Panels {
    next: AtomicU64,
    people: Mutex<HashMap<String, Person>>,
}

struct Person {
    /// To every browser of this person.
    events: broadcast::Sender<Event>,
    pi: Option<Pi>,
}

#[derive(Clone)]
struct Pi {
    serial: u64,
    name: String,
    caller: AgentCaller,
    orders: mpsc::Sender<ToPi>,
}

#[derive(Clone)]
enum Event {
    /// A Pi came or went.
    Changed,
    Said(Utf8Bytes),
}

impl Panels {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Person>> {
        self.people
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn with<T>(&self, person: &str, f: impl FnOnce(&mut Person) -> T) -> T {
        let mut people = self.lock();
        let entry = people.entry(person.to_owned()).or_insert_with(|| Person {
            events: broadcast::channel(BEHIND).0,
            pi: None,
        });
        f(entry)
    }

    /// Makes this Pi the person's one Pi. The one before it hears that by
    /// the end of its orders.
    fn connect(
        self: &Arc<Self>,
        name: String,
        caller: AgentCaller,
    ) -> (Connected, mpsc::Receiver<ToPi>) {
        let (orders, taken) = mpsc::channel(ORDERS);
        let serial = self.next.fetch_add(1, Ordering::Relaxed);
        let person = caller.user.clone();
        let events = self.with(&person, |p| {
            p.pi = Some(Pi {
                serial,
                name,
                caller,
                orders,
            });
            let _ = p.events.send(Event::Changed);
            p.events.clone()
        });
        let connected = Connected {
            panels: Arc::clone(self),
            person,
            serial,
            events,
        };
        (connected, taken)
    }

    fn pi(&self, person: &str) -> Option<Pi> {
        self.lock().get(person)?.pi.clone()
    }

    /// Forgets a person with neither a Pi nor a browser here.
    fn sweep(&self, person: &str) {
        let mut people = self.lock();
        if people
            .get(person)
            .is_some_and(|p| p.pi.is_none() && p.events.receiver_count() == 0)
        {
            people.remove(person);
        }
    }
}

/// A connected Pi, until it is dropped.
struct Connected {
    panels: Arc<Panels>,
    person: String,
    serial: u64,
    events: broadcast::Sender<Event>,
}

impl Drop for Connected {
    fn drop(&mut self) {
        self.panels.with(&self.person, |p| {
            if p.pi.as_ref().is_some_and(|pi| pi.serial == self.serial) {
                p.pi = None;
                let _ = p.events.send(Event::Changed);
            }
        });
        self.panels.sweep(&self.person);
    }
}

/// A browser that listens, until it is dropped.
struct Listening {
    panels: Arc<Panels>,
    person: String,
    events: Option<broadcast::Receiver<Event>>,
}

impl Drop for Listening {
    fn drop(&mut self) {
        self.events = None;
        self.panels.sweep(&self.person);
    }
}

// ---- The sockets ----------------------------------------------------------

/// Why a socket ends: a close code and a reason, or it is already gone.
type Over = Option<(u16, &'static str)>;

const RESTARTING: Over = Some((close::RESTARTING, "the server is stopping"));
const MALFORMED: Over = Some((close::MALFORMED, "not a message this socket takes"));

/// One side's socket, with its pings and its silence.
struct Line {
    socket: WebSocket,
    ping: tokio::time::Interval,
    heard: Instant,
}

impl Line {
    fn new(socket: WebSocket) -> Self {
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        Self {
            socket,
            ping,
            heard: Instant::now(),
        }
    }

    async fn send(&mut self, frame: Utf8Bytes) -> Result<(), Over> {
        match tokio::time::timeout(SEND_WAIT, self.socket.send(Message::Text(frame))).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(None),
            Err(_) => Err(Some((close::TOO_SLOW, "you are not reading"))),
        }
    }

    /// The next frame, or `None` when it is time to ping. Cancel-safe.
    async fn next<T: serde::de::DeserializeOwned>(&mut self) -> Result<Option<T>, Over> {
        loop {
            tokio::select! {
                message = self.socket.recv() => {
                    self.heard = Instant::now();
                    match message {
                        Some(Ok(Message::Text(text))) => {
                            return serde_json::from_str(&text).map(Some).map_err(|_| MALFORMED);
                        }
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                        Some(Ok(Message::Binary(_))) => return Err(MALFORMED),
                        Some(Ok(Message::Close(_)) | Err(_)) | None => return Err(None),
                    }
                }
                _ = self.ping.tick() => {
                    if self.heard.elapsed() > SILENCE {
                        return Err(Some((close::TIMED_OUT, "no answer")));
                    }
                    return Ok(None);
                }
            }
        }
    }

    async fn finish(mut self, over: Over) {
        if let Some((code, reason)) = over {
            close_with(&mut self.socket, code, reason).await;
        }
    }
}

async fn stopped(stopping: &mut tokio::sync::watch::Receiver<bool>) {
    let _ = stopping.wait_for(|s| *s).await.map(drop);
}

/// `/mcp/pi`: a person's Pi, known by its agent key.
pub async fn pi(
    State(app): State<App>,
    Extension(caller): Extension<AgentCaller>,
    ws: Upgrade,
) -> Answer {
    let ws = ws.map_err(|e| Fail::new(ErrorCode::InvalidRequest, e.to_string()))?;
    let ws = ws
        .max_message_size(MAX_PANEL_STATE)
        .max_frame_size(MAX_PANEL_STATE);
    if app.is_stopping() {
        return Ok(refuse(ws, close::RESTARTING, "the server is stopping"));
    }
    let Some(grant) = app.store_ref().grant_agent_panel(&caller)? else {
        return Ok(refuse(ws, close::SIGNED_OUT, "this agent key was revoked"));
    };
    let Some(slot) = SocketSlot::take(&app, &grant.user.id) else {
        return Ok(refuse(ws, close::FULL, "too many open connections"));
    };
    Ok(ws.on_upgrade(move |socket| async move {
        let mut line = Line::new(socket);
        let over = run_pi(&app, &mut line, &grant, caller).await;
        line.finish(over).await;
        drop(slot);
    }))
}

async fn run_pi(app: &App, line: &mut Line, grant: &Grant, caller: AgentCaller) -> Over {
    let mut ending = grant.ending();
    let mut stopping = app.inner.stopping.subscribe();
    let (connected, mut orders) = app.inner.panels.connect(grant.user.name.clone(), caller);
    loop {
        let done = tokio::select! {
            end = ending.wait() => return Some((end.code, end.reason)),
            () = stopped(&mut stopping) => return RESTARTING,
            order = orders.recv() => match order {
                Some(order) => line.send(text(&order)).await,
                None => return Some((close::REPLACED, "another Pi of yours connected")),
            },
            frame = line.next::<FromPi>() => match frame {
                Ok(None) => line.send(text(&ToPi::Ping)).await,
                Ok(Some(FromPi::Pong)) => Ok(()),
                Ok(Some(frame)) => {
                    let _ = connected.events.send(Event::Said(text(&frame)));
                    Ok(())
                }
                Err(over) => Err(over),
            },
        };
        if let Err(over) = done {
            return over;
        }
    }
}

/// `/sync/{project}/pi`: the panel of a signed-in member. A share-link guest
/// has no agents, so no panel.
pub async fn browser(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    headers: HeaderMap,
    Path(project): Path<String>,
    ws: Upgrade,
) -> Answer {
    if !app.inner.public.same_origin(&headers) {
        return Err(Fail::new(
            ErrorCode::CrossOrigin,
            "the agent panel must come from a page of this server",
        ));
    }
    let ws = ws.map_err(|e| Fail::new(ErrorCode::InvalidRequest, e.to_string()))?;
    let ws = ws
        .max_message_size(MAX_PANEL_FRAME)
        .max_frame_size(MAX_PANEL_FRAME);
    if app.is_stopping() {
        return Ok(refuse(ws, close::RESTARTING, "the server is stopping"));
    }
    let Ok(caller) = signed_in(&auth_session, &session).await else {
        return Ok(refuse(ws, close::SIGNED_OUT, "sign in first"));
    };
    let grant = match app
        .store_ref()
        .grant_with_epoch(&caller.session_id, &project, None)?
    {
        Ok(grant) => grant,
        Err(code) => return Ok(refuse(ws, code, "you may not open this project")),
    };
    let Some(slot) = SocketSlot::take(&app, &grant.user.id) else {
        return Ok(refuse(
            ws,
            close::FULL,
            "too many open connections for this account",
        ));
    };
    Ok(ws.on_upgrade(move |socket| async move {
        let mut line = Line::new(socket);
        let over = run_browser(&app, &mut line, &grant).await;
        line.finish(over).await;
        drop(slot);
    }))
}

async fn run_browser(app: &App, line: &mut Line, grant: &Grant) -> Over {
    let mut ending = grant.ending();
    let mut stopping = app.inner.stopping.subscribe();
    let person = grant.user.id.clone();
    let events = app.inner.panels.with(&person, |p| p.events.subscribe());
    let mut listening = Listening {
        panels: Arc::clone(&app.inner.panels),
        person,
        events: Some(events),
    };
    if let Err(over) = tell_pi(app, line, grant).await {
        return over;
    }
    loop {
        let events = listening.events.as_mut()?;
        let done = tokio::select! {
            end = ending.wait() => return Some((end.code, end.reason)),
            () = stopped(&mut stopping) => return RESTARTING,
            event = events.recv() => match event {
                Ok(Event::Said(frame)) => line.send(frame).await,
                // Behind by too much: start over from what is there now.
                Ok(Event::Changed) | Err(broadcast::error::RecvError::Lagged(_)) => {
                    tell_pi(app, line, grant).await
                }
                Err(broadcast::error::RecvError::Closed) => return None,
            },
            frame = line.next::<FromBrowser>() => match frame {
                Ok(None) => line.send(text(&ToBrowser::Ping)).await,
                Ok(Some(FromBrowser::Pong)) => Ok(()),
                Ok(Some(frame)) => match order(app, grant, frame) {
                    Ok(()) => Ok(()),
                    Err(why) => line.send(text(&ToBrowser::Refused { message: &why.0.message })).await,
                },
                Err(over) => Err(over),
            },
        };
        if let Err(over) = done {
            return over;
        }
    }
}

/// The name of the panel's project, if this Pi's key opens it.
fn project_name(app: &App, pi: &Pi, project: &str) -> Result<Option<String>, Fail> {
    let open = app.store_ref().agent_projects(&pi.caller)?;
    Ok(open.into_iter().find(|p| p.id == project).map(|p| p.name))
}

/// Says which Pi is there, and asks that Pi for the conversation.
async fn tell_pi(app: &App, line: &mut Line, grant: &Grant) -> Result<(), Over> {
    let pi = app.inner.panels.pi(&grant.user.id);
    let allowed = match &pi {
        Some(pi) => project_name(app, pi, &grant.project)
            .map_err(|_| Some((close::SERVER_ERROR, "the server failed")))?
            .is_some(),
        None => false,
    };
    line.send(text(&ToBrowser::Pi {
        name: pi.as_ref().map(|pi| pi.name.as_str()),
        allowed,
    }))
    .await?;
    if let Some(pi) = pi {
        // A full queue means Pi is not reading, and its socket ends soon.
        let _ = pi.orders.try_send(ToPi::Sync);
    }
    Ok(())
}

/// Passes on what the person asked for.
fn order(app: &App, grant: &Grant, frame: FromBrowser) -> Result<(), Fail> {
    let refused = |why: &str| Fail::new(ErrorCode::InvalidRequest, why);
    let pi = app
        .inner
        .panels
        .pi(&grant.user.id)
        .ok_or_else(|| refused("Your Pi is not connected."))?;
    let order = match frame {
        FromBrowser::Say { text, path, about } => {
            let long = |s: &str| s.chars().count() > PANEL_TEXT_MAX;
            if text.trim().is_empty() {
                return Err(refused("Write a message first."));
            }
            if long(&text) || about.as_ref().is_some_and(|a| long(&a.text)) {
                return Err(refused("This is too long to send. Select or write less."));
            }
            // Asked again each time: the key's projects and the person's may change.
            let project_name = project_name(app, &pi, &grant.project)?
                .ok_or_else(|| refused("The key of your Pi does not open this project."))?;
            ToPi::Prompt {
                text,
                project: grant.project.clone(),
                project_name,
                path,
                about,
            }
        }
        FromBrowser::Stop => ToPi::Stop,
        FromBrowser::New => ToPi::New,
        FromBrowser::Pong => return Ok(()),
    };
    pi.orders
        .try_send(order)
        .map_err(|_| refused("Your Pi is not answering."))
}
