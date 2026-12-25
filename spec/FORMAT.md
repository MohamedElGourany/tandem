# Update format, version 1

This describes the bytes that copies of a document exchange. There are two
implementations: [`crdt/wire.ts`](../crdt/wire.ts) and
[`server/src/wire.rs`](../server/src/wire.rs). Both are tested against
[`vectors.json`](vectors.json).

## Terms

- A **client** is one editing session, named by a random number below 2^53. A number is never used again for
  the same document, not even by the same browser.
- An **operation** inserts or deletes one character. Each client numbers its operations 0, 1, 2 and so on. This
  number is the **clock**, and client and clock together are the **id** of the operation. An inserted character
  has the id of the operation that inserted it.
- A **character** is a Unicode scalar value. An emoji that takes two units in a JavaScript string is one character.
- An **update** is a list of operations. A **state** says how many operations of each client a copy has.

A copy only applies an operation once it has all earlier operations of the same client and every character the
operation refers to. Operations it already has are skipped.

## Numbers

`varint` is an unsigned number in LEB128: seven bits per byte, lowest first, and the top bit set on all bytes but
the last. It must be in its shortest form, so the last byte is only zero if it is the only one.

`signed` is a number n written as a varint: 2n if n is not negative, otherwise -2n - 1.

| Value | Limit |
| --- | --- |
| client | at most 2^53 - 1 |
| clock | at most 2^40 for the clock after the last operation, so at most 2^40 - 1 for an operation |

## State

```
byte     version, 1
varint   number of entries
entries  varint client, varint number of operations
```

Entries are sorted by client, lowest first, and no count is 0. Nothing may follow the last entry.

## Update

```
byte      version, 1
varint    number of authors
authors   varint client, varint clock of its first operation in this update
varint    number of other clients that operations refer to
others    varint client
varint    number of runs
runs      see below
text      UTF-8, up to the end
```

Authors and others form one list of clients, authors first, and are referred to by index. No client is listed twice.

A **run** is a series of operations by one author, written as one. The clock of a run is not written: each run
starts where the previous one of the same author ended. In an *insert run*, every character after the first is the
right child of the character before it. A *delete run* deletes characters of one client with consecutive clocks,
going up or down.

A run starts with one byte:

| Bits | Meaning |
| --- | --- |
| 0-1 | 0: insert as right child, 1: insert as left child, 2: delete upwards, 3: delete downwards |
| 2 | the author is not that of the previous run (author 0 before the first run) |
| 3 | only with kind 0: the parent is the author's previous operation. Bit 4 is then 0. |
| 4 | the reference is not a character of the author |
| 5-7 | the length, 1 to 7, or 0 if it is longer |

These follow, each only if it applies:

1. `varint` length - 8, if bits 5-7 are 0
2. `varint` index of the author, if bit 2 is set
3. `varint` client of the reference, if bit 4 is set: 0 for the start of the document, otherwise index + 1. Only a
   right child can refer to the start.
4. `signed` clock of the reference minus the *last clock* of that client, unless bit 3 is set or the reference is the
   start

The **reference** is the parent of the first inserted character, or the first character deleted. The *last clock* of
each client is 0 when the update begins. An insert run sets that of its author to its own last clock. Every
reference sets that of its client to the clock referred to, and a delete run to the last clock it deletes. This keeps
the numbers small, because people edit near where they edited last.

An operation may not refer to itself or to a later operation of its author.

The text is that of all insert runs in order. It has exactly as many characters as they insert, and contains no
carriage return, because a browser would turn that into a line feed and lose count.

Writers should join runs where possible and write a run that deletes one character as kind 2.

### Example

Client 7 types "Hello", presses backspace three times and types "p":

```
01                version
01 07 00          one author: client 7, starting at clock 0
00                no other clients
03                three runs
b0 00             insert right, length 5, reference elsewhere: the start
63 00             delete downwards, length 3, from clock 4 (last clock 4, difference 0)
20 01             insert right, length 1, parent at clock 1 (last clock 2, difference -1)
48 65 6c 6c 6f 70 "Hellop"
```

## References that make no sense

A reference can name an operation that exists but is a deletion. No correct client writes this, but all copies must
still agree on what it means. An insert run with such a parent goes to the start of the document as a right child.
A deletion of something that is not a character does nothing.

## Reading

A reader refuses an update as a whole if any rule above is broken. It checks each count against the number of
bytes left before it reserves memory.

The size of an update says little about the size of the document after it: a few bytes can delete everything.
