//! An open document: what is in its log, and who is connected.
//!
//! There is no list of messages waiting for each connection. The log itself is the
//! queue, and each connection remembers how far it has read. A slow reader costs one
//! number, and when it catches up it gets what it missed joined into larger updates.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs::File;
use std::io;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use axum::body::Bytes;
use tokio::sync::{mpsc, oneshot, watch};

use crate::log::{self, Log, Place};
use crate::protocol::DocumentId;
use crate::wire::{Op, OpList, State, encode_update, split_ops};

/// The number of recent updates that are kept in memory for connections that are up to date.
const RECENT: usize = 256;
/// Updates that are larger than this are read from disk again instead.
const MAX_RECENT_BYTES: usize = 16 * 1024;
/// About how much a connection that is behind gets in one message.
const BATCH_BYTES: usize = 256 * 1024;
/// The most appends that share one write to disk.
const MAX_COMMIT: usize = 64;
/// Logs with fewer records than this are left as they are.
const COMPACT_AT: usize = 1000;

#[derive(Debug, PartialEq, Eq)]
pub enum AppendError {
    /// The update builds on operations that are not in the log.
    OutOfSync,
    /// The document has reached its size limit.
    Full,
    /// The disk failed. The document has to be opened again.
    Storage,
}

struct Append {
    /// Keeps the document open until the append is done.
    document: Arc<Document>,
    ops: Vec<Op>,
    origin: u64,
    reply: oneshot::Sender<Result<State, AppendError>>,
}

struct Record {
    place: Place,
    /// The connection that sent it, which does not need to get it back.
    origin: u64,
}

struct Presence {
    version: u64,
    body: Bytes,
}

/// What the log contains, without the content.
#[derive(Default)]
struct Index {
    records: Vec<Record>,
    state: State,
    /// For each client, where its operations are: the first clock in each record.
    clients: HashMap<u64, Vec<(u64, usize)>>,
}

impl Index {
    fn add(&mut self, record: Record, ops: &[Op]) {
        let number = self.records.len();
        for op in ops {
            let places = self.clients.entry(op.client).or_default();
            if places.last().is_none_or(|&(_, record)| record != number) {
                places.push((op.clock, number));
            }
            self.state.insert(op.client, op.end());
        }
        self.records.push(record);
    }

    /// The records with operations that `state` lacks, oldest first.
    fn missing(&self, state: &State) -> Vec<usize> {
        let mut found = Vec::new();
        for (client, &end) in &self.state {
            let known = state.get(client).copied().unwrap_or(0);
            if known >= end {
                continue;
            }
            let places = &self.clients[client];
            // The last record that starts at or before the first missing operation.
            let first = places.partition_point(|&(clock, _)| clock <= known) - 1;
            found.extend(places[first..].iter().map(|&(_, record)| record));
        }
        found.sort_unstable();
        found.dedup();
        found
    }
}

struct Shared {
    index: Index,
    reader: Option<Arc<File>>,
    recent: VecDeque<Bytes>,
    presence: BTreeMap<u64, Presence>,
    presence_version: u64,
    peers: usize,
    next_peer: u64,
    /// The disk refused a write. Everyone is sent away, and the log is read again from disk.
    failed: bool,
}

pub struct Document {
    shared: Mutex<Shared>,
    changed: watch::Sender<()>,
    appends: mpsc::Sender<Append>,
}

/// A connection's place in a document. Dropping it tells the others that the person left.
pub struct Peer {
    pub document: Arc<Document>,
    pub number: u64,
    changed: watch::Receiver<()>,
    /// Records from before the connection that the client lacks, last one first.
    backlog: Vec<usize>,
    /// What the client had when it connected.
    known: State,
    /// The next record to send after the backlog.
    next: usize,
    presence_seen: u64,
    visible: Vec<u64>,
}

/// Reads a log and joins its records if that makes it much shorter. Someone who types
/// slowly leaves a record per letter, which takes twenty times the space of the text.
fn load(path: &Path) -> io::Result<(Log, Index)> {
    loop {
        let mut index = Index::default();
        let mut list = OpList::default();
        let log = Log::open(path.to_path_buf(), |place, ops| {
            index.add(Record { place, origin: 0 }, &ops);
            for op in ops {
                list.push(op);
            }
        })?;
        if index.records.len() < COMPACT_AT {
            return Ok((log, index));
        }
        let updates: Vec<Vec<u8>> = split_ops(list.0, BATCH_BYTES)
            .iter()
            .map(|ops| encode_update(ops))
            .collect();
        let size: usize = updates.iter().map(Vec::len).sum();
        if size as u64 * 2 > log.len() {
            return Ok((log, index));
        }
        drop(log);
        log::rewrite(path, &updates)?;
    }
}

