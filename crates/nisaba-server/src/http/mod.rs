//! HTTP: the routes of [`crate::api::routes::ROUTES`], the sync upgrade and
//! the embedded web client, behind `tower-sessions`, `axum-login`, origin
//! checks, security headers, and compression; and beside them the MCP
//! endpoint for agents ([`mcp`]), which takes keys instead of cookies.

mod account;
mod agents;
mod archive;
mod checkpoints;
mod disk;
mod files;
mod git;
mod invitations;
mod mcp;
mod panel;
mod projects;
mod share_links;
mod socket;
mod valid;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, PathRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, FromRequest, FromRequestParts, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodRouter, delete, get, patch, post, put};
use axum_login::AuthManagerLayerBuilder;
use serde::de::DeserializeOwned;
use tower_http::compression::CompressionLayer;
use tower_http::compression::predicate::{Predicate as _, SizeAbove};
use tower_sessions::cookie::SameSite;
use tower_sessions::{Expiry, Session as TowerSession, SessionManagerLayer};

use crate::api::routes::{self, Body as RouteBody};
use crate::api::{ApiError, ErrorCode, GuestSession, Role, User};
use crate::auth::{AuthBackend, AuthSession};
use crate::config::{self, PublicAddress};
use crate::export::Exporter;
use crate::fonts::Fonts;
use crate::git_sync::GitLocks;
use crate::limits;
use crate::packages::Packages;
use crate::passwords::{Busy, Cost, Passwords};
use crate::store::{GUEST_SESSION_KEY, Store, StoreError};
use crate::sync::Rooms;

/// What [`App::new`] needs beyond the store.
pub struct Options {
    pub public: PublicAddress,
    pub allow_insecure_http: bool,
    pub allow_local_git: bool,
    pub projects_root: Option<PathBuf>,
    pub exporter: Exporter,
    pub transfer_bytes: usize,
    pub passwords: Cost,
    pub packages: config::Packages,
}

/// The server state every route shares.
#[derive(Clone)]
pub struct App {
    inner: Arc<Inner>,
}

struct Inner {
    store: Store,
    rooms: Rooms,
    public: PublicAddress,
    allow_insecure_http: bool,
    allow_local_git: bool,
    projects_root: Option<PathBuf>,
    exporter: Exporter,
    passwords: Arc<Passwords>,
    packages: Packages,
    fonts: Fonts,
    git_locks: GitLocks,
    sockets: Mutex<HashMap<String, usize>>,
    open_sockets: tokio::sync::watch::Sender<usize>,
    panels: Arc<panel::Panels>,
    stopping: tokio::sync::watch::Sender<bool>,
}

impl App {
    pub fn new(store: Store, options: Options) -> Result<Self, String> {
        let passwords = Arc::new(Passwords::new(
            limits::PASSWORD_WORKERS,
            limits::PASSWORD_QUEUE,
            options.passwords,
        )?);
        let fonts = Fonts::load(&store.dir().join("fonts"))?;
        let packages = Packages::new(store.dir().join("packages"), options.packages);
        let (stopping, _) = tokio::sync::watch::channel(false);
        Ok(Self {
            inner: Arc::new(Inner {
                rooms: Rooms::new(store.clone(), options.transfer_bytes)
                    .with_projects_root(options.projects_root.clone()),
                store,
                public: options.public,
                allow_insecure_http: options.allow_insecure_http,
                allow_local_git: options.allow_local_git,
                projects_root: options.projects_root,
                exporter: options.exporter,
                passwords,
                packages,
                fonts,
                git_locks: GitLocks::default(),
                sockets: Mutex::default(),
                open_sockets: tokio::sync::watch::channel(0).0,
                panels: Arc::default(),
                stopping,
            }),
        })
    }

    #[must_use]
    pub fn rooms(&self) -> &Rooms {
        &self.inner.rooms
    }

    #[must_use]
    pub fn store(&self) -> &Store {
        &self.inner.store
    }

    #[must_use]
    pub fn passwords(&self) -> &Passwords {
        &self.inner.passwords
    }

    #[must_use]
    pub fn passwords_arc(&self) -> Arc<Passwords> {
        Arc::clone(&self.inner.passwords)
    }

    #[must_use]
    pub fn fonts(&self) -> &Fonts {
        &self.inner.fonts
    }

    #[must_use]
    pub fn exporter(&self) -> &Exporter {
        &self.inner.exporter
    }

    #[must_use]
    pub fn projects_root(&self) -> Option<&std::path::Path> {
        self.inner.projects_root.as_deref()
    }

    #[must_use]
    pub fn allow_insecure_http(&self) -> bool {
        self.inner.allow_insecure_http
    }

