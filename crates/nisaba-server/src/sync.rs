//! The sync endpoint and the open project rooms.
//!
//! The room in `nisaba-sync` does the work. This module opens one room per
//! project on first use and moves frames between a WebSocket and its room.
//!
//! A multi-part update holds memory and quota until its last part arrives.
//! Three limits keep that bounded: its declared length is reserved against
//! the project's quota at the Begin (4130 when the project is too full for it,
//! 1013 when only another unfinished transfer is in the way), all
//! unfinished updates together may hold at most the server's transfer budget
//! (1013, try again later), and each must arrive by a deadline counted from
//! its Begin (4008, send it again). Sends have a deadline too, so a client
//! that stops reading is closed (4002) and holds nothing for long.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message};
use futures_util::{Sink, SinkExt as _, Stream, StreamExt as _};
use nisaba_sync::{
    Assembler, Frame, PART, Reservation, Room, SyncError, UPDATE_HEADER, close, split,
};
use tokio::sync::{OnceCell, OwnedSemaphorePermit, Semaphore, watch};
use tokio::time::Instant;

use crate::access::{End as Ended, Grant};
use crate::api::CheckpointKind;
use crate::store::{CheckpointInsert, Store};

/// A client that sends nothing for this long is gone. Clients send a
/// Heartbeat every 20 seconds.
const IDLE: Duration = Duration::from_secs(nisaba_sync::IDLE_SECONDS);
const HELLO_WAIT: Duration = Duration::from_secs(nisaba_sync::HELLO_SECONDS);
/// How long one message, at most a part of 1 MiB, may take to reach a
/// client that is reading.
const SEND_WAIT: Duration = Duration::from_secs(30);
/// How long the close frame may take before the socket is dropped anyway.
const CLOSE_WAIT: Duration = Duration::from_secs(2);
/// A multi-part update must arrive within this much time from its Begin...
const TRANSFER_FLOOR: Duration = Duration::from_secs(30);
/// ...plus this much for each MiB it declares, counting a started MiB whole.
/// 32 MiB then has 4 minutes 46 seconds, about 115 KiB a second.
const TRANSFER_PER_MIB: Duration = Duration::from_secs(8);

/// The deadline of a multi-part frame of `total` bytes, from its Begin.
#[must_use]
pub fn transfer_time(total: usize) -> Duration {
    let mib = u32::try_from(total.div_ceil(1 << 20)).unwrap_or(u32::MAX);
    TRANSFER_FLOOR.saturating_add(TRANSFER_PER_MIB.saturating_mul(mib))
}

pub type ProjectRoom = Room<Store>;

type Slot = Arc<OnceCell<Arc<ProjectRoom>>>;

/// Editing activity for automatic checkpoints on one open project.
#[derive(Default)]
struct Activity {
    /// `room.edits()` when the room opened or was last checkpointed.
    checkpointed_edits: u64,
    /// When the first uncheckpointed edit was observed.
    first_edit: Option<Instant>,
}

/// One open project entry in [`Rooms`]: its lazily-initialized room slot paired
/// with its automatic-checkpoint activity and debounced disk-materialization state.
#[derive(Default)]
struct Entry {
    slot: Slot,
    activity: Activity,
    materialized_edits: u64,
    last_edit: Option<Instant>,
    materializer_running: bool,
}

/// The open rooms, one per project.
#[derive(Clone)]
pub struct Rooms {
    store: Arc<Store>,
    projects_root: Option<std::path::PathBuf>,
    open: Arc<Mutex<HashMap<String, Entry>>>,
    auto_checkpoint_interval: Duration,
    materialize_debounce: Duration,
    /// Bytes that unfinished multi-part frames may hold across all sockets.
    transfers: Arc<Semaphore>,
    /// Set when the server stops; sockets close with 1012.
    stopping: Arc<watch::Sender<bool>>,
}

impl Rooms {
    #[must_use]
    pub fn new(store: Store, transfer_bytes: usize) -> Self {
        Self::with_auto_checkpoint_interval(
            store,
            transfer_bytes,
            crate::limits::AUTO_CHECKPOINT_INTERVAL,
        )
    }

    #[must_use]
    pub fn with_auto_checkpoint_interval(
        store: Store,
        transfer_bytes: usize,
        auto_checkpoint_interval: Duration,
    ) -> Self {
        Self {
            store: Arc::new(store),
            projects_root: None,
            open: Arc::default(),
            auto_checkpoint_interval,
            materialize_debounce: crate::limits::MATERIALIZE_DEBOUNCE,
            transfers: Arc::new(Semaphore::new(transfer_bytes.min(Semaphore::MAX_PERMITS))),
            stopping: Arc::new(watch::channel(false).0),
        }
    }

    #[must_use]
    pub fn with_projects_root(mut self, projects_root: Option<std::path::PathBuf>) -> Self {
        self.projects_root = projects_root;
        self
    }

    #[cfg(test)]
    #[must_use]
    fn with_materialize_debounce(mut self, debounce: Duration) -> Self {
        self.materialize_debounce = debounce;
        self
    }

