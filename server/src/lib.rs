//! Relays and stores Tandem documents.

pub mod connection;
pub mod document;
pub mod log;
pub mod protocol;
pub mod wire;

use std::fs::File;
use std::io;
use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::extract::{State, WebSocketUpgrade};
use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use tokio::sync::{Semaphore, watch};
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;

use connection::Limits;
use document::Documents;

/// The largest message a client may send. The editor splits larger updates.
pub const MAX_MESSAGE: usize = 1024 * 1024;

pub struct Config {
    pub data: PathBuf,
    /// The built editor page.
    pub web: PathBuf,
    pub max_document_bytes: u64,
    pub max_connections: usize,
    pub limits: Limits,
}

struct App {
    documents: Documents,
    limits: Limits,
    connections: Arc<Semaphore>,
    shutdown: watch::Receiver<bool>,
    /// Held so that no second server writes to the same folder.
    _lock: File,
}

pub struct Server {
    pub router: Router,
    connections: Arc<Semaphore>,
    max_connections: usize,
}

impl Server {
    /// Waits until every connection has been closed.
    pub async fn drained(&self) {
        let all = u32::try_from(self.max_connections).unwrap_or(u32::MAX);
        let _ = self.connections.acquire_many(all).await;
    }
}

/// Builds the server. Connections close when `shutdown` becomes true.
pub fn build(config: Config, shutdown: watch::Receiver<bool>) -> io::Result<Server> {
    std::fs::create_dir_all(&config.data)?;
    let lock = File::create(config.data.join("lock"))?;
    lock.try_lock()
        .map_err(|_| io::Error::other("another server is using this data folder"))?;
    let max_connections = config.max_connections.min(Semaphore::MAX_PERMITS);
    let connections = Arc::new(Semaphore::new(max_connections));
    let app = App {
        documents: Documents::new(config.data, config.max_document_bytes),
        limits: config.limits,
        connections: connections.clone(),
        shutdown,
        _lock: lock,
    };

    let header = |name: HeaderName, value: &'static str| {
        SetResponseHeaderLayer::overriding(name, HeaderValue::from_static(value))
    };
    let router = Router::new()
        .route("/sync", get(sync))
        .route("/health", get(|| async { "ok" }))
        .with_state(Arc::new(app))
        .fallback_service(ServeDir::new(config.web))
        .layer(header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
        ))
        // The link is the key to a document, so it must not travel to other sites.
        .layer(header(header::REFERRER_POLICY, "no-referrer"))
        .layer(header(header::X_CONTENT_TYPE_OPTIONS, "nosniff"))
        // Always ask whether a file has changed. The page keeps its own copy for offline use.
        .layer(header(header::CACHE_CONTROL, "no-cache"));
    Ok(Server {
        router,
        connections,
        max_connections,
    })
}

async fn sync(State(app): State<Arc<App>>, upgrade: WebSocketUpgrade) -> Response {
    let Ok(permit) = app.connections.clone().try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    upgrade
        .max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(async move |socket| {
            let shutdown = app.shutdown.clone();
            connection::serve(socket, &app.documents, &app.limits, shutdown).await;
            drop(permit);
        })
}