    #[must_use]
    pub fn allow_local_git(&self) -> bool {
        self.inner.allow_local_git
    }

    #[must_use]
    pub fn git_locks(&self) -> &GitLocks {
        &self.inner.git_locks
    }

    pub fn stop(&self) {
        self.inner.stopping.send_replace(true);
        self.inner.exporter.stop();
        self.inner.rooms.stop();
    }

    pub async fn sockets_closed(&self) {
        let mut open = self.inner.open_sockets.subscribe();
        let _ = open.wait_for(|n| *n == 0).await.map(drop);
    }

    fn is_stopping(&self) -> bool {
        *self.inner.stopping.borrow()
    }

    fn store_ref(&self) -> &Store {
        &self.inner.store
    }
}

/// An error answer: an [`ApiError`] and its status.
#[derive(Debug)]
pub struct Fail(pub ApiError);

impl Fail {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self(ApiError {
            code,
            message: message.into(),
            field: None,
            retry_after: None,
            problems: None,
        })
    }

    pub fn field(field: &str, message: impl Into<String>) -> Self {
        let mut fail = Self::new(ErrorCode::InvalidField, message);
        fail.0.field = Some(field.to_owned());
        fail
    }

    #[must_use]
    pub fn retry(mut self, wait: Duration) -> Self {
        let secs = wait.as_secs() + u64::from(wait.subsec_nanos() > 0);
        self.0.retry_after = Some(secs.max(1));
        self
    }

    pub fn internal(e: impl std::fmt::Display) -> Self {
        tracing::error!(error = %e, "request failed");
        Self::new(ErrorCode::Internal, "the server failed; its log says why")
    }

    fn not_found(what: &str) -> Self {
        Self::new(ErrorCode::NotFound, format!("no such {what}"))
    }
}

impl From<StoreError> for Fail {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::Full(_) => {
                tracing::error!(error = %e, "storage is full");
                Self::new(
                    ErrorCode::StorageFull,
                    "the server's disk is full; nothing was written",
                )
            }
            StoreError::Other(_) => Self::internal(e),
        }
    }
}

impl From<Busy> for Fail {
    fn from(Busy: Busy) -> Self {
        Self::new(ErrorCode::Busy, "the server is busy; try again in a moment")
            .retry(Duration::from_secs(1))
    }
}

impl IntoResponse for Fail {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.code.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut response = (status, axum::Json(&self.0)).into_response();
        if let Some(secs) = self.0.retry_after
            && let Ok(value) = HeaderValue::from_str(&secs.to_string())
        {
            response.headers_mut().insert(header::RETRY_AFTER, value);
        }
        response
    }
}

pub type Answer = Result<Response, Fail>;

pub struct Json<T>(pub T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for Json<T> {
    type Rejection = Fail;

    async fn from_request(req: Request, state: &S) -> Result<Self, Fail> {
        let bytes = Bytes::from_request(req, state)
            .await
            .map_err(|e| body_fail(&e))?;
        serde_json::from_slice(&bytes).map(Json).map_err(|e| {
            Fail::new(
                ErrorCode::InvalidRequest,
                format!("the body is not what this route takes: {e}"),
            )
        })
    }
}

pub struct Raw(pub Bytes);

impl<S: Send + Sync> FromRequest<S> for Raw {
    type Rejection = Fail;

    async fn from_request(req: Request, state: &S) -> Result<Self, Fail> {
        Bytes::from_request(req, state)
            .await
            .map(Raw)
            .map_err(|e| body_fail(&e))
    }
}

fn body_fail(e: &BytesRejection) -> Fail {
    if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
        Fail::new(
            ErrorCode::PayloadTooLarge,
            "the request body is larger than this route takes",
        )
    } else {
        Fail::new(ErrorCode::InvalidRequest, e.body_text())
    }
}