    /// The room for `project`, loaded from the store if it is not open.
    /// Rooms of different projects open at the same time; two requests for
    /// one project share one load. Verifies that a cached room's epoch still
    /// matches the database epoch, evicting and reloading if stale.
    pub async fn get(&self, project: &str) -> Result<Arc<ProjectRoom>, SyncError> {
        for _ in 0..4 {
            let stopping = *self.stopping.borrow();
            if stopping {
                return Err(SyncError::Closed);
            }
            let slot = Arc::clone(&self.lock().entry(project.to_owned()).or_default().slot);
            let room = slot
                .get_or_try_init(|| async {
                    Room::open(project, Arc::clone(&self.store), crate::limits::room())
                        .await
                        .map(Arc::new)
                })
                .await;
            let room = match room {
                Ok(room) => Arc::clone(room),
                Err(e) => {
                    // A load that failed leaves no slot behind, so the next
                    // request tries again.
                    let mut open = self.lock();
                    if open
                        .get(project)
                        .is_some_and(|e| Arc::ptr_eq(&e.slot, &slot) && e.slot.get().is_none())
                    {
                        open.remove(project);
                    }
                    return Err(e);
                }
            };
            let current_epoch = self
                .store
                .project_epoch(project)
                .map_err(|e| SyncError::Storage(e.to_string()))?;
            let stale = room.is_closed()
                || current_epoch
                    .as_deref()
                    .is_some_and(|epoch| epoch != room.epoch());
            if !stale {
                return Ok(room);
            }
            {
                let mut open = self.lock();
                if open
                    .get(project)
                    .is_some_and(|e| Arc::ptr_eq(&e.slot, &slot))
                {
                    open.remove(project);
                }
            }
            room.close().await;
        }
        Err(SyncError::Closed)
    }

    /// Closes and forgets the room of a deleted project. Waits for the
    /// update it is writing.
    pub async fn evict(&self, project: &str) {
        let entry = self.lock().remove(project);
        if let Some(room) = entry.as_ref().and_then(|e| e.slot.get()) {
            room.close().await;
        }
    }

    /// Closes every room that no socket and no request holds, so memory
    /// follows the projects in use rather than every project ever opened.
    /// The room's state is already on disk.
    #[must_use]
    pub fn sweep(&self) -> usize {
        let mut open = self.lock();
        let mut removed = 0;
        open.retain(|_, entry| {
            let keep = match entry.slot.get() {
                Some(room) => {
                    Arc::strong_count(room) > 1
                        || room.is_compacting()
                        || room.edits() > entry.activity.checkpointed_edits
                }
                None => Arc::strong_count(&entry.slot) > 1,
            };
            if !keep {
                removed += 1;
            }
            keep
        });
        removed
    }

    /// Records that an update was accepted in `project`, starting the
    /// automatic-checkpoint timer and scheduling debounced disk materialization.
    pub fn note_edit(&self, project: &str, edits: u64) {
        let should_schedule = {
            let mut open = self.lock();
            let Some(entry) = open.get_mut(project) else {
                return;
            };
            if edits > entry.activity.checkpointed_edits && entry.activity.first_edit.is_none() {
                entry.activity.first_edit = Some(Instant::now());
            }
            if edits > entry.materialized_edits {
                entry.last_edit = Some(Instant::now());
                if entry.materializer_running {
                    false
                } else {
                    entry.materializer_running = true;
                    true
                }
            } else {
                false
            }
        };
        if should_schedule {
            let rooms = self.clone();
            let project_id = project.to_owned();
            tokio::spawn(async move {
                loop {
                    loop {
                        let wait = {
                            let mut open = rooms.lock();
                            let Some(entry) = open.get_mut(&project_id) else {
                                return;
                            };
                            let Some(last) = entry.last_edit else {
                                entry.materializer_running = false;
                                return;
                            };
                            let elapsed = last.elapsed();
                            rooms.materialize_debounce.checked_sub(elapsed)
                        };
                        if let Some(delay) = wait {
                            tokio::time::sleep(delay).await;
                        } else {
                            break;
                        }
                    }
                    let ok = rooms.materialize_if_dirty_once(&project_id).await;
                    let keep_going = {
                        let mut open = rooms.lock();
                        let Some(entry) = open.get_mut(&project_id) else {
                            return;
                        };
                        let dirty = ok
                            && entry
                                .slot
                                .get()
                                .is_some_and(|room| room.edits() > entry.materialized_edits);
                        if dirty {
                            if entry.last_edit.is_none() {
                                entry.last_edit = Some(Instant::now());
                            }
                            true
                        } else {
                            entry.materializer_running = false;
                            false
                        }
                    };
                    if !keep_going {
                        return;
                    }
                }
            });
        }
    }

    /// Writes the project's live files to its workspace directory if edits
    /// occurred since the last materialization.
    pub async fn materialize_if_dirty(&self, project: &str) {
        let _ = self.materialize_if_dirty_once(project).await;
    }

    async fn materialize_if_dirty_once(&self, project: &str) -> bool {
        let (room, edits) = {
            let open = self.lock();
            let Some(entry) = open.get(project) else {
                return false;
            };
            let Some(room) = entry.slot.get().cloned() else {
                return false;
            };
            let edits = room.edits();
            if edits <= entry.materialized_edits {
                return true;
            }
            (room, edits)
        };
        let Ok(Some((_, disk_path))) = self.store.project_location(project) else {
            return false;
        };
        let files = room.read(crate::project::files);
        let store = Arc::clone(&self.store);
        let projects_root = self.projects_root.clone();
        let pid = project.to_owned();
        let res = tokio::task::spawn_blocking(move || {
            crate::workspace_disk::materialize(
                &store,
                projects_root.as_deref(),
                &pid,
                disk_path.as_deref(),
                &files,
            )
        })
        .await;
        match res {
            Ok(Ok(_)) => {
                let mut open = self.lock();
                if let Some(entry) = open.get_mut(project) {
                    if edits >= entry.materialized_edits {
                        entry.materialized_edits = edits;
                    }
                    if room.edits() <= entry.materialized_edits {
                        entry.last_edit = None;
                    }
                }
                true
            }
            Ok(Err(e)) => {
                tracing::warn!(project, error = %e, "failed to materialize project to disk");
                let mut open = self.lock();
                if let Some(entry) = open.get_mut(project) {
                    entry.last_edit = None;
                }
                false
            }
            Err(e) => {
                tracing::warn!(project, error = %e, "materialization task failed");
                let mut open = self.lock();
                if let Some(entry) = open.get_mut(project) {
                    entry.last_edit = None;
                }
                false
            }
        }
    }