impl Document {
    pub fn open(path: &Path, max_bytes: u64) -> io::Result<Arc<Document>> {
        let (log, index) = load(path)?;
        let (appends, queue) = mpsc::channel(MAX_COMMIT);
        let writer = Writer {
            state: index.state.clone(),
            log,
            max_bytes,
            failed: false,
        };
        let document = Arc::new(Document {
            shared: Mutex::new(Shared {
                index,
                reader: writer.log.reader(),
                recent: VecDeque::new(),
                presence: BTreeMap::new(),
                presence_version: 0,
                peers: 0,
                next_peer: 1,
                failed: false,
            }),
            changed: watch::Sender::new(()),
            appends,
        });
        tokio::spawn(commit(writer, queue));
        Ok(document)
    }

    fn shared(&self) -> MutexGuard<'_, Shared> {
        self.shared.lock().expect("no code panics with the lock")
    }

    /// Adds a connection and returns it with the state of the server at that moment.
    pub fn join(self: Arc<Self>, known: State, max_peers: usize) -> Option<(Peer, State)> {
        let mut shared = self.shared();
        if shared.peers >= max_peers {
            return None;
        }
        shared.peers += 1;
        let number = shared.next_peer;
        shared.next_peer += 1;
        let mut backlog = shared.index.missing(&known);
        backlog.reverse();
        let next = shared.index.records.len();
        let state = shared.index.state.clone();
        drop(shared);
        let mut changed = self.changed.subscribe();
        changed.mark_changed(); // so that it looks at the backlog and the presence at once
        let peer = Peer {
            document: self,
            number,
            changed,
            backlog,
            known,
            next,
            presence_seen: 0,
            visible: Vec::new(),
        };
        Some((peer, state))
    }

    /// Stores operations and returns what the log then has of their authors.
    pub async fn append(self: &Arc<Self>, ops: Vec<Op>, origin: u64) -> Result<State, AppendError> {
        let (reply, answer) = oneshot::channel();
        let append = Append {
            document: self.clone(),
            ops,
            origin,
            reply,
        };
        self.appends
            .send(append)
            .await
            .map_err(|_| AppendError::Storage)?;
        answer.await.unwrap_or(Err(AppendError::Storage))
    }

    pub fn set_presence(&self, peer: u64, body: Bytes) {
        let mut shared = self.shared();
        shared.presence_version += 1;
        let version = shared.presence_version;
        if body.is_empty() {
            shared.presence.remove(&peer);
        } else {
            shared.presence.insert(peer, Presence { version, body });
        }
        drop(shared);
        self.changed.send_replace(());
    }
}

/// The only place that writes to the log of a document.
struct Writer {
    log: Log,
    state: State,
    max_bytes: u64,
    failed: bool,
}

struct Accepted {
    ops: Vec<Op>,
    update: Bytes,
}

impl AsRef<[u8]> for Accepted {
    fn as_ref(&self) -> &[u8] {
        &self.update
    }
}

impl Writer {
    /// Keeps the operations that are new and checks that nothing they need is missing.
    fn accept(&mut self, ops: Vec<Op>, pending: u64) -> Result<Option<Accepted>, AppendError> {
        let mut added = State::new();
        let mut list = OpList::default();
        for op in ops {
            let count = |client: u64, added: &State| {
                let known = added.get(&client).or_else(|| self.state.get(&client));
                known.copied().unwrap_or(0)
            };
            let known = count(op.client, &added);
            if op.end() <= known {
                continue;
            }
            if op.clock > known {
                return Err(AppendError::OutOfSync);
            }
            let skip = known - op.clock;
            let op = op.drop_first(skip);
            if op
                .dependency()
                .is_some_and(|id| id.clock >= count(id.client, &added))
            {
                return Err(AppendError::OutOfSync);
            }
            added.insert(op.client, op.end());
            list.push(op);
        }
        if list.0.is_empty() {
            return Ok(None);
        }
        let update = Bytes::from(encode_update(&list.0));
        if self.log.len() + pending + update.len() as u64 > self.max_bytes {
            return Err(AppendError::Full);
        }
        self.state.append(&mut added);
        Ok(Some(Accepted {
            ops: list.0,
            update,
        }))
    }
}