pub struct Query<T>(pub T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequestParts<S> for Query<T> {
    type Rejection = Fail;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Fail> {
        axum::extract::Query::<T>::from_request_parts(parts, state)
            .await
            .map(|q| Query(q.0))
            .map_err(|e: QueryRejection| Fail::new(ErrorCode::InvalidRequest, e.body_text()))
    }
}

pub struct Path<T>(pub T);

impl<S: Send + Sync, T: DeserializeOwned + Send> FromRequestParts<S> for Path<T> {
    type Rejection = Fail;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Fail> {
        axum::extract::Path::<T>::from_request_parts(parts, state)
            .await
            .map(|p| Path(p.0))
            .map_err(|e: PathRejection| Fail::new(ErrorCode::InvalidRequest, e.body_text()))
    }
}

/// A signed-in user caller.
struct Caller {
    user: User,
    session_id: String,
}

/// Either a signed-in user or an active share-link guest.
enum ProjectCaller {
    User {
        caller: Caller,
    },
    Guest {
        guest: GuestSession,
        session_id: String,
    },
}

async fn signed_in(auth_session: &AuthSession, session: &TowerSession) -> Result<Caller, Fail> {
    let not_signed_in = || Fail::new(ErrorCode::NotSignedIn, "sign in first");
    let account = auth_session.user().await.ok_or_else(not_signed_in)?;
    let session_id = session
        .id()
        .map(|id| id.to_string())
        .ok_or_else(not_signed_in)?;
    Ok(Caller {
        user: account.user,
        session_id,
    })
}

async fn active_guest(
    app: &App,
    session: &TowerSession,
    project: Option<&str>,
) -> Result<Option<GuestSession>, Fail> {
    let stored: Option<GuestSession> = session
        .get(GUEST_SESSION_KEY)
        .await
        .map_err(Fail::internal)?;
    let Some(guest) = stored else {
        return Ok(None);
    };
    let target_project = project.unwrap_or(&guest.project_id);
    if guest.project_id != target_project {
        return Ok(None);
    }
    Ok(app.store_ref().active_guest(&guest.id, target_project)?)
}

async fn admin(auth_session: &AuthSession, session: &TowerSession) -> Result<Caller, Fail> {
    let caller = signed_in(auth_session, session).await?;
    if !caller.user.is_admin {
        return Err(Fail::new(
            ErrorCode::Forbidden,
            "only a server administrator may do this",
        ));
    }
    Ok(caller)
}

#[derive(Clone, Copy)]
enum Need {
    Member,
    Editor,
    Owner,
}

/// Checks access for a signed-in project member (guests are NOT allowed).
async fn member(
    app: &App,
    auth_session: &AuthSession,
    session: &TowerSession,
    project: &str,
    need: Need,
) -> Result<(Caller, Role), Fail> {
    let caller = signed_in(auth_session, session).await?;
    let role = app
        .store_ref()
        .role(project, &caller.user.id)?
        .ok_or_else(|| Fail::not_found("project"))?;
    check_need(role, need)?;
    Ok((caller, role))
}

/// Checks access for either a signed-in project member OR a guest whose share
/// link grants access to `project`.
async fn member_or_guest(
    app: &App,
    auth_session: &AuthSession,
    session: &TowerSession,
    project: &str,
    need: Need,
) -> Result<ProjectCaller, Fail> {
    if let Ok(caller) = signed_in(auth_session, session).await
        && let Some(role) = app.store_ref().role(project, &caller.user.id)?
    {
        check_need(role, need)?;
        return Ok(ProjectCaller::User { caller });
    }
    if let Some(guest) = active_guest(app, session, Some(project)).await? {
        if matches!(need, Need::Owner) {
            return Err(Fail::new(
                ErrorCode::Forbidden,
                "only an owner of the project may do this",
            ));
        }
        check_need(guest.role, need)?;
        let session_id = session
            .id()
            .map(|id| id.to_string())
            .ok_or_else(|| Fail::new(ErrorCode::NotSignedIn, "sign in first"))?;
        return Ok(ProjectCaller::Guest { guest, session_id });
    }
    if auth_session.user().await.is_some() {
        Err(Fail::not_found("project"))
    } else {
        Err(Fail::new(ErrorCode::NotSignedIn, "sign in first"))
    }
}

fn check_need(role: Role, need: Need) -> Result<(), Fail> {
    let allowed = match need {
        Need::Member => true,
        Need::Editor => role.writes(),
        Need::Owner => role == Role::Owner,
    };
    if !allowed {
        let what = match need {
            Need::Owner => "only an owner of the project may do this",
            _ => "your role in this project does not allow this",
        };
        return Err(Fail::new(ErrorCode::Forbidden, what));
    }
    Ok(())
}

fn handlers() -> Vec<(&'static str, MethodRouter<App>)> {
    vec![
        ("health", get(account::health)),
        ("session", get(account::session)),
        ("setup", post(account::setup)),
        ("login", post(account::login)),
        ("logout", post(account::logout)),
        ("logout_everywhere", post(account::logout_everywhere)),
        ("account_update", patch(account::rename)),
        ("password_change", post(account::change_password)),
        ("agents_list", get(agents::list)),
        ("agent_create", post(agents::create)),
        ("agent_revoke", delete(agents::revoke)),
        ("users_list", get(account::users)),
        ("user_create", post(account::create_user)),
        ("user_delete", delete(account::delete_user)),
        ("user_reset_link", post(invitations::create_reset_link)),
        ("password_reset_get", get(invitations::get_reset)),
        ("password_reset_complete", post(invitations::complete_reset)),
        ("admin_packages_list", get(files::admin_packages_list)),
        ("admin_package_add", post(files::admin_package_add)),
        ("admin_package_delete", delete(files::admin_package_delete)),
        ("admin_fonts_list", get(files::admin_fonts_list)),
        ("share_link_get", get(share_links::public_get)),
        ("share_link_join", post(share_links::join)),
        ("projects_list", get(projects::list)),
        ("project_create", post(projects::create)),
        ("project_import", post(archive::import_new)),
        ("project_get", get(projects::get)),
        ("project_update", patch(projects::update)),
        ("project_delete", delete(projects::delete)),
        ("project_archive", get(archive::export)),
        ("project_replace_import", post(archive::import_replace)),
        ("share_links_list", get(share_links::list)),
        ("share_link_create", post(share_links::create)),
        ("share_link_revoke", delete(share_links::revoke)),
        ("disk_status", get(disk::status)),
        ("disk_reconcile", post(disk::reconcile)),
        ("git_status", get(git::status)),
        ("git_connect", post(git::connect)),
        ("git_disconnect", delete(git::disconnect)),
        ("git_token_update", put(git::update_token)),
        ("git_pull", post(git::pull)),
        ("git_push", post(git::push)),
        ("git_reconcile", post(git::reconcile)),
        ("members_list", get(projects::members)),
        ("member_add", post(projects::add_member)),
        ("member_update", patch(projects::set_role)),
        ("member_remove", delete(projects::remove_member)),
        ("invitations_list", get(invitations::list)),
        ("invitation_create", post(invitations::create)),
        ("invitation_revoke", delete(invitations::revoke)),
        ("invitation_get", get(invitations::get)),
        ("invitation_accept", post(invitations::accept)),
        ("files", get(files::files)),
        ("checkpoints_list", get(checkpoints::list)),
        ("checkpoint_create", post(checkpoints::create)),
        ("checkpoint_get", get(checkpoints::get)),
        ("checkpoint_restore", post(checkpoints::restore)),
        ("asset_upload", post(files::upload)),
        ("asset_get", get(files::asset)),
        ("export", get(files::export)),
        ("package", get(files::package)),
        ("fonts", get(files::font_catalogue)),
        ("font_file", get(files::font_file)),
        ("sync", get(socket::upgrade)),
        ("agent_panel", get(panel::browser)),
    ]
}

fn api_router() -> Router<App> {
    let mut by_path: Vec<(&'static str, MethodRouter<App>)> = Vec::new();
    for (id, handler) in handlers() {
        let route = routes::route(id);
        let limit = match route.body {
            RouteBody::None => limits::MAX_BODY,
            RouteBody::Json { max, .. } | RouteBody::Bytes { max } => max,
        };
        let handler = handler.layer(DefaultBodyLimit::max(limit));
        match by_path.iter_mut().find(|(path, _)| *path == route.path) {
            Some((_, existing)) => {
                let merged = std::mem::take(existing).merge(handler);
                *existing = merged;
            }
            None => by_path.push((route.path, handler)),
        }
    }
    by_path
        .into_iter()
        .fold(Router::new(), |router, (path, handler)| {
            router.route(path, handler)
        })
}

pub fn router(app: App) -> Router {
    let compress = SizeAbove::new(1024).and(
        |_: StatusCode, _: axum::http::Version, headers: &HeaderMap, _: &axum::http::Extensions| {
            headers
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|t| {
                    t.starts_with("application/json")
                        || t.starts_with("text/")
                        || t.starts_with("image/svg")
                })
        },
    );
    let session_ttl = i64::try_from(limits::SESSION_TTL.as_secs()).unwrap_or(30 * 24 * 3600);
    let session_layer = SessionManagerLayer::new(app.store().clone())
        .with_name(app.inner.public.cookie_name())
        .with_secure(app.inner.public.is_https())
        .with_same_site(SameSite::Lax)
        .with_http_only(true)
        .with_path("/")
        .with_expiry(Expiry::OnInactivity(time::Duration::seconds(session_ttl)));
    let backend = AuthBackend::new(app.store().clone(), app.passwords_arc());
    let auth_layer = AuthManagerLayerBuilder::new(backend, session_layer).build();

    api_router()
        .fallback(crate::web::static_file)
        .method_not_allowed_fallback(method_not_allowed)
        .layer(auth_layer)
        .layer(CompressionLayer::new().compress_when(compress))
        .layer(middleware::from_fn_with_state(app.clone(), same_origin))
        // Beside the cookie sessions and their origin check, not behind them.
        .merge(mcp::router(&app))
        .layer(tower_http::catch_panic::CatchPanicLayer::custom(panicked))
        .layer(middleware::from_fn_with_state(
            app.clone(),
            security_headers,
        ))
        .layer(middleware::from_fn(log_request))
        .with_state(app)
}

async fn method_not_allowed() -> Fail {
    Fail::new(
        ErrorCode::MethodNotAllowed,
        "this path does not take this method",
    )
}

fn panicked(_: Box<dyn std::any::Any + Send + 'static>) -> Response {
    tracing::error!("a request handler panicked");
    Fail::new(ErrorCode::Internal, "the server failed; its log says why").into_response()
}

async fn same_origin(State(app): State<App>, request: Request, next: Next) -> Response {
    let safe = matches!(*request.method(), Method::GET | Method::HEAD);
    if !safe && !app.inner.public.same_origin(request.headers()) {
        return Fail::new(
            ErrorCode::CrossOrigin,
            "a request that changes something must come from a page of this server",
        )
        .into_response();
    }
    next.run(request).await
}

const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
                   style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; \
                   font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; \
                   object-src 'none'; base-uri 'none'; form-action 'self'; \
                   frame-ancestors 'none'";

async fn security_headers(State(app): State<App>, request: Request, next: Next) -> Response {
    let api = request.uri().path().starts_with("/api/");
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    let fixed = [
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_FRAME_OPTIONS, "DENY"),
        (
            header::HeaderName::from_static("cross-origin-opener-policy"),
            "same-origin",
        ),
        (
            header::HeaderName::from_static("cross-origin-resource-policy"),
            "same-origin",
        ),
        (
            header::HeaderName::from_static("permissions-policy"),
            "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        ),
    ];
    for (name, value) in fixed {
        headers.insert(name, HeaderValue::from_static(value));
    }
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static(CSP));
    if api {
        headers
            .entry(header::CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("no-store"));
    }
    if app.inner.public.is_https() {
        headers.insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static("max-age=31536000"),
        );
    }
    response
}