    /// Records that `project` has been checkpointed at `edits`, advancing its
    /// watermark and clearing or preserving its automatic-checkpoint timer
    /// depending on whether newer edits already exist in `room`.
    pub fn note_checkpointed(&self, project: &str, room: &ProjectRoom, edits: u64) {
        let mut open = self.lock();
        let Some(entry) = open.get_mut(project) else {
            return;
        };
        if !entry
            .slot
            .get()
            .is_some_and(|r| std::ptr::eq(Arc::as_ptr(r), room))
        {
            return;
        }
        let current_edits = room.edits();
        if edits >= entry.activity.checkpointed_edits {
            entry.activity.checkpointed_edits = edits;
        }
        if current_edits > entry.activity.checkpointed_edits {
            if entry.activity.first_edit.is_none() {
                entry.activity.first_edit = Some(Instant::now());
            }
        } else {
            entry.activity.first_edit = None;
        }
    }

    /// Saves an automatic checkpoint for `project` when uncheckpointed edits
    /// occurred in `room` (for example, when the last client leaves).
    pub async fn checkpoint_if_dirty(&self, project: &str, room: &ProjectRoom) {
        let epoch = room.epoch().to_owned();
        let (frontiers, edits) = room.frontiers_and_edits();
        let dirty = {
            let open = self.lock();
            open.get(project).is_some_and(|entry| {
                entry
                    .slot
                    .get()
                    .is_some_and(|r| std::ptr::eq(Arc::as_ptr(r), room))
                    && edits > entry.activity.checkpointed_edits
            })
        };
        if !dirty {
            return;
        }
        let store = Arc::clone(&self.store);
        let project_id = project.to_owned();
        match tokio::task::spawn_blocking(move || {
            store.create_checkpoint_if_changed(
                &project_id,
                &epoch,
                None,
                &frontiers,
                None,
                CheckpointKind::Auto,
            )
        })
        .await
        {
            Ok(Ok(CheckpointInsert::Created(_))) => {
                self.note_checkpointed(project, room, edits);
                tracing::debug!(project, "saved automatic checkpoint");
            }
            Ok(Ok(
                CheckpointInsert::Unchanged(_)
                | CheckpointInsert::EpochMismatch
                | CheckpointInsert::NotFound,
            )) => {
                self.note_checkpointed(project, room, edits);
            }
            Ok(Err(e)) => {
                self.note_edit(project, edits);
                tracing::warn!(project, error = %e, "failed to save automatic checkpoint");
            }
            Err(e) => {
                self.note_edit(project, edits);
                tracing::warn!(project, error = %e, "automatic checkpoint task failed");
            }
        }
    }

    /// Saves automatic checkpoints for any open project whose editing activity
    /// has reached `auto_checkpoint_interval`.
    pub async fn checkpoint_due(&self) {
        let candidates: Vec<(String, Arc<ProjectRoom>)> = {
            let open = self.lock();
            open.iter()
                .filter_map(|(project, entry)| {
                    let room = entry.slot.get()?;
                    let since = entry.activity.first_edit?;
                    if since.elapsed() >= self.auto_checkpoint_interval
                        && room.edits() > entry.activity.checkpointed_edits
                    {
                        Some((project.clone(), Arc::clone(room)))
                    } else {
                        None
                    }
                })
                .collect()
        };
        for (project, room) in candidates {
            self.checkpoint_if_dirty(&project, &room).await;
        }
    }

