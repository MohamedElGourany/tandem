//! Runs the real server and talks to it over WebSockets.

use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tandem_server::connection::Limits;
use tandem_server::wire::{
    Action, Id, Op, OpList, Side, State, Step, decode_state, decode_update, encode_state,
    encode_update,
};
use tandem_server::{Config, build};
use tempfile::TempDir;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const DOCUMENT: &str = "0123456789abcdefghjkmnpqrs";

struct TestServer {
    address: SocketAddr,
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

fn config(data: &Path) -> Config {
    Config {
        data: data.into(),
        web: "none".into(),
        max_document_bytes: 1_000_000,
        max_connections: 50,
        limits: Limits {
            rate: 1e6,
            burst: 1e6,
            ..Limits::default()
        },
    }
}

impl TestServer {
    async fn start(config: Config) -> TestServer {
        let (stop, mut stopped) = watch::channel(false);
        let server = build(config, stopped.clone()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, server.router.clone())
                .with_graceful_shutdown(async move {
                    let _ = stopped.wait_for(|&stop| stop).await;
                })
                .await
                .unwrap();
            server.drained().await;
        });
        TestServer {
            address,
            stop,
            task,
        }
    }

    async fn stop(self) {
        self.stop.send_replace(true);
        timeout(Duration::from_secs(5), self.task)
            .await
            .expect("stops in time")
            .unwrap();
    }

    async fn connect(&self, state: &State) -> Client {
        let mut client = self.connect_raw().await;
        client.send(&hello(state)).await;
        client
    }

    async fn connect_raw(&self) -> Client {
        let url = format!("ws://{}/sync", self.address);
        Client {
            socket: connect_async(url).await.unwrap().0,
        }
    }
}

struct Client {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

#[derive(Debug, PartialEq)]
enum Reply {
    Welcome(State),
    Update(Vec<Op>),
    Presence(u8, Vec<u8>),
    Saved(State),
    Full,
    Closed(u16),
}

impl Client {
    async fn send(&mut self, message: &[u8]) {
        self.socket
            .send(Message::binary(message.to_vec()))
            .await
            .unwrap();
    }

    async fn update(&mut self, ops: &[Op]) {
        self.send(&[&[2], encode_update(ops).as_slice()].concat())
            .await;
    }

    async fn next(&mut self) -> Reply {
        loop {
            let message = timeout(Duration::from_secs(10), self.socket.next())
                .await
                .expect("a reply in time")
                .expect("not gone without a close message")
                .unwrap();
            return match message {
                Message::Binary(bytes) => match (bytes[0], &bytes[1..]) {
                    (1, body) => Reply::Welcome(decode_state(body).unwrap()),
                    (2, body) => Reply::Update(decode_update(body).unwrap()),
                    (3, body) => Reply::Presence(body[0], body[1..].to_vec()),
                    (4, body) => Reply::Saved(decode_state(body).unwrap()),
                    (5, []) => Reply::Full,
                    other => panic!("unexpected {other:?}"),
                },
                Message::Close(frame) => Reply::Closed(frame.unwrap().code.into()),
                _ => continue,
            };
        }
    }