/// Appends what comes in. Whatever arrives during one write goes into the next one together.
async fn commit(mut writer: Writer, mut queue: mpsc::Receiver<Append>) {
    let mut batch = Vec::new();
    while queue.recv_many(&mut batch, MAX_COMMIT).await > 0 {
        let mut accepted = Vec::new();
        let mut origins = Vec::new();
        let mut replies = Vec::new();
        let mut pending = 0;
        let document = batch[0].document.clone();
        for append in batch.drain(..) {
            let authors: Vec<u64> = append.ops.iter().map(|op| op.client).collect();
            let result = if writer.failed {
                Err(AppendError::Storage)
            } else {
                writer.accept(append.ops, pending)
            };
            let reply = result.map(|new| {
                if let Some(new) = new {
                    pending += new.update.len() as u64;
                    accepted.push(new);
                    origins.push(append.origin);
                }
                let known = |client| Some((client, *writer.state.get(&client)?));
                authors.into_iter().filter_map(known).collect::<State>()
            });
            replies.push((append.reply, reply));
        }

        if !accepted.is_empty() {
            let write = tokio::task::spawn_blocking(move || {
                let places = writer.log.append(&accepted);
                (writer, accepted, places)
            });
            let Ok((returned, accepted, places)) = write.await else {
                return; // the write panicked; dropping the replies reports it
            };
            writer = returned;
            match places {
                Ok(places) => document.publish(&writer, accepted, origins, places),
                Err(error) => {
                    eprintln!("could not write to a log: {error}");
                    writer.failed = true;
                    document.shared().failed = true;
                    document.changed.send_replace(());
                }
            }
        }
        for (reply, result) in replies {
            let result = if writer.failed {
                Err(AppendError::Storage)
            } else {
                result
            };
            let _ = reply.send(result); // the connection may be gone
        }
    }
}

impl Document {
    /// Makes updates visible to all connections. They are on disk by now.
    fn publish(
        &self,
        writer: &Writer,
        accepted: Vec<Accepted>,
        origins: Vec<u64>,
        places: Vec<Place>,
    ) {
        let mut shared = self.shared();
        shared.reader = writer.log.reader();
        for ((Accepted { ops, update }, origin), place) in
            accepted.into_iter().zip(origins).zip(places)
        {
            shared.index.add(Record { place, origin }, &ops);
            // An empty entry stands for one that has to be read from disk.
            let keep = update.len() <= MAX_RECENT_BYTES;
            shared
                .recent
                .push_back(if keep { update } else { Bytes::new() });
            if shared.recent.len() > RECENT {
                shared.recent.pop_front();
            }
        }
        drop(shared);
        self.changed.send_replace(());
    }
}

/// An update that is in memory, or where to find it.
enum Source {
    Memory(Bytes),
    Disk(Place),
}

impl Peer {
    /// Waits until there may be something new to send.
    pub async fn changed(&mut self) {
        // This cannot fail: the peer keeps the document, and with it the sender, alive.
        let _ = self.changed.changed().await;
    }

    /// The next update for this client, or `None` if it has everything.
    pub async fn next_update(&mut self) -> io::Result<Option<Bytes>> {
        loop {
            let behind = !self.backlog.is_empty();
            let mut sources = Vec::new();
            let mut size = 0;
            let reader = {
                let shared = self.document.shared();
                if shared.failed {
                    return Err(io::Error::other("the document could not be written"));
                }
                let records = &shared.index.records;
                let first_recent = records.len() - shared.recent.len();
                while size < BATCH_BYTES {
                    let number = if behind {
                        let Some(number) = self.backlog.pop() else {
                            break;
                        };
                        number
                    } else {
                        if self.next == records.len() {
                            break;
                        }
                        self.next += 1;
                        self.next - 1
                    };
                    let record = &records[number];
                    if record.origin == self.number {
                        continue;
                    }
                    size += record.place.len as usize;
                    let recent = number
                        .checked_sub(first_recent)
                        .map(|index| &shared.recent[index])
                        .filter(|update| !update.is_empty());
                    sources.push(match recent {
                        Some(update) => Source::Memory(update.clone()),
                        None => Source::Disk(record.place),
                    });
                }
                shared.reader.clone()
            };

            if sources.is_empty() {
                return Ok(None);
            }
            // The usual case: one update that was just written, for someone who is up to date.
            if !behind && let [Source::Memory(update)] = sources.as_slice() {
                return Ok(Some(update.clone()));
            }
            let known = if behind {
                std::mem::take(&mut self.known)
            } else {
                State::new()
            };
            let (known, update) = tokio::task::spawn_blocking(move || {
                let update = join_updates(reader.as_deref(), &sources, &known);
                (known, update)
            })
            .await
            .map_err(io::Error::other)?;
            if behind {
                self.known = known;
            }
            if let Some(update) = update? {
                return Ok(Some(update.into()));
            }
        }
    }