    /// How many rooms are open.
    #[must_use]
    pub fn len(&self) -> usize {
        self.lock().len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Sweeps idle rooms and writes due automatic checkpoints every `every`.
    pub fn spawn_sweeper(&self, every: Duration) {
        let rooms = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            loop {
                tick.tick().await;
                rooms.checkpoint_due().await;
                let _closed = rooms.sweep();
            }
        });
    }

    /// Tells every socket to close with 1012 after the frame it is on, and
    /// opens no room from now on.
    pub fn stop(&self) {
        self.stopping.send_replace(true);
    }

    /// Closes every room, waiting for the updates and compactions they are
    /// writing, and flushes pending disk materializations.
    pub async fn quiesce(&self) {
        let entries: Vec<(String, Arc<ProjectRoom>)> = self
            .lock()
            .iter()
            .filter_map(|(id, e)| Some((id.clone(), e.slot.get().cloned()?)))
            .collect();
        for (id, room) in &entries {
            room.close().await;
            self.materialize_if_dirty(id).await;
        }
        for (_, room) in entries {
            while room.is_compacting() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        self.open
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// The socket of one sync connection: axum's WebSocket, or a test's.
pub trait Socket:
    Stream<Item = Result<Message, axum::Error>> + Sink<Message, Error = axum::Error> + Unpin + Send
{
}

impl<S> Socket for S where
    S: Stream<Item = Result<Message, axum::Error>>
        + Sink<Message, Error = axum::Error>
        + Unpin
        + Send
{
}

/// Sends the close frame and reads, discarding, until the client answers
/// it, all within [`CLOSE_WAIT`]. The caller drops the socket afterwards
/// either way. Reading matters: a socket dropped with frames the client
/// sent still unread ends with a TCP reset, and the client may then never
/// see the close frame and its code.
pub(crate) async fn close_with(socket: &mut impl Socket, code: u16, reason: &str) {
    let frame = Message::Close(Some(CloseFrame {
        code,
        reason: reason.to_owned().into(),
    }));
    let deadline = Instant::now() + CLOSE_WAIT;
    if !matches!(
        tokio::time::timeout_at(deadline, socket.send(frame)).await,
        Ok(Ok(()))
    ) {
        return;
    }
    while let Ok(Some(Ok(message))) = tokio::time::timeout_at(deadline, socket.next()).await {
        if matches!(message, Message::Close(_)) {
            break;
        }
    }
}

async fn refuse(socket: &mut impl Socket, e: &SyncError) {
    close_with(socket, e.close_code(), &e.to_string()).await;
}

/// Sends `frame`, in parts when it is long. Each message must go out within
/// [`SEND_WAIT`].
async fn send(socket: &mut impl Socket, frame: &Frame) -> Result<(), End> {
    for message in split(frame, PART) {
        match tokio::time::timeout(SEND_WAIT, socket.send(Message::Binary(message.into()))).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return Err(End::Gone),
            Err(_) => return Err(End::Refused(SyncError::TooSlow)),
        }
    }
    Ok(())
}

enum End {
    /// The client closed or went quiet.
    Gone,
    Refused(SyncError),
    /// The grant ended.
    Ended(Ended),
    /// The server stops.
    Stopping,
}

const STOPPING: &str = "the server is restarting";

/// Resolves when the server stops. Cancel-safe.
async fn stopped(stopping: &mut watch::Receiver<bool>) {
    let _ = stopping.wait_for(|s| *s).await.map(drop);
}

/// A multi-part frame on its way in.
struct Transfer {
    deadline: Instant,
    /// The quota its declared length holds, handed to the room with it.
    held: Reservation,
    /// Its share of the server's transfer budget.
    _budget: OwnedSemaphorePermit,
}

/// Runs one client connection. Access was checked before the upgrade, and
/// `grant` keeps the socket open only while that access lasts: a sign-out,
/// an expired session, a deleted account, a removed membership or a deleted
/// project closes it at once, even while a send waits on the client, and the
/// room writes no update after that. A role change that takes away writing
/// closes it with 4003; one that gives writing takes effect at once.
///
/// When the server stops, the socket closes with 1012 between frames, so an
/// update that has arrived is written and acknowledged first.
#[expect(clippy::too_many_lines, reason = "one loop over the socket's events")]
pub async fn run(mut socket: impl Socket, rooms: Rooms, project: String, grant: Grant) {
    let mut ending = grant.ending();
    let mut stopping = rooms.stopping.subscribe();
    let mut parts = Assembler::new(PART);
    let hello = match tokio::time::timeout(HELLO_WAIT, socket.next()).await {
        Ok(Some(Ok(Message::Binary(bytes)))) => parts.push(&bytes, |_| Err(SyncError::Unexpected)),
        _ => return close_with(&mut socket, close::MALFORMED, "expected Hello").await,
    };
    let hello = match hello {
        Ok(Some(frame)) => frame,
        Ok(None) => return refuse(&mut socket, &SyncError::Unexpected).await,
        Err(e) => return refuse(&mut socket, &e).await,
    };
    if let Some(end) = grant.ended() {
        return close_with(&mut socket, end.code, end.reason).await;
    }
    let room = match rooms.get(&project).await {
        Ok(room) => room,
        Err(SyncError::Closed) => {
            return close_with(&mut socket, close::RESTARTING, STOPPING).await;
        }
        Err(e) => return refuse(&mut socket, &e).await,
    };
    let (peer, mut rx) = match room.join(hello, grant.access()) {
        Ok(joined) => joined,
        Err(SyncError::Closed) => {
            let end = grant.ended();
            let (code, reason) = end.map_or((close::RESTARTING, STOPPING), |e| (e.code, e.reason));
            return close_with(&mut socket, code, reason).await;
        }
        Err(e) => return refuse(&mut socket, &e).await,
    };
    let mut transfer: Option<Transfer> = None;
    let end = loop {
        let deadline = transfer.as_ref().map(|t| t.deadline);
        let expired = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now));
        tokio::select! {
            biased;
            end = ending.wait() => break End::Ended(end),
            () = stopped(&mut stopping) => break End::Stopping,
            () = expired, if deadline.is_some() => break End::Refused(SyncError::TimedOut),
            frame = rx.recv() => {
                let Some(frame) = frame else { break End::Refused(SyncError::TooSlow) };
                let expired = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now));
                tokio::select! {
                    biased;
                    end = ending.wait() => break End::Ended(end),
                    () = expired, if deadline.is_some() => break End::Refused(SyncError::TimedOut),
                    sent = send(&mut socket, &frame) => if let Err(end) = sent { break end },
                }
            }
            msg = tokio::time::timeout(IDLE, socket.next()) => {
                let Ok(Some(Ok(msg))) = msg else { break End::Gone };
                let bytes = match msg {
                    Message::Binary(bytes) => bytes,
                    Message::Close(_) => break End::Gone,
                    _ => continue,
                };
                if let Some(end) = grant.ended() {
                    break End::Ended(end);
                }
                let frame = match parts.push(&bytes, |total| {
                    let held = room.reserve(total.saturating_sub(UPDATE_HEADER))?;
                    let budget = u32::try_from(total)
                        .ok()
                        .and_then(|n| Arc::clone(&rooms.transfers).try_acquire_many_owned(n).ok())
                        .ok_or(SyncError::Busy)?;
                    transfer = Some(Transfer {
                        deadline: Instant::now() + transfer_time(total),
                        held,
                        _budget: budget,
                    });
                    Ok(())
                }) {
                    Ok(Some(frame)) => frame,
                    Ok(None) => continue,
                    Err(e) => break End::Refused(e),
                };
                let held = transfer.take().map(|t| t.held);
                let is_update = matches!(frame, Frame::Update(_));
                match room.receive(peer, frame, held).await {
                    Ok(()) => {
                        if is_update {
                            rooms.note_edit(&project, room.edits());
                        }
                    }
                    Err(SyncError::Ended | SyncError::Forbidden) if grant.ended().is_some() => {
                        break End::Ended(grant.ended().unwrap_or(crate::access::End {
                            code: close::SIGNED_OUT,
                            reason: "signed out; sign in again",
                        }));
                    }
                    Err(SyncError::Closed) => {
                        break match grant.ended() {
                            Some(end) => End::Ended(end),
                            None => End::Stopping,
                        };
                    }
                    Err(e) => break End::Refused(e),
                }
            }
        }
    };
    let remaining = room.leave(peer);
    if remaining == 0 {
        rooms.checkpoint_if_dirty(&project, &room).await;
        rooms.materialize_if_dirty(&project).await;
    }
    // Whatever was on its way in, and the grant, are given back before the
    // close, which may wait on the client.
    drop((transfer, parts, ending, grant));
    match end {
        End::Gone => {}
        End::Refused(e) => {
            tracing::info!(project, code = e.close_code(), "closing a sync socket");
            refuse(&mut socket, &e).await;
        }
        End::Ended(end) => close_with(&mut socket, end.code, end.reason).await,
        End::Stopping => close_with(&mut socket, close::RESTARTING, STOPPING).await,
    }
}

