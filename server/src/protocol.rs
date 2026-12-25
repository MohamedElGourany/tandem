//! The messages between browser and server, as described in `spec/PROTOCOL.md`.

use axum::body::Bytes;

use crate::wire::{FormatError, State, decode_state, encode_state, put_varint};

pub const VERSION: u8 = 1;

const HELLO: u8 = 1;
const UPDATE: u8 = 2;
const PRESENCE: u8 = 3;

const WELCOME: u8 = 1;
const SAVED: u8 = 4;
const FULL: u8 = 5;

pub const MAX_PRESENCE: usize = 512;

/// Close codes. 4000 to 4999 are free for applications to use.
pub mod close {
    pub const GOING_AWAY: u16 = 1001;
    pub const BAD_MESSAGE: u16 = 4400;
    /// An update builds on something the server does not have. Say hello again.
    pub const OUT_OF_SYNC: u16 = 4409;
    pub const OLD_CLIENT: u16 = 4426;
    pub const TOO_MANY: u16 = 4429;
    pub const STORAGE: u16 = 4500;
}

/// The unguessable name of a document: 26 characters, which is 130 random bits.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct DocumentId(String);

impl DocumentId {
    const LEN: usize = 26;

    /// The strict alphabet also makes the name safe to use as a file name.
    fn parse(bytes: &[u8]) -> Option<DocumentId> {
        let allowed = |byte: &u8| b"0123456789abcdefghjkmnpqrstvwxyz".contains(byte);
        if bytes.len() != Self::LEN || !bytes.iter().all(allowed) {
            return None;
        }
        Some(DocumentId(String::from_utf8(bytes.to_vec()).ok()?))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

pub struct Hello {
    pub id: DocumentId,
    pub state: State,
}

pub enum Request {
    Update(Bytes),
    Presence(Bytes),
}

pub enum HelloError {
    OldClient,
    Format(FormatError),
}

/// Reads the first message of a connection.
pub fn read_hello(message: &[u8]) -> Result<Hello, HelloError> {
    let bad = |text| HelloError::Format(FormatError(text));
    let [HELLO, version, rest @ ..] = message else {
        return Err(bad("expected a hello"));
    };
    if *version != VERSION {
        return Err(HelloError::OldClient);
    }
    let (id, state) = rest
        .split_at_checked(DocumentId::LEN)
        .ok_or(bad("ends too early"))?;
    Ok(Hello {
        id: DocumentId::parse(id).ok_or(bad("not a document id"))?,
        state: decode_state(state).map_err(HelloError::Format)?,
    })
}

pub fn read_request(message: &Bytes) -> Result<Request, FormatError> {
    match message.first() {
        Some(&UPDATE) => Ok(Request::Update(message.slice(1..))),
        Some(&PRESENCE) if message.len() <= MAX_PRESENCE + 1 => {
            Ok(Request::Presence(message.slice(1..)))
        }
        Some(&PRESENCE) => Err(FormatError("presence is too large")),
        _ => Err(FormatError("unknown message")),
    }
}

fn tagged(tag: u8, body: &[u8]) -> Bytes {
    let mut out = Vec::with_capacity(1 + body.len());
    out.push(tag);
    out.extend_from_slice(body);
    out.into()
}

/// What the server has.
pub fn welcome(state: &State) -> Bytes {
    tagged(WELCOME, &encode_state(state.iter()))
}

pub fn update(update: &[u8]) -> Bytes {
    tagged(UPDATE, update)
}

/// An empty body means that the person has left.
pub fn presence(peer: u64, body: &[u8]) -> Bytes {
    let mut out = vec![PRESENCE];
    put_varint(&mut out, peer);
    out.extend_from_slice(body);
    out.into()
}

/// These operations are on disk.
pub fn saved(state: &State) -> Bytes {
    tagged(SAVED, &encode_state(state.iter()))
}

/// The document has reached its size limit, and the last update was not stored.
pub fn full() -> Bytes {
    Bytes::from_static(&[FULL])
}