    /// Reads updates until all operations up to `state` have arrived, and joins them.
    async fn read_until(&mut self, state: &State) -> (Vec<Op>, usize) {
        let mut list = OpList::default();
        let mut have = State::new();
        let mut messages = 0;
        while have != *state {
            let Reply::Update(ops) = self.next().await else {
                continue;
            };
            messages += 1;
            for op in ops {
                have.insert(op.client, op.end());
                list.push(op);
            }
        }
        (list.0, messages)
    }
}

fn hello(state: &State) -> Vec<u8> {
    [
        &[1, 1],
        DOCUMENT.as_bytes(),
        encode_state(state.iter()).as_slice(),
    ]
    .concat()
}

fn state<const N: usize>(entries: [(u64, u64); N]) -> State {
    entries.into()
}

/// Text that goes on where the client stopped, or at the start if it has done nothing yet.
fn typed(client: u64, clock: u64, text: &str) -> Op {
    let parent = clock.checked_sub(1).map(|clock| Id { client, clock });
    Op {
        client,
        clock,
        len: text.chars().count() as u64,
        action: Action::Insert {
            text: text.into(),
            side: Side::Right,
            parent,
        },
    }
}

fn log_path(folder: &TempDir) -> std::path::PathBuf {
    folder.path().join(format!("{DOCUMENT}.log"))
}

#[tokio::test]
async fn relays_and_stores_updates() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let mut ana = server.connect(&State::new()).await;
    let mut ben = server.connect(&State::new()).await;
    assert_eq!(ana.next().await, Reply::Welcome(State::new()));
    assert_eq!(ben.next().await, Reply::Welcome(State::new()));
    assert!(!log_path(&folder).exists(), "looking creates no file");

    ana.update(&[typed(7, 0, "Hello")]).await;
    assert_eq!(ana.next().await, Reply::Saved(state([(7, 5)])));
    assert_eq!(ben.next().await, Reply::Update(vec![typed(7, 0, "Hello")]));
    ben.update(&[typed(9, 0, "Hi")]).await;
    assert_eq!(ben.next().await, Reply::Saved(state([(9, 2)])));
    // Nothing of her own came back in between.
    assert_eq!(ana.next().await, Reply::Update(vec![typed(9, 0, "Hi")]));

    server.stop().await;
    assert_eq!(ana.next().await, Reply::Closed(1001));

    let server = TestServer::start(config(folder.path())).await;
    let mut cleo = server.connect(&State::new()).await;
    let all = state([(7, 5), (9, 2)]);
    assert_eq!(cleo.next().await, Reply::Welcome(all));
    let expected = vec![typed(7, 0, "Hello"), typed(9, 0, "Hi")];
    assert_eq!(cleo.next().await, Reply::Update(expected));
}

#[tokio::test]
async fn sends_only_what_is_missing() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let mut ana = server.connect(&State::new()).await;
    ana.next().await;
    for (clock, letter) in ('a'..='z').enumerate() {
        ana.update(&[typed(7, clock as u64, &letter.to_string())])
            .await;
        ana.next().await;
        if letter == 'm' {
            ana.update(&[typed(8, 0, "other")]).await;
            ana.next().await;
        }
    }
    let mut ben = server.connect(&state([(7, 20), (8, 2)])).await;
    ben.next().await;
    let expected = vec![typed(8, 2, "her"), typed(7, 20, "uvwxyz")];
    assert_eq!(ben.next().await, Reply::Update(expected));

    // Someone who has everything gets nothing, and then the next change.
    let mut cleo = server.connect(&state([(7, 26), (8, 5)])).await;
    cleo.next().await;
    ana.update(&[typed(7, 26, "!")]).await;
    assert_eq!(cleo.next().await, Reply::Update(vec![typed(7, 26, "!")]));
}

#[tokio::test]
async fn stores_operations_once() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let mut ana = server.connect(&State::new()).await;
    let mut ben = server.connect(&State::new()).await;
    ana.next().await;
    ben.next().await;
    ana.update(&[typed(7, 0, "abc")]).await;
    ana.next().await;
    ben.next().await;
    let size = log_path(&folder).metadata().unwrap().len();
    // Ben passes on what he already got from Ana in another way.
    ben.update(&[typed(7, 0, "abc")]).await;
    assert_eq!(ben.next().await, Reply::Saved(state([(7, 3)])));
    assert_eq!(log_path(&folder).metadata().unwrap().len(), size);
    ben.update(&[typed(7, 0, "abcd")]).await;
    assert_eq!(ben.next().await, Reply::Saved(state([(7, 4)])));
    assert_eq!(ana.next().await, Reply::Update(vec![typed(7, 3, "d")]));
}

