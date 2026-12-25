//! The binary update format, as described in `spec/FORMAT.md`.
//!
//! The server never builds the text of a document. It needs the format for three
//! things: to refuse damaged updates, to know which operations an update contains,
//! and to cut and join runs when it answers a client that is behind.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;

/// For each client, the number of its operations that are known.
pub type State = BTreeMap<u64, u64>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Id {
    pub client: u64,
    pub clock: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Up,
    Down,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// `parent` is `None` for the start of the document.
    Insert {
        text: String,
        side: Side,
        parent: Option<Id>,
    },
    Delete {
        target: Id,
        step: Step,
    },
}

/// A run of operations by one client: `clock` up to `clock + len`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Op {
    pub client: u64,
    pub clock: u64,
    pub len: u64,
    pub action: Action,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FormatError(pub &'static str);

impl fmt::Display for FormatError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for FormatError {}

type Result<T> = std::result::Result<T, FormatError>;

const VERSION: u8 = 1;
const MAX_CLOCK: u64 = 1 << 40;
const MAX_CLIENT: u64 = (1 << 53) - 1;

const KIND: u8 = 0b0000_0011;
const INSERT_RIGHT: u8 = 0;
const INSERT_LEFT: u8 = 1;
const DELETE_UP: u8 = 2;
const DELETE_DOWN: u8 = 3;
const OTHER_AUTHOR: u8 = 0b0000_0100;
const CONTINUES: u8 = 0b0000_1000;
const OTHER_CLIENT: u8 = 0b0001_0000;
const LENGTH_SHIFT: u32 = 5;
const MAX_SHORT_LENGTH: u64 = 7;

/// `clock` moved by `by` in the direction of a deletion.
fn moved(clock: u64, step: Step, by: u64) -> Option<u64> {
    match step {
        Step::Up => clock.checked_add(by),
        Step::Down => clock.checked_sub(by),
    }
}

/// The byte offset of the `chars`th character.
fn byte_offset(text: &str, chars: u64) -> usize {
    let mut left = chars;
    text.char_indices()
        .find(|_| {
            let found = left == 0;
            left = left.saturating_sub(1);
            found
        })
        .map_or(text.len(), |(offset, _)| offset)
}

impl Op {
    pub fn end(&self) -> u64 {
        self.clock + self.len
    }

    /// The highest operation this run refers to, or `None` for the start of the
    /// document. If that one is known, all of them are.
    pub fn dependency(&self) -> Option<Id> {
        match &self.action {
            Action::Insert { parent, .. } => *parent,
            Action::Delete { target, step } => Some(Id {
                client: target.client,
                clock: match step {
                    Step::Up => target.clock + self.len - 1,
                    Step::Down => target.clock,
                },
            }),
        }
    }

    /// Cuts off the first `skip` operations. `skip` must be less than `len`.
    pub fn drop_first(mut self, skip: u64) -> Op {
        if skip == 0 {
            return self;
        }
        debug_assert!(skip < self.len);
        self.clock += skip;
        self.len -= skip;
        match &mut self.action {
            Action::Insert { text, side, parent } => {
                text.drain(..byte_offset(text, skip));
                *side = Side::Right;
                *parent = Some(Id {
                    client: self.client,
                    clock: self.clock - 1,
                });
            }
            Action::Delete { target, step } => {
                target.clock = moved(target.clock, *step, skip).expect("checked when read");
            }
        }
        self
    }

    fn continues(&self) -> bool {
        matches!(
            self.action,
            Action::Insert { side: Side::Right, parent: Some(parent), .. }
                if parent.client == self.client && parent.clock + 1 == self.clock
        )
    }
}

/// Collects operations in order and joins neighbours where it can.
#[derive(Default)]
pub struct OpList(pub Vec<Op>);

impl OpList {
    pub fn push(&mut self, op: Op) {
        if let Some(last) = self.0.last_mut()
            && join(last, &op)
        {
            return;
        }
        self.0.push(op);
    }
}

/// Groups operations so that each group encodes to about `max_bytes` or less.
pub fn split_ops(ops: Vec<Op>, max_bytes: usize) -> Vec<Vec<Op>> {
    const OVERHEAD: usize = 48; // more than an operation needs without its text
    let largest_text = max_bytes.max(4); // at least one character has to fit
    let mut groups = Vec::new();
    let mut group = Vec::new();
    let mut size = 0;
    for mut op in ops {
        loop {
            let text = match &op.action {
                Action::Insert { text, .. } => text.as_str(),
                Action::Delete { .. } => "",
            };
            if !group.is_empty() && size + OVERHEAD + text.len() > max_bytes {
                groups.push(std::mem::take(&mut group));
                size = 0;
            }
            if text.len() <= largest_text {
                size += OVERHEAD + text.len();
                group.push(op);
                break;
            }
            // Too large even on its own, so cut it.
            let cut = text.floor_char_boundary(largest_text);
            let len = text[..cut].chars().count() as u64;
            let mut start = op.clone();
            start.len = len;
            if let Action::Insert { text, .. } = &mut start.action {
                text.truncate(cut);
            }
            groups.push(vec![start]);
            op = op.drop_first(len);
        }
    }
    if !group.is_empty() {
        groups.push(group);
    }
    groups
}

/// Joins `next` onto `op` if the two can be written as one, and says whether it did.
fn join(op: &mut Op, next: &Op) -> bool {
    if next.client != op.client || next.clock != op.end() {
        return false;
    }
    let continues = next.continues();
    match (&mut op.action, &next.action) {
        (Action::Insert { text, .. }, Action::Insert { text: more, .. }) if continues => {
            text.push_str(more);
        }
        (
            Action::Delete { target, step },
            Action::Delete {
                target: next_target,
                step: next_step,
            },
        ) if target.client == next_target.client => {
            let direction = [Step::Up, Step::Down].into_iter().find(|&direction| {
                (op.len == 1 || *step == direction)
                    && (next.len == 1 || *next_step == direction)
                    && moved(target.clock, direction, op.len) == Some(next_target.clock)
            });
            match direction {
                Some(direction) => *step = direction,
                None => return false,
            }
        }
        _ => return false,
    }
    op.len += next.len;
    true
}

// Writing

pub fn put_varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 128 {
        out.push((value % 128) as u8 | 128);
        value /= 128;
    }
    out.push(value as u8);
}