async fn log_request(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let path = redact_log_path(request.uri().path());
    let started = Instant::now();
    let response = next.run(request).await;
    let status = response.status().as_u16();
    let ms = started.elapsed().as_millis();
    if status >= 500 {
        tracing::warn!(%method, path, status, ms, "request");
    } else {
        tracing::debug!(%method, path, status, ms, "request");
    }
    response
}

fn redact_log_path(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("/api/invitations/") {
        return match rest.split_once('/') {
            Some((_, tail)) => format!("/api/invitations/<redacted>/{tail}"),
            None => "/api/invitations/<redacted>".into(),
        };
    }
    if let Some(rest) = path.strip_prefix("/api/share/") {
        return match rest.split_once('/') {
            Some((_, tail)) => format!("/api/share/<redacted>/{tail}"),
            None => "/api/share/<redacted>".into(),
        };
    }
    if path.starts_with("/api/password-resets/") {
        return "/api/password-resets/<redacted>".into();
    }
    if path.starts_with("/invite/") {
        return "/invite/<redacted>".into();
    }
    if path.starts_with("/share/") {
        return "/share/<redacted>".into();
    }
    if path.starts_with("/s/") {
        return "/s/<redacted>".into();
    }
    if path.starts_with("/reset/") {
        return "/reset/<redacted>".into();
    }
    path.to_owned()
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_router_serves_every_described_route() {
        let mut registered: Vec<_> = super::handlers().into_iter().map(|(id, _)| id).collect();
        registered.push("web_client");
        registered.sort_unstable();
        let mut described: Vec<_> = crate::api::routes::ROUTES.iter().map(|r| r.id).collect();
        described.sort_unstable();
        assert_eq!(registered, described);
    }

    #[test]
    fn redact_log_path_hides_short_share_and_secret_tokens() {
        assert_eq!(super::redact_log_path("/s/secret-tok-123"), "/s/<redacted>");
        assert_eq!(
            super::redact_log_path("/share/secret-tok-123"),
            "/share/<redacted>"
        );
        assert_eq!(
            super::redact_log_path("/api/share/secret-tok-123/join"),
            "/api/share/<redacted>/join"
        );
        assert_eq!(
            super::redact_log_path("/invite/secret-inv"),
            "/invite/<redacted>"
        );
        assert_eq!(
            super::redact_log_path("/reset/secret-rst"),
            "/reset/<redacted>"
        );
        assert_eq!(super::redact_log_path("/api/projects"), "/api/projects");
    }
}