#[tokio::test]
async fn refuses_updates_that_build_on_something_unknown() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let delete = |clock| Op {
        client: 7,
        clock: 1,
        len: 3,
        action: Action::Delete {
            target: Id { client: 8, clock },
            step: Step::Up,
        },
    };
    let left_child = Op {
        client: 7,
        clock: 1,
        len: 1,
        action: Action::Insert {
            text: "x".into(),
            side: Side::Left,
            parent: Some(Id {
                client: 8,
                clock: 4,
            }),
        },
    };
    for bad in [typed(7, 2, "gap"), delete(2), left_child] {
        let mut client = server.connect(&State::new()).await;
        client.next().await;
        client
            .update(&[typed(7, 0, "a"), typed(8, 0, "four")])
            .await;
        client.read_saved().await;
        client.update(&[bad]).await;
        assert_eq!(client.next().await, Reply::Closed(4409));
    }
    let mut client = server.connect(&state([(7, 1), (8, 4)])).await;
    client.next().await;
    client.update(&[delete(1)]).await;
    assert_eq!(client.next().await, Reply::Saved(state([(7, 4)])));
}

impl Client {
    async fn read_saved(&mut self) {
        while !matches!(self.next().await, Reply::Saved(_)) {}
    }
}

#[tokio::test]
async fn closes_connections_that_break_the_protocol() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let with_id = |id: &str| [&[1, 1], id.as_bytes(), &[1, 0]].concat();
    for (message, code) in [
        (vec![], 4400),
        (vec![2, 1, 0, 0, 0], 4400),
        ([&[1, 2], DOCUMENT.as_bytes()].concat(), 4426),
        (with_id("too short"), 4400),
        (with_id("../../etc/passwd/aaaaaaaaa"), 4400),
        (with_id("0123456789ABCDEFGHJKMNPQRS"), 4400),
        ([&[1, 1], DOCUMENT.as_bytes(), &[1, 5]].concat(), 4400),
    ] {
        let mut client = server.connect_raw().await;
        client.send(&message).await;
        assert_eq!(client.next().await, Reply::Closed(code), "{message:?}");
    }
    for message in [vec![9], vec![2, 1, 1], [vec![3], vec![0; 513]].concat()] {
        let mut client = server.connect(&State::new()).await;
        client.next().await;
        client.send(&message).await;
        assert_eq!(client.next().await, Reply::Closed(4400), "{message:?}");
    }
    let mut client = server.connect(&State::new()).await;
    client.next().await;
    client.socket.send(Message::text("hello")).await.unwrap();
    assert_eq!(client.next().await, Reply::Closed(4400));
}

#[tokio::test]
async fn a_full_document_can_still_be_read() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(Config {
        max_document_bytes: 1000,
        ..config(folder.path())
    })
    .await;
    let mut ana = server.connect(&State::new()).await;
    ana.next().await;
    ana.update(&[typed(7, 0, "start")]).await;
    ana.next().await;
    ana.update(&[typed(7, 5, &"x".repeat(1000))]).await;
    assert_eq!(ana.next().await, Reply::Full);
    ana.update(&[typed(7, 5, " end")]).await;
    assert_eq!(ana.next().await, Reply::Saved(state([(7, 9)])));
    let mut ben = server.connect(&State::new()).await;
    ben.next().await;
    assert_eq!(
        ben.next().await,
        Reply::Update(vec![typed(7, 0, "start end")])
    );
}