    /// People who came, moved or left since the last call. An empty body means they left.
    pub fn next_presence(&mut self) -> Vec<(u64, Bytes)> {
        let shared = self.document.shared();
        let left = |peer: &u64| !shared.presence.contains_key(peer);
        let mut news: Vec<(u64, Bytes)> = self
            .visible
            .extract_if(.., |peer| left(peer))
            .map(|peer| (peer, Bytes::new()))
            .collect();
        for (&peer, presence) in &shared.presence {
            if peer == self.number || presence.version <= self.presence_seen {
                continue;
            }
            if !self.visible.contains(&peer) {
                self.visible.push(peer);
            }
            news.push((peer, presence.body.clone()));
        }
        self.presence_seen = shared.presence_version;
        news
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.document.shared().peers -= 1;
        self.document.set_presence(self.number, Bytes::new());
    }
}

/// Reads updates and joins them into one, without the operations in `known`.
fn join_updates(
    reader: Option<&File>,
    sources: &[Source],
    known: &State,
) -> io::Result<Option<Vec<u8>>> {
    let mut list = OpList::default();
    for source in sources {
        let bytes = match (source, reader) {
            (Source::Memory(update), _) => update.clone(),
            (Source::Disk(place), Some(file)) => log::read(file, *place)?.into(),
            (Source::Disk(_), None) => return Err(io::Error::other("the log is not open")),
        };
        for op in crate::wire::decode_update(&bytes).map_err(io::Error::other)? {
            let have = known.get(&op.client).copied().unwrap_or(0);
            if op.end() > have {
                let skip = have.saturating_sub(op.clock);
                list.push(op.drop_first(skip));
            }
        }
    }
    Ok((!list.0.is_empty()).then(|| encode_update(&list.0)))
}

/// All open documents. A document stays open as long as someone is connected.
pub struct Documents {
    folder: std::path::PathBuf,
    max_bytes: u64,
    open: Mutex<HashMap<DocumentId, Arc<Slot>>>,
}

/// Opening takes a moment, so each document has a lock of its own for it.
type Slot = tokio::sync::Mutex<Weak<Document>>;

impl Documents {
    pub fn new(folder: std::path::PathBuf, max_bytes: u64) -> Documents {
        Documents {
            folder,
            max_bytes,
            open: Mutex::default(),
        }
    }

    pub async fn open(&self, id: &DocumentId) -> io::Result<Arc<Document>> {
        let slot = {
            let mut open = self.open.lock().expect("no code panics with the lock");
            // Forget documents that everyone has left and that nobody is opening.
            open.retain(|_, slot| {
                Arc::strong_count(slot) > 1
                    || slot
                        .try_lock()
                        .is_ok_and(|document| document.strong_count() > 0)
            });
            open.entry(id.clone()).or_default().clone()
        };
        let mut slot = slot.lock().await;
        if let Some(document) = slot.upgrade()
            && !document.shared().failed
        {
            return Ok(document);
        }
        let path = self.folder.join(format!("{}.log", id.as_str()));
        let max_bytes = self.max_bytes;
        let runtime = tokio::runtime::Handle::current();
        let document = tokio::task::spawn_blocking(move || {
            let _guard = runtime.enter(); // opening a document starts its writer
            Document::open(&path, max_bytes)
        })
        .await
        .map_err(io::Error::other)??;
        *slot = Arc::downgrade(&document);
        Ok(document)
    }
}