#[cfg(test)]
mod tests {
    use std::pin::Pin;
    use std::task::{Context, Poll};

    use futures_channel::mpsc;
    use loro::{ExportMode, LoroDoc};
    use nisaba_sync::PROTOCOL_VERSION;

    use super::*;

    /// The server's end of a socket. `to_client` holds as many messages as
    /// the test asks, so a client that does not read stops the server's
    /// sends the way a full TCP window does.
    struct Fake {
        from_client: mpsc::UnboundedReceiver<Message>,
        to_client: mpsc::Sender<Message>,
    }

    impl Stream for Fake {
        type Item = Result<Message, axum::Error>;
        fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            self.from_client.poll_next_unpin(cx).map(|m| m.map(Ok))
        }
    }

    impl Sink<Message> for Fake {
        type Error = axum::Error;
        fn poll_ready(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            self.to_client.poll_ready(cx).map_err(axum::Error::new)
        }
        fn start_send(mut self: Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
            self.to_client.start_send(item).map_err(axum::Error::new)
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }
        fn poll_close(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            self.to_client.close_channel();
            Poll::Ready(Ok(()))
        }
    }

    struct Client {
        tx: mpsc::UnboundedSender<Message>,
        rx: mpsc::Receiver<Message>,
        parts: Assembler,
        session: tokio::task::JoinHandle<()>,
    }

    impl Client {
        fn send(&self, frame: &Frame) {
            for m in split(frame, PART) {
                self.tx.unbounded_send(Message::Binary(m.into())).unwrap();
            }
        }

        /// The next whole frame; panics on a close.
        async fn frame(&mut self) -> Frame {
            loop {
                match self.rx.next().await {
                    Some(Message::Binary(bytes)) => {
                        if let Some(frame) = self.parts.push(&bytes, |_| Ok(())).unwrap() {
                            return frame;
                        }
                    }
                    other => panic!("expected a frame, got {other:?}"),
                }
            }
        }

        /// Reads until the close frame and returns its code, or `None` when
        /// the socket ended without one.
        async fn closed(&mut self) -> Option<u16> {
            while let Some(m) = self.rx.next().await {
                if let Message::Close(frame) = m {
                    return frame.map(|f| f.code);
                }
            }
            None
        }
    }

    struct Setup {
        _dir: tempfile::TempDir,
        store: Store,
        rooms: Rooms,
    }

    const BUDGET: usize = 256 << 20;

    fn setup(budget: usize) -> Setup {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store
            .create_account(
                &crate::api::User {
                    id: "u".into(),
                    email: "u@example.org".into(),
                    name: "U".into(),
                    is_admin: false,
                    has_password: true,
                },
                "x",
            )
            .unwrap()
            .unwrap();
        store.create_session("t", "u").unwrap();
        store.create_project("p", "P", "u").unwrap();
        store.create_project("q", "Q", "u").unwrap();
        let rooms = Rooms::new(store.clone(), budget);
        Setup {
            _dir: dir,
            store,
            rooms,
        }
    }

    impl Setup {
        /// Opens a session to `project` whose client buffers `window`
        /// messages beyond the one every sender may always put in.
        async fn connect(&self, project: &str, window: usize) -> Client {
            let grant = self.store.grant("t", project).unwrap().unwrap();
            let (tx, from_client) = mpsc::unbounded();
            let (to_client, rx) = mpsc::channel(window);
            let fake = Fake {
                from_client,
                to_client,
            };
            let session = tokio::spawn(run(fake, self.rooms.clone(), project.to_owned(), grant));
            let mut client = Client {
                tx,
                rx,
                parts: Assembler::new(PART),
                session,
            };
            client.send(&Frame::Hello {
                protocol: PROTOCOL_VERSION,
                version: Vec::new(),
            });
            assert!(matches!(client.frame().await, Frame::Welcome { .. }));
            client
        }

        fn budget_left(&self) -> usize {
            self.rooms.transfers.available_permits()
        }
    }

    /// Lets every task run until all of them wait, without moving the clock
    /// past any deadline that matters here.
    async fn settle() {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }

    fn noise(len: usize) -> String {
        let mut x = 0x9e37_79b9_7f4a_7c15_u64;
        (0..len)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                char::from(b'a' + u8::try_from(x % 26).unwrap())
            })
            .collect()
    }

    fn edit(text: &str) -> Vec<u8> {
        let doc = LoroDoc::new();
        doc.get_text("main").insert(0, text).unwrap();
        doc.commit();
        doc.export(ExportMode::all_updates()).unwrap()
    }

    #[test]
    fn the_transfer_deadline_grows_with_the_size_from_a_floor() {
        assert_eq!(transfer_time(1), Duration::from_secs(38));
        assert_eq!(transfer_time(1 << 20), Duration::from_secs(38));
        assert_eq!(transfer_time((1 << 20) + 1), Duration::from_secs(46));
        assert_eq!(transfer_time(32 << 20), Duration::from_secs(30 + 8 * 32));
    }

    #[tokio::test(start_paused = true)]
    async fn a_transfer_past_its_deadline_is_closed_and_gives_back_what_it_held() {
        let s = setup(BUDGET);
        let room = s.rooms.get("p").await.unwrap();
        let full = room.space();
        let mut a = s.connect("p", 8).await;
        let total = (1 << 20) + UPDATE_HEADER;
        a.send(&Frame::Begin {
            total: u32::try_from(total).unwrap(),
        });
        a.send(&Frame::Part {
            index: 0,
            bytes: vec![0; 1000],
        });
        let begun = Instant::now();
        settle().await;
        assert_eq!(room.space(), full - (1 << 20), "the Begin holds its quota");
        assert_eq!(s.budget_left(), BUDGET - total, "and its memory");
        assert_eq!(a.closed().await, Some(close::TIMED_OUT));
        let took = begun.elapsed();
        assert!(
            took >= transfer_time(total) && took < transfer_time(total) + Duration::from_secs(1),
            "{took:?}"
        );
        a.session.await.unwrap();
        assert_eq!(room.space(), full);
        assert_eq!(s.budget_left(), BUDGET);
    }

    #[tokio::test(start_paused = true)]
    async fn a_begin_beyond_the_transfer_budget_is_told_to_try_again() {
        let s = setup(40 << 20);
        let other = s.rooms.get("q").await.unwrap();
        let other_space = other.space();
        let first = s.connect("p", 8).await;
        let mut second = s.connect("q", 8).await;
        let begin = Frame::Begin { total: 30 << 20 };
        first.send(&begin);
        settle().await;
        second.send(&begin);
        assert_eq!(second.closed().await, Some(close::TRY_AGAIN));
        // What the refused Begin reserved in its own project is back.
        second.session.await.unwrap();
        assert_eq!(other.space(), other_space);
        // Once the first transfer is gone, the same Begin is taken.
        drop(first.tx);
        first.session.await.unwrap();
        assert_eq!(s.budget_left(), 40 << 20);
        let third = s.connect("q", 8).await;
        third.send(&begin);
        settle().await;
        assert_eq!(s.budget_left(), 10 << 20);
        assert!(!third.session.is_finished());
    }

    #[tokio::test(start_paused = true)]
    async fn a_begin_that_does_not_fit_beside_another_is_told_to_try_again() {
        let s = setup(BUDGET);
        let room = s.rooms.get("p").await.unwrap();
        let a = s.connect("p", 8).await;
        let mut b = s.connect("p", 8).await;
        // Each fits alone; together they hold one byte more than is left.
        let half = Frame::Begin {
            total: u32::try_from(room.space() / 2 + 1 + UPDATE_HEADER).unwrap(),
        };
        a.send(&half);
        settle().await;
        b.send(&half);
        assert_eq!(b.closed().await, Some(close::TRY_AGAIN));
        assert!(!a.session.is_finished());
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_stops_reading_is_closed() {
        let s = setup(BUDGET);
        let room = s.rooms.get("p").await.unwrap();
        let a = s.connect("p", 0).await;
        for word in ["one", "two", "three"] {
            room.apply(&edit(word), &nisaba_sync::always(nisaba_sync::Role::Editor))
                .await
                .unwrap();
        }
        let start = Instant::now();
        tokio::time::timeout(Duration::from_secs(600), a.session)
            .await
            .expect("the session ends")
            .unwrap();
        let took = start.elapsed();
        assert!(
            took >= SEND_WAIT && took <= SEND_WAIT + CLOSE_WAIT + Duration::from_secs(1),
            "{took:?}"
        );
        assert_eq!(room.peers(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn an_ended_grant_closes_without_waiting_for_a_send() {
        let s = setup(BUDGET);
        let room = s.rooms.get("p").await.unwrap();
        let a = s.connect("p", 0).await;
        for word in ["one", "two", "three"] {
            room.apply(&edit(word), &nisaba_sync::always(nisaba_sync::Role::Editor))
                .await
                .unwrap();
        }
        // The session is now stuck in a send the client never takes.
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert!(!a.session.is_finished());
        s.store.delete_session("t").unwrap();
        let start = Instant::now();
        tokio::time::timeout(Duration::from_secs(600), a.session)
            .await
            .expect("the session ends")
            .unwrap();
        assert!(start.elapsed() <= CLOSE_WAIT, "{:?}", start.elapsed());
        assert_eq!(room.peers(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_reader_gets_a_large_snapshot_in_parts() {
        let s = setup(BUDGET);
        let room = s.rooms.get("p").await.unwrap();
        let big = noise(6 << 20);
        room.apply(&edit(&big), &nisaba_sync::always(nisaba_sync::Role::Editor))
            .await
            .unwrap();
        let grant = s.store.grant("t", "p").unwrap().unwrap();
        let (tx, from_client) = mpsc::unbounded();
        let (to_client, mut rx) = mpsc::channel(0);
        let session = tokio::spawn(run(
            Fake {
                from_client,
                to_client,
            },
            s.rooms.clone(),
            "p".into(),
            grant,
        ));
        tx.unbounded_send(Message::Binary(
            Frame::Hello {
                protocol: PROTOCOL_VERSION,
                version: Vec::new(),
            }
            .encode()
            .into(),
        ))
        .unwrap();
        let mut parts = Assembler::new(PART);
        let mut messages = 0;
        let welcome = loop {
            // Each message waits most of the send deadline before it is read.
            tokio::time::sleep(SEND_WAIT.saturating_sub(Duration::from_secs(5))).await;
            let Some(Message::Binary(bytes)) = rx.next().await else {
                panic!("the session closed after {messages} messages");
            };
            messages += 1;
            if let Some(frame) = parts.push(&bytes, |_| Ok(())).unwrap() {
                break frame;
            }
        };
        assert!(messages > 6, "{messages}");
        let Frame::Welcome { catch_up, .. } = welcome else {
            panic!("expected Welcome")
        };
        let doc = LoroDoc::new();
        doc.import(&catch_up).unwrap();
        assert_eq!(doc.get_text("main").to_string(), big);
        assert!(!session.is_finished());
    }

    #[tokio::test]
    async fn failed_auto_checkpoint_preserves_dirty_state_for_retry() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store
            .create_account(
                &crate::api::User {
                    id: "u".into(),
                    email: "u@example.org".into(),
                    name: "U".into(),
                    is_admin: false,
                    has_password: true,
                },
                "x",
            )
            .unwrap()
            .unwrap();
        store.create_project("p", "P", "u").unwrap();
        let rooms =
            Rooms::with_auto_checkpoint_interval(store.clone(), BUDGET, Duration::from_millis(20));

        let room = rooms.get("p").await.unwrap();
        room.apply(
            &edit("hello"),
            &nisaba_sync::always(nisaba_sync::Role::Editor),
        )
        .await
        .unwrap();
        rooms.note_edit("p", room.edits());

        // Inject a transient SQLite failure on checkpoint inserts.
        let conn = rusqlite::Connection::open(dir.path().join("nisaba.db")).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_cp BEFORE INSERT ON checkpoints
             BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;",
        )
        .unwrap();

        tokio::time::sleep(Duration::from_millis(30)).await;
        rooms.checkpoint_due().await;
        assert!(
            store.list_checkpoints("p").unwrap().is_empty(),
            "checkpoint insert should have failed"
        );

        // Clear the transient failure; the next sweep must retry without any new edit.
        conn.execute_batch("DROP TRIGGER fail_cp;").unwrap();
        rooms.checkpoint_due().await;
        let list = store.list_checkpoints("p").unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].kind, CheckpointKind::Auto);
    }

    #[tokio::test]
    async fn note_checkpointed_preserves_timer_when_newer_edits_exist() {
        let s = setup(BUDGET);
        let rooms = Rooms::with_auto_checkpoint_interval(
            s.store.clone(),
            BUDGET,
            Duration::from_millis(20),
        );
        let room = rooms.get("p").await.unwrap();
        room.apply(
            &edit("one"),
            &nisaba_sync::always(nisaba_sync::Role::Editor),
        )
        .await
        .unwrap();
        let edits_at_manual = room.edits();
        rooms.note_edit("p", edits_at_manual);

        // Simulate a concurrent edit arriving before note_checkpointed runs for the manual save.
        room.apply(
            &edit("two"),
            &nisaba_sync::always(nisaba_sync::Role::Editor),
        )
        .await
        .unwrap();
        rooms.note_checkpointed("p", &room, edits_at_manual);

        tokio::time::sleep(Duration::from_millis(30)).await;
        rooms.checkpoint_due().await;
        let list = s.store.list_checkpoints("p").unwrap();
        assert_eq!(
            list.len(),
            1,
            "the edit after the manual checkpoint must still be auto-checkpointed"
        );
    }

    #[tokio::test]
    async fn sweep_concurrent_room_replacement_never_panics_and_preserves_activity() {
        let s = setup(BUDGET);
        let rooms = Rooms::with_auto_checkpoint_interval(
            s.store.clone(),
            BUDGET,
            Duration::from_millis(20),
        );

        // Open and drop "p" so it is idle and eligible for sweep.
        let idle = rooms.get("p").await.unwrap();
        drop(idle);
        assert_eq!(rooms.sweep(), 1);
        assert_eq!(rooms.len(), 0);

        // Reopen "p", record an edit, and race sweeps while opening/dropping "q".
        let active = rooms.get("p").await.unwrap();
        active
            .apply(
                &edit("keep me"),
                &nisaba_sync::always(nisaba_sync::Role::Editor),
            )
            .await
            .unwrap();
        rooms.note_edit("p", active.edits());

        let sweeper = rooms.clone();
        let sweep_task = tokio::spawn(async move {
            for _ in 0..50 {
                let _ = sweeper.sweep();
                tokio::task::yield_now().await;
            }
        });
        let opener = rooms.clone();
        let open_task = tokio::spawn(async move {
            for _ in 0..50 {
                let q = opener.get("q").await.unwrap();
                drop(q);
                tokio::task::yield_now().await;
            }
        });
        sweep_task.await.unwrap();
        open_task.await.unwrap();

        // Active room "p" must still have its activity intact and auto-checkpoint when due.
        tokio::time::sleep(Duration::from_millis(30)).await;
        rooms.checkpoint_due().await;
        let list = s.store.list_checkpoints("p").unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].kind, CheckpointKind::Auto);
    }

    #[tokio::test]
    async fn rooms_get_evicts_and_reloads_stale_epoch_room() {
        let s = setup(BUDGET);
        let old_room = s.rooms.get("p").await.unwrap();
        let old_epoch = old_room.epoch().to_owned();

        let imported = LoroDoc::new();
        nisaba_sync::configure_text_styles(&imported);
        imported.get_text("main").insert(0, "replaced").unwrap();
        imported.commit();
        let imported_snap = imported.export(ExportMode::Snapshot).unwrap();

        // Replace in the store WITHOUT calling rooms.evict first, simulating
        // a client arriving in the window between DB commit and evict.
        let new_epoch = s
            .store
            .replace_project_document("p", "u", &imported_snap, &[])
            .unwrap()
            .unwrap();
        assert_ne!(new_epoch, old_epoch);

        let fresh_room = s.rooms.get("p").await.unwrap();
        assert_eq!(fresh_room.epoch(), new_epoch);
        assert!(old_room.is_closed());
        assert_eq!(
            fresh_room.read(|d| d.get_text("main").to_string()),
            "replaced"
        );
    }

    #[tokio::test]
    async fn note_edit_does_not_stall_when_edits_arrive_during_materialization() {
        let s = setup(BUDGET);
        let rooms = Rooms::new(s.store.clone(), BUDGET)
            .with_materialize_debounce(Duration::from_millis(15));
        let room = rooms.get("p").await.unwrap();

        let make_file_update = |content: &str| {
            let doc = LoroDoc::new();
            let files = doc.get_map(crate::project::FILES);
            let f = files.insert_container("f1", loro::LoroMap::new()).unwrap();
            f.insert("path", "main.typ").unwrap();
            let t = f.insert_container("text", loro::LoroText::new()).unwrap();
            t.insert(0, content).unwrap();
            doc.commit();
            doc.export(ExportMode::Snapshot).unwrap()
        };

        // First edit creates main.typ and schedules debounced materialization.
        room.apply(
            &make_file_update("= First\n"),
            &nisaba_sync::always(nisaba_sync::Role::Editor),
        )
        .await
        .unwrap();
        rooms.note_edit("p", room.edits());

        // Simulate the exact race: another edit arrives while `last_edit` is already Some
        // (and even right as the first materialization runs).
        tokio::time::sleep(Duration::from_millis(10)).await;
        room.apply(
            &make_file_update("= Second\n"),
            &nisaba_sync::always(nisaba_sync::Role::Editor),
        )
        .await
        .unwrap();
        rooms.note_edit("p", room.edits());

        // Wait for the debounced loop to finish, then issue a third edit after a brief pause
        // to prove the materializer re-arms and never stalls permanently.
        tokio::time::sleep(Duration::from_millis(80)).await;
        let materialized_path = s.store.dir().join("projects").join("p").join("main.typ");
        assert!(materialized_path.is_file());

        // Update the existing LoroText with a third edit.
        let update3 = room.read(|doc| {
            let clone = LoroDoc::new();
            clone
                .import(&doc.export(ExportMode::Snapshot).unwrap())
                .unwrap();
            let vv = clone.oplog_vv();
            if let Some(loro::ValueOrContainer::Container(loro::Container::Map(f))) =
                clone.get_map(crate::project::FILES).get("f1")
                && let Some(loro::ValueOrContainer::Container(loro::Container::Text(t))) =
                    f.get("text")
            {
                t.insert(0, "// final\n").unwrap();
            }
            clone.commit();
            clone.export(ExportMode::updates(&vv)).unwrap()
        });
        room.apply(&update3, &nisaba_sync::always(nisaba_sync::Role::Editor))
            .await
            .unwrap();
        rooms.note_edit("p", room.edits());

        tokio::time::sleep(Duration::from_millis(80)).await;
        let on_disk = std::fs::read_to_string(&materialized_path).unwrap();
        assert!(
            on_disk.starts_with("// final\n"),
            "expected third edit to materialize without stalling, got: {on_disk:?}"
        );
    }
}