#[tokio::test]
async fn limits_how_many_people_share_a_document() {
    let folder = tempfile::tempdir().unwrap();
    let mut config = config(folder.path());
    config.limits.peers_per_document = 2;
    let server = TestServer::start(config).await;
    let mut first = server.connect(&State::new()).await;
    first.next().await;
    let mut second = server.connect(&State::new()).await;
    second.next().await;
    let mut third = server.connect(&State::new()).await;
    assert_eq!(third.next().await, Reply::Closed(4429));

    second.socket.close(None).await.unwrap();
    while second.socket.next().await.is_some() {}
    // The place is free as soon as the server has noticed.
    for _ in 0..100 {
        let mut fourth = server.connect(&State::new()).await;
        if fourth.next().await == Reply::Welcome(State::new()) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the place was not freed");
}

#[tokio::test]
async fn shows_who_is_there() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let mut ana = server.connect(&State::new()).await;
    ana.next().await;
    ana.send(b"\x03Ana").await;
    let mut ben = server.connect(&State::new()).await;
    ben.next().await;
    assert_eq!(ben.next().await, Reply::Presence(1, b"Ana".into()));
    ben.send(b"\x03Ben").await;
    assert_eq!(ana.next().await, Reply::Presence(2, b"Ben".into()));
    ana.send(b"\x03Ana, line 2").await;
    assert_eq!(ben.next().await, Reply::Presence(1, b"Ana, line 2".into()));
    drop(ana);
    assert_eq!(ben.next().await, Reply::Presence(1, vec![]));
}

#[tokio::test]
async fn a_slow_reader_holds_nobody_up_and_misses_nothing() {
    let folder = tempfile::tempdir().unwrap();
    let mut settings = config(folder.path());
    settings.max_document_bytes = 100_000_000;
    let server = TestServer::start(settings).await;
    let mut slow = server.connect(&State::new()).await;
    slow.next().await;
    let mut ana = server.connect(&State::new()).await;
    ana.next().await;
    // More than the network buffers hold, and more than the server keeps in memory.
    let page = "0123456789".repeat(3000);
    let pages = 700;
    for n in 0..pages {
        ana.update(&[typed(7, n * page.len() as u64, &page)]).await;
        assert!(matches!(ana.next().await, Reply::Saved(_)));
    }
    let total = pages * page.len() as u64;
    let (ops, messages) = slow.read_until(&state([(7, total)])).await;
    assert_eq!(ops, vec![typed(7, 0, &page.repeat(pages as usize))]);
    assert!(messages < pages as usize / 2, "got {messages} messages");
}

#[tokio::test]
async fn a_reader_that_never_reads_is_disconnected() {
    let folder = tempfile::tempdir().unwrap();
    let mut settings = config(folder.path());
    settings.max_document_bytes = 100_000_000;
    settings.limits.send_timeout = Duration::from_millis(200);
    settings.limits.peers_per_document = 2;
    let server = TestServer::start(settings).await;
    let mut stuck = server.connect(&State::new()).await;
    stuck.next().await;
    let mut ana = server.connect(&State::new()).await;
    ana.next().await;
    let page = "0123456789".repeat(50_000);
    for n in 0..30 {
        ana.update(&[typed(7, n * page.len() as u64, &page)]).await;
        ana.next().await;
    }
    for _ in 0..100 {
        let mut third = server.connect(&state([(7, 30 * page.len() as u64)])).await;
        if matches!(third.next().await, Reply::Welcome(_)) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the stuck client still has its place");
}

#[tokio::test]
async fn slows_down_clients_that_send_too_much() {
    let folder = tempfile::tempdir().unwrap();
    let mut settings = config(folder.path());
    settings.limits.rate = 100.0;
    settings.limits.burst = 10.0;
    let server = TestServer::start(settings).await;
    let mut ana = server.connect(&State::new()).await;
    ana.next().await;
    let started = std::time::Instant::now();
    for clock in 0..60 {
        ana.update(&[typed(7, clock, "x")]).await;
    }
    while ana.next().await != Reply::Saved(state([(7, 60)])) {}
    assert!(started.elapsed() > Duration::from_millis(400));
}

#[tokio::test]
async fn a_damaged_log_is_healed_by_those_who_have_the_text() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let mut ana = server.connect(&State::new()).await;
    ana.next().await;
    for op in [typed(7, 0, "one "), typed(7, 4, "two "), typed(7, 8, "six")] {
        ana.update(&[op]).await;
        ana.next().await;
    }
    server.stop().await;

    let mut bytes = std::fs::read(log_path(&folder)).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    std::fs::write(log_path(&folder), bytes).unwrap();

    let server = TestServer::start(config(folder.path())).await;
    let mut ana = server.connect(&state([(7, 11)])).await;
    assert_eq!(ana.next().await, Reply::Welcome(state([(7, 8)])));
    ana.update(&[typed(7, 8, "six")]).await;
    ana.next().await;
    let mut ben = server.connect(&State::new()).await;
    ben.next().await;
    assert_eq!(
        ben.next().await,
        Reply::Update(vec![typed(7, 0, "one two six")])
    );
}

