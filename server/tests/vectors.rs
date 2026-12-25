//! Checks this implementation of the format against the vectors that the
//! TypeScript one is checked against too.

use serde::Deserialize;
use tandem_server::wire::{
    Action, Id, Op, OpList, Side, State, Step, decode_state, decode_update, encode_state,
    encode_update, split_ops,
};

#[derive(Deserialize)]
struct JsonId {
    client: u64,
    clock: u64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum JsonOp {
    Insert {
        client: u64,
        clock: u64,
        len: u64,
        text: String,
        side: String,
        parent: Option<JsonId>,
    },
    Delete {
        client: u64,
        clock: u64,
        len: u64,
        target: JsonId,
        step: i8,
    },
}

#[derive(Deserialize)]
struct Update {
    name: String,
    hex: String,
    ops: Vec<JsonOp>,
}

#[derive(Deserialize)]
struct StateCase {
    name: String,
    hex: String,
    state: Vec<(u64, u64)>,
}

#[derive(Deserialize)]
struct Invalid {
    name: String,
    hex: String,
}

#[derive(Deserialize)]
struct Join {
    name: String,
    ops: Vec<JsonOp>,
    joined: Vec<JsonOp>,
}

#[derive(Deserialize)]
struct Damaged {
    hex: String,
    reads: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    updates: Vec<Update>,
    states: Vec<StateCase>,
    invalid: Vec<Invalid>,
    invalid_states: Vec<Invalid>,
    joins: Vec<Join>,
    damaged: Vec<Damaged>,
}

fn vectors() -> Vectors {
    serde_json::from_str(include_str!("../../spec/vectors.json")).unwrap()
}

fn bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}

fn ops(json: Vec<JsonOp>) -> Vec<Op> {
    let id = |id: JsonId| Id {
        client: id.client,
        clock: id.clock,
    };
    json.into_iter()
        .map(|op| match op {
            JsonOp::Insert {
                client,
                clock,
                len,
                text,
                side,
                parent,
            } => Op {
                client,
                clock,
                len,
                action: Action::Insert {
                    text,
                    side: if side == "left" {
                        Side::Left
                    } else {
                        Side::Right
                    },
                    parent: parent.map(id),
                },
            },
            JsonOp::Delete {
                client,
                clock,
                len,
                target,
                step,
            } => Op {
                client,
                clock,
                len,
                action: Action::Delete {
                    target: id(target),
                    step: if step == 1 { Step::Up } else { Step::Down },
                },
            },
        })
        .collect()
}

#[test]
fn reads_and_writes_updates() {
    for case in vectors().updates {
        let ops = ops(case.ops);
        assert_eq!(encode_update(&ops), bytes(&case.hex), "{}", case.name);
        assert_eq!(
            decode_update(&bytes(&case.hex)).unwrap(),
            ops,
            "{}",
            case.name
        );
    }
}

#[test]
fn reads_and_writes_states() {
    for case in vectors().states {
        let state: State = case.state.into_iter().collect();
        assert_eq!(
            encode_state(state.iter()),
            bytes(&case.hex),
            "{}",
            case.name
        );
        assert_eq!(
            decode_state(&bytes(&case.hex)).unwrap(),
            state,
            "{}",
            case.name
        );
    }
}

#[test]
fn refuses_what_breaks_a_rule() {
    let vectors = vectors();
    for case in vectors.invalid {
        assert!(decode_update(&bytes(&case.hex)).is_err(), "{}", case.name);
    }
    for case in vectors.invalid_states {
        assert!(decode_state(&bytes(&case.hex)).is_err(), "{}", case.name);
    }
}

#[test]
fn joins_runs() {
    for case in vectors().joins {
        let mut list = OpList::default();
        for op in ops(case.ops) {
            list.push(op);
        }
        assert_eq!(list.0, ops(case.joined), "{}", case.name);
    }
}

#[test]
fn cutting_and_joining_changes_nothing() {
    for case in vectors().updates {
        for op in ops(case.ops) {
            for at in 1..op.len {
                let end = op.clone().drop_first(at);
                let mut start = op.clone();
                start.len = at;
                if let Action::Insert { text, .. } = &mut start.action {
                    *text = text.chars().take(at as usize).collect();
                }
                let mut list = OpList::default();
                list.push(start);
                list.push(end);
                assert_eq!(list.0, vec![op.clone()], "{}", case.name);
            }
        }
    }
}

#[test]
fn agrees_about_damaged_updates() {
    for case in vectors().damaged {
        let read = decode_update(&bytes(&case.hex)).ok();
        assert_eq!(
            read.map(|ops| encode_update(&ops)),
            case.reads.as_deref().map(bytes),
            "{}",
            case.hex
        );
    }
}

#[test]
fn splitting_into_groups_loses_nothing() {
    let all: Vec<Op> = vectors()
        .joins
        .into_iter()
        .flat_map(|case| ops(case.joined))
        .collect();
    let long = Op {
        client: 1,
        clock: 0,
        len: 1000,
        action: Action::Insert {
            text: "aé€😀\n".repeat(200),
            side: Side::Right,
            parent: None,
        },
    };
    for ops in [all, vec![long.clone()], vec![long.clone(), long]] {
        for max in [1, 50, 100, 101, 102, 103, 1000, 100_000] {
            let groups = split_ops(ops.clone(), max);
            if max >= 100 {
                assert!(
                    groups
                        .iter()
                        .all(|group| encode_update(&group[..1]).len() <= max + 20)
                );
            }
            let mut list = OpList::default();
            for op in groups.into_iter().flatten() {
                list.push(op);
            }
            let mut expected = OpList::default();
            for op in ops.clone() {
                expected.push(op);
            }
            assert_eq!(list.0, expected.0);
        }
    }
}
