//! One WebSocket connection, from hello to goodbye.

use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{mpsc, watch};
use tokio::time::{Instant, MissedTickBehavior, interval, sleep_until, timeout};

use crate::document::{AppendError, Document, Documents, Peer};
use crate::protocol::{self, HelloError, Request, close};
use crate::wire::decode_update;

#[derive(Debug, Clone)]
pub struct Limits {
    pub peers_per_document: usize,
    /// Messages per second, once `burst` is used up. Large messages count as several.
    pub rate: f64,
    pub burst: f64,
    /// A client that does not take a message within this time is disconnected.
    pub send_timeout: Duration,
    pub ping_every: Duration,
    /// A client that sends nothing at all, not even an answer to a ping, is gone.
    pub silence: Duration,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            peers_per_document: 100,
            rate: 100.0,
            burst: 300.0,
            send_timeout: Duration::from_secs(30),
            ping_every: Duration::from_secs(20),
            silence: Duration::from_secs(60),
        }
    }
}

/// Why a connection ends, as a close code. `None` if the client is already gone.
type End = Option<(u16, &'static str)>;

/// Slows a client down that sends too much. It is not disconnected: the server
/// just reads later, and TCP makes the client wait.
struct Throttle {
    rate: f64,
    burst: f64,
    tokens: f64,
    updated: Instant,
}

impl Throttle {
    fn new(limits: &Limits) -> Throttle {
        Throttle {
            rate: limits.rate,
            burst: limits.burst,
            tokens: limits.burst,
            updated: Instant::now(),
        }
    }

    /// Counts a message and says when the next one may be read.
    fn count(&mut self, bytes: usize) -> Instant {
        let now = Instant::now();
        let earned = (now - self.updated).as_secs_f64() * self.rate;
        self.tokens = (self.tokens + earned).min(self.burst) - 1.0 - bytes as f64 / 16_384.0;
        self.updated = now;
        now + Duration::from_secs_f64((-self.tokens / self.rate).max(0.0))
    }
}

pub async fn serve(
    socket: WebSocket,
    documents: &Documents,
    limits: &Limits,
    mut shutdown: watch::Receiver<bool>,
) {
    let (mut sink, mut stream) = socket.split();
    let end = tokio::select! {
        end = run(&mut sink, &mut stream, documents, limits) => end,
        _ = shutdown.wait_for(|&stop| stop) => Some((close::GOING_AWAY, "the server is restarting")),
    };
    if let Some((code, reason)) = end {
        let frame = CloseFrame {
            code,
            reason: reason.into(),
        };
        let goodbye = async {
            if sink.send(Message::Close(Some(frame))).await.is_ok() {
                // Read on until the client has closed its side. Dropping a connection
                // with unread data can discard the reason before it arrives.
                while let Some(Ok(_)) = stream.next().await {}
            }
        };
        let _ = timeout(Duration::from_secs(2), goodbye).await;
    }
}

async fn run(
    sink: &mut SplitSink<WebSocket, Message>,
    stream: &mut SplitStream<WebSocket>,
    documents: &Documents,
    limits: &Limits,
) -> End {
    let hello = match timeout(Duration::from_secs(10), stream.next()).await {
        Ok(Some(Ok(Message::Binary(message)))) => match protocol::read_hello(&message) {
            Ok(hello) => hello,
            Err(HelloError::OldClient) => {
                return Some((close::OLD_CLIENT, "reload to get the current version"));
            }
            Err(HelloError::Format(error)) => return Some((close::BAD_MESSAGE, error.0)),
        },
        Ok(Some(Ok(_))) => return Some((close::BAD_MESSAGE, "expected a hello")),
        _ => return None,
    };
    let document = match documents.open(&hello.id).await {
        Ok(document) => document,
        Err(error) => {
            eprintln!("could not open a document: {error}");
            return Some((close::STORAGE, "the document could not be opened"));
        }
    };
    let Some((peer, state)) = document.join(hello.state, limits.peers_per_document) else {
        return Some((close::TOO_MANY, "too many people have this document open"));
    };

    // Few answers fit into this channel. A client that sends but does not read fills
    // it and is then not read from any more either.
    let (answers, queue) = mpsc::channel(8);
    let document = peer.document.clone();
    let number = peer.number;
    let (welcome, saved) = (protocol::welcome(&state), answers);
    tokio::select! {
        end = write(sink, peer, welcome, queue, limits) => end,
        end = read(stream, &document, number, saved, limits) => end,
    }
}

async fn read(
    stream: &mut SplitStream<WebSocket>,
    document: &std::sync::Arc<Document>,
    number: u64,
    answers: mpsc::Sender<Bytes>,
    limits: &Limits,
) -> End {
    let mut throttle = Throttle::new(limits);
    loop {
        let message = match timeout(limits.silence, stream.next()).await {
            Ok(Some(Ok(message))) => message,
            Ok(Some(Err(_)) | None) | Err(_) => return None,
        };
        let bytes = match message {
            Message::Binary(bytes) => bytes,
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Text(_) => return Some((close::BAD_MESSAGE, "expected binary messages")),
            Message::Close(_) => return None,
        };
        let next = throttle.count(bytes.len());
        let update = match protocol::read_request(&bytes) {
            Ok(Request::Update(update)) => update,
            Ok(Request::Presence(body)) => {
                document.set_presence(number, body);
                sleep_until(next).await;
                continue;
            }
            Err(error) => return Some((close::BAD_MESSAGE, error.0)),
        };
        let ops = match decode_update(&update) {
            Ok(ops) => ops,
            Err(error) => return Some((close::BAD_MESSAGE, error.0)),
        };
        let answer = match document.append(ops, number).await {
            Ok(state) => protocol::saved(&state),
            Err(AppendError::Full) => protocol::full(),
            Err(AppendError::OutOfSync) => {
                return Some((close::OUT_OF_SYNC, "the update builds on something unknown"));
            }
            Err(AppendError::Storage) => {
                return Some((close::STORAGE, "the update could not be stored"));
            }
        };
        if answers.send(answer).await.is_err() {
            return None;
        }
        sleep_until(next).await;
    }
}

async fn write(
    sink: &mut SplitSink<WebSocket, Message>,
    mut peer: Peer,
    welcome: Bytes,
    mut answers: mpsc::Receiver<Bytes>,
    limits: &Limits,
) -> End {
    let mut ping = interval(limits.ping_every);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut send = async |message: Message| {
        let sent = timeout(limits.send_timeout, sink.send(message)).await;
        matches!(sent, Ok(Ok(())))
    };
    if !send(Message::Binary(welcome)).await {
        return None;
    }
    loop {
        tokio::select! {
            answer = answers.recv() => {
                let sent = match answer {
                    Some(answer) => send(Message::Binary(answer)).await,
                    None => false,
                };
                if !sent {
                    return None;
                }
            }
            _ = ping.tick() => {
                if !send(Message::Ping(Bytes::new())).await {
                    return None;
                }
            }
            () = peer.changed() => {
                loop {
                    match peer.next_update().await {
                        Ok(Some(update)) => {
                            if !send(Message::Binary(protocol::update(&update))).await {
                                return None;
                            }
                        }
                        Ok(None) => break,
                        Err(error) => {
                            eprintln!("could not read a log: {error}");
                            return Some((close::STORAGE, "the document could not be read"));
                        }
                    }
                }
                for (number, body) in peer.next_presence() {
                    if !send(Message::Binary(protocol::presence(number, &body))).await {
                        return None;
                    }
                }
            }
        }
    }
}