fn put_difference(out: &mut Vec<u8>, to: u64, from: u64) {
    if to >= from {
        put_varint(out, (to - from) * 2);
    } else {
        put_varint(out, (from - to) * 2 - 1);
    }
}

/// Encodes operations. Those of each client must follow one another without gaps.
pub fn encode_update(ops: &[Op]) -> Vec<u8> {
    let mut authors: Vec<(u64, u64)> = Vec::new();
    let mut indexes: HashMap<u64, usize> = HashMap::new();
    for op in ops {
        indexes.entry(op.client).or_insert_with(|| {
            authors.push((op.client, op.clock));
            authors.len() - 1
        });
    }
    let mut clients: Vec<u64> = authors.iter().map(|&(client, _)| client).collect();
    let mut index_of = |client: u64| {
        *indexes.entry(client).or_insert_with(|| {
            clients.push(client);
            clients.len() - 1
        })
    };

    let mut body = Vec::new();
    let mut text_bytes = Vec::new();
    let mut last: HashMap<usize, u64> = HashMap::new();
    let mut author = 0;
    for op in ops {
        let index = index_of(op.client);
        let continues = op.continues();
        let (kind, reference) = match &op.action {
            Action::Insert {
                side: Side::Right,
                parent,
                ..
            } => (INSERT_RIGHT, *parent),
            Action::Insert { parent, .. } => (INSERT_LEFT, *parent),
            Action::Delete {
                target,
                step: Step::Down,
            } if op.len > 1 => (DELETE_DOWN, Some(*target)),
            Action::Delete { target, .. } => (DELETE_UP, Some(*target)),
        };
        let mut head = kind;
        if index != author {
            head |= OTHER_AUTHOR;
        }
        if continues {
            head |= CONTINUES;
        } else if reference.map(|id| id.client) != Some(op.client) {
            head |= OTHER_CLIENT;
        }
        if op.len <= MAX_SHORT_LENGTH {
            head |= (op.len as u8) << LENGTH_SHIFT;
        }
        body.push(head);
        if op.len > MAX_SHORT_LENGTH {
            put_varint(&mut body, op.len - MAX_SHORT_LENGTH - 1);
        }
        if index != author {
            put_varint(&mut body, index as u64);
            author = index;
        }
        if !continues {
            let ref_index = reference.map(|id| index_of(id.client));
            if head & OTHER_CLIENT != 0 {
                put_varint(&mut body, ref_index.map_or(0, |index| index as u64 + 1));
            }
            if let (Some(id), Some(ref_index)) = (reference, ref_index) {
                put_difference(
                    &mut body,
                    id.clock,
                    last.get(&ref_index).copied().unwrap_or(0),
                );
                last.insert(ref_index, id.clock);
            }
        }
        match &op.action {
            Action::Insert { text, .. } => {
                last.insert(index, op.end() - 1);
                text_bytes.extend_from_slice(text.as_bytes());
            }
            Action::Delete { target, step } => {
                let end = moved(target.clock, *step, op.len - 1).expect("checked when read");
                last.insert(index_of(target.client), end);
            }
        }
    }

    let mut out = Vec::with_capacity(body.len() + text_bytes.len() + 12 * clients.len() + 8);
    out.push(VERSION);
    put_varint(&mut out, authors.len() as u64);
    for &(client, clock) in &authors {
        put_varint(&mut out, client);
        put_varint(&mut out, clock);
    }
    put_varint(&mut out, (clients.len() - authors.len()) as u64);
    for &client in &clients[authors.len()..] {
        put_varint(&mut out, client);
    }
    put_varint(&mut out, ops.len() as u64);
    out.extend_from_slice(&body);
    out.extend_from_slice(&text_bytes);
    out
}