#[tokio::test]
async fn a_log_of_many_small_records_is_joined_when_it_is_opened() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let mut ana = server.connect(&State::new()).await;
    ana.next().await;
    for clock in 0..600 {
        ana.update(&[typed(7, clock, "x")]).await;
        ana.update(&[typed(8, clock, "y")]).await;
    }
    while ana.next().await != Reply::Saved(state([(8, 600)])) {}
    for clock in 600..1200 {
        ana.update(&[typed(7, clock, "z")]).await;
    }
    while ana.next().await != Reply::Saved(state([(7, 1200)])) {}
    let mut ben = server.connect(&State::new()).await;
    let all = state([(7, 1200), (8, 600)]);
    let (before, _) = ben.read_until(&all).await;
    server.stop().await;
    let size = log_path(&folder).metadata().unwrap().len();

    let server = TestServer::start(config(folder.path())).await;
    let mut cleo = server.connect(&State::new()).await;
    let (after, _) = cleo.read_until(&all).await;
    assert_eq!(after, before);
    let joined = log_path(&folder).metadata().unwrap().len();
    assert!(joined * 4 < size, "{size} became {joined}");
    let mut dana = server.connect(&state([(7, 1199), (8, 599)])).await;
    dana.next().await;
    let missing = vec![typed(8, 599, "y"), typed(7, 1199, "z")];
    assert_eq!(dana.next().await, Reply::Update(missing));
}

#[tokio::test]
async fn many_people_at_once_all_get_everything() {
    let folder = tempfile::tempdir().unwrap();
    let server = TestServer::start(config(folder.path())).await;
    let all: State = (1..=10).map(|client| (client, 200)).collect();
    let mut tasks = Vec::new();
    for client in 1..=10 {
        let mut connection = server.connect(&State::new()).await;
        assert!(matches!(connection.next().await, Reply::Welcome(_)));
        let mut others = all.clone();
        others.remove(&client);
        tasks.push(tokio::spawn(async move {
            for clock in 0..200 {
                connection.update(&[typed(client, clock, "x")]).await;
            }
            // An update only counts once it is confirmed. Someone who leaves earlier can
            // take the last ones along.
            let mut missing = others;
            let mut saved = false;
            while !(missing.is_empty() && saved) {
                match connection.next().await {
                    Reply::Update(ops) => {
                        for op in ops {
                            if missing.get(&op.client) == Some(&op.end()) {
                                missing.remove(&op.client);
                            }
                        }
                    }
                    Reply::Saved(state) => saved = state[&client] == 200,
                    other => panic!("unexpected {other:?}"),
                }
            }
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
    let mut late = server.connect(&State::new()).await;
    assert_eq!(late.next().await, Reply::Welcome(all));
}

#[tokio::test]
async fn two_servers_cannot_share_a_folder() {
    let folder = tempfile::tempdir().unwrap();
    let _server = TestServer::start(config(folder.path())).await;
    let (_stop, stopped) = watch::channel(false);
    assert!(build(config(folder.path()), stopped).is_err());
}