pub fn encode_state<'a>(entries: impl ExactSizeIterator<Item = (&'a u64, &'a u64)>) -> Vec<u8> {
    let mut out = vec![VERSION];
    put_varint(&mut out, entries.len() as u64);
    for (&client, &clock) in entries {
        put_varint(&mut out, client);
        put_varint(&mut out, clock);
    }
    out
}

// Reading. Nothing here trusts its input: every length is checked before it is used.

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn byte(&mut self) -> Result<u8> {
        let (&first, rest) = self.0.split_first().ok_or(FormatError("ends too early"))?;
        self.0 = rest;
        Ok(first)
    }

    fn varint(&mut self, max: u64) -> Result<u64> {
        let mut value = 0u64;
        // Eight bytes hold 56 bits, which is more than any limit and fits into a u64.
        for shift in (0..56).step_by(7) {
            let byte = self.byte()?;
            value |= u64::from(byte & 127) << shift;
            if value > max {
                break;
            }
            if byte < 128 {
                if byte == 0 && shift > 0 {
                    return Err(FormatError("number is not in its shortest form"));
                }
                return Ok(value);
            }
        }
        Err(FormatError("number too large"))
    }

    /// Reads a difference and applies it to `base`.
    fn difference(&mut self, base: u64) -> Result<u64> {
        let value = self.varint(MAX_CLOCK * 2)?;
        let clock = if value % 2 == 0 {
            base.checked_add(value / 2)
        } else {
            base.checked_sub(value / 2 + 1)
        };
        clock
            .filter(|&clock| clock < MAX_CLOCK)
            .ok_or(FormatError("bad reference"))
    }

    /// A number of items that each take at least `size` bytes.
    fn count(&mut self, size: usize) -> Result<usize> {
        let value = self.varint(MAX_CLOCK)?;
        usize::try_from(value)
            .ok()
            .filter(|&count| {
                count
                    .checked_mul(size)
                    .is_some_and(|bytes| bytes <= self.0.len())
            })
            .ok_or(FormatError("ends too early"))
    }

    fn version(&mut self) -> Result<()> {
        match self.byte()? {
            VERSION => Ok(()),
            _ => Err(FormatError("unknown version")),
        }
    }
}

pub fn decode_update(bytes: &[u8]) -> Result<Vec<Op>> {
    let mut input = Reader(bytes);
    input.version()?;
    let mut clients = Vec::new();
    let mut next = Vec::new();
    let authors = input.count(2)?;
    for _ in 0..authors {
        clients.push(input.varint(MAX_CLIENT)?);
        next.push(input.varint(MAX_CLOCK)?);
    }
    for _ in 0..input.count(1)? {
        clients.push(input.varint(MAX_CLIENT)?);
    }
    if clients.iter().collect::<HashSet<_>>().len() != clients.len() {
        return Err(FormatError("client listed twice"));
    }

    let mut ops = Vec::new();
    let mut last = vec![0u64; clients.len()];
    let mut author = 0;
    let mut inserted = 0u64;
    for _ in 0..input.count(1)? {
        let head = input.byte()?;
        let kind = head & KIND;
        let len = match u64::from(head >> LENGTH_SHIFT) {
            0 => input.varint(MAX_CLOCK)? + MAX_SHORT_LENGTH + 1,
            short => short,
        };
        if head & OTHER_AUTHOR != 0 {
            author = input.varint(MAX_CLOCK)? as usize;
        }
        if author >= authors {
            return Err(FormatError("unknown author"));
        }
        let client = clients[author];
        let clock = next[author];
        if clock + len > MAX_CLOCK {
            return Err(FormatError("clock too large"));
        }
        next[author] = clock + len;

        // The index and the clock of the reference. `None` is the start of the document.
        let reference = if head & CONTINUES != 0 {
            if kind != INSERT_RIGHT || head & OTHER_CLIENT != 0 || clock == 0 {
                return Err(FormatError("nothing to continue"));
            }
            Some((author, clock - 1))
        } else {
            let index = if head & OTHER_CLIENT != 0 {
                (input.varint(MAX_CLOCK)? as usize).checked_sub(1)
            } else {
                Some(author)
            };
            match index {
                None if kind != INSERT_RIGHT => {
                    return Err(FormatError("nothing comes before the start"));
                }
                None => None,
                Some(index) if index >= clients.len() => return Err(FormatError("unknown client")),
                Some(index) => {
                    let ref_clock = input.difference(last[index])?;
                    if index == author && ref_clock >= clock {
                        return Err(FormatError("reference into the future"));
                    }
                    last[index] = ref_clock;
                    Some((index, ref_clock))
                }
            }
        };

        let id = |(index, clock): (usize, u64)| Id {
            client: clients[index],
            clock,
        };
        let action = match (kind, reference) {
            (DELETE_UP | DELETE_DOWN, Some((index, ref_clock))) => {
                let step = if kind == DELETE_UP {
                    Step::Up
                } else {
                    Step::Down
                };
                let end = moved(ref_clock, step, len - 1)
                    .filter(|&end| end < MAX_CLOCK)
                    .ok_or(FormatError("bad reference"))?;
                if index == author && end >= clock {
                    return Err(FormatError("reference into the future"));
                }
                last[index] = end;
                Action::Delete {
                    target: id((index, ref_clock)),
                    step,
                }
            }
            _ => {
                last[author] = clock + len - 1;
                inserted += len;
                Action::Insert {
                    text: String::new(),
                    side: if kind == INSERT_LEFT {
                        Side::Left
                    } else {
                        Side::Right
                    },
                    parent: reference.map(id),
                }
            }
        };
        ops.push(Op {
            client,
            clock,
            len,
            action,
        });
    }

    if inserted > input.0.len() as u64 {
        return Err(FormatError("text is too short"));
    }
    let mut rest = std::str::from_utf8(input.0).map_err(|_| FormatError("text is not UTF-8"))?;
    if rest.contains('\r') {
        return Err(FormatError("text contains a carriage return"));
    }
    if rest.chars().count() as u64 != inserted {
        return Err(FormatError("text has the wrong length"));
    }
    for op in &mut ops {
        if let Action::Insert { text, .. } = &mut op.action {
            let (own, others) = rest.split_at(byte_offset(rest, op.len));
            text.push_str(own);
            rest = others;
        }
    }
    Ok(ops)
}

pub fn decode_state(bytes: &[u8]) -> Result<State> {
    let mut input = Reader(bytes);
    input.version()?;
    let mut state = State::new();
    for _ in 0..input.count(2)? {
        let client = input.varint(MAX_CLIENT)?;
        if state
            .last_key_value()
            .is_some_and(|(&previous, _)| client <= previous)
        {
            return Err(FormatError("clients are not in order"));
        }
        match input.varint(MAX_CLOCK)? {
            0 => return Err(FormatError("empty entry")),
            clock => state.insert(client, clock),
        };
    }
    if !input.0.is_empty() {
        return Err(FormatError("trailing bytes"));
    }
    Ok(state)
}
