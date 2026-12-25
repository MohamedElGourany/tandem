# Design

This explains the hard parts of Tandem: how copies of a text stay equal, how the engine stays fast, what goes over
the network, and what the server does and does not know. The byte formats are in [`spec/`](spec).

## The text

### A tree of characters

The engine implements **Fugue**, a CRDT for text by Matthew Weidner and Martin Kleppmann (*The Art of the Fugue:
Minimizing Interleaving in Collaborative Text Editing*, [arXiv:2305.00583](https://arxiv.org/abs/2305.00583)). The
code is my own, written from the description of the algorithm.

Every character has an id, which is never used again: a random number for the editing session, and a counter. The
characters form a tree. Each one is a left or a right child of another, and the text is what you get by reading
the tree in order: the left children of a character with everything below them, the character, then its right
children. Children on the same side are sorted by id.

To insert between two characters `a` and `b`, where `b` is whatever comes next in the tree, deleted or not:

- If `a` has no right child, the new character becomes its right child.
- Otherwise `b` is somewhere below `a` on the right and has no left child yet, so the new one becomes that.

A deleted character stays in the tree and is only marked, because others may still attach new text to it.

### Why all copies end up equal

1. The parent, the side and the id of a character never change once it is inserted. So the tree depends only on
   *which* insertions a copy has, not on the order in which they came. The order of siblings is a total order on
   ids, so reading the tree gives one answer.
2. A character is visible if no deletion of it has arrived. That too depends only on the set of operations.
3. An operation is applied once, and only after the operations it refers to: `apply` skips what it has and holds back
   what comes too early.

So two copies with the same operations show the same text. The state (how many operations of each client a copy
has) says exactly which operations those are, because the operations of one client are applied without gaps.

### Why paragraphs do not get mixed

When a person types, each character is the right child of the one before. Two people who type at the same place at
the same time create two branches with a common parent, and a branch is read as a whole before the next one. In
older algorithms the letters of the two could alternate.

This also holds for text written backwards, one character in front of the other, except in one rare case that
needs three or more concurrent edits around the same place. The paper describes it, and a variant, FugueMax, which
avoids it at the price of a second reference for some insertions. I chose the smaller format.

## Making it fast

One object for each character would take more than 100 bytes per letter. So a **block** holds a run of characters that
one client typed one after the other. All links inside a block are implied: each character is the right child of
the one before. This is only true as long as nothing else is attached inside, hence the invariant:

> Only the first character of a block has left children, and only the last one has right children that are not
> in the block.

A block is split where this would break, or where only a part is deleted, and joined again when the reason is gone.

Three structures find things ([`doc.ts`](crdt/doc.ts), [`order.ts`](crdt/order.ts)):

| Question | Structure | Cost for n blocks |
| --- | --- | --- |
| What is at position 5000? | B+ tree of blocks, each node knows the visible length below it | O(log n) |
| At what position is this block? | the same tree, from the leaf upwards | O(log n) |
| Which block has character 7:1200? | for each client, its blocks sorted by clock, binary search | O(log n) |

Splitting a block also inserts into the array of its client. That moves memory, linear in the number of its blocks,
but so quickly that it does not show at 100,000 blocks.

**What can still be slow.** To place a new sibling, the engine walks along the edge of the neighbouring subtree. That
is one or two steps in practice. Someone who sets out to can build a tree in which it takes many, and a deletion
that covers a heavily fragmented text visits every fragment.

### Characters, not UTF-16 units

JavaScript counts an emoji as two units. If each unit were an element, one half could be deleted without the other.
Here an element is a whole code point, and the positions of the API are translated at the edge. A family emoji
consists of several code points, and those can still be separated, as in any plain text field.

## Deletions are operations too

Many CRDTs keep deletions outside of the numbering, as a set, and send the whole set with every sync. Here a
deletion has an id like an insertion. That costs a little in the format, and gives three things:

- The state covers everything. Someone who missed two key presses gets two key presses, however much was deleted before.
- The server can tell what a client lacks from numbers alone.
- The order in which operations arrived is a complete history.

**The history is not a replay.** Two characters never change their order, and deleted ones are kept. So an earlier
version is the current sequence without the characters that were not visible at the time. [`history.ts`](crdt/history.ts)
computes for each character when it came and went, and then any version is one pass over an array. This is why
moving the slider is quick even in long documents.

A step in the history is a character that appears or disappears, and not simply an operation. Otherwise a hostile
client could send forty deletions that each cover all operations before them. Every one doubles the count, and a few
hundred bytes would claim a history of a trillion steps.

Each copy shows the history in the order in which *it* learned of the changes. Two people who were offline at the same
time each see their own changes first.

## Undo

Undo must not touch the edits of others, so it cannot go back to an earlier state. Each step on the stack is a range
of the person's own operations. Undoing an insertion deletes those characters. Undoing a deletion types the text
again behind the deleted characters.

The second case creates new characters with new ids, and older steps on the stack still name the old ones. So the
undo manager remembers which characters replaced which and follows that chain. A test undoes and redoes random edits
and compares every version.

If two people delete the same word and one of them undoes it, the word is back. If both undo it, it is there twice.

## The text field

The page uses a `<textarea>`. The browser then takes care of the cursor, selection, spell checking, input methods, screen
readers and touch, and the text is a plain string, so there is no document structure to repair.

**From the field to the document.** Browsers change a field in many ways, and their events do not describe all of them
well. So after each `input` event the page compares the text before and after and derives the one replacement that
was made. The cursor position settles which "a" was typed in "aaaa".

**From the document to the field.** Each change by others is written into the field at its place, and the selection is
moved along. The browser's own undo would now revert the wrong text, so it is replaced.

**Input methods.** While someone composes a Japanese word, a change to the field would cancel it. The changes of others
wait until the word is done, or until nothing has happened for eight seconds. Some phones treat every word as being
composed until the next one starts, and would otherwise hold changes back forever.

**Cursors of others.** A text area cannot say where a character is on the screen. An invisible copy of the text with
the same layout lies behind it and is measured instead. A test compares the heights of the two at several widths.
A cursor is sent as "behind character 7:1200", so it stays in place while others write in front of it.

## The network

The protocol has one idea: **after each hello, both sides compare states and send what the other lacks.** There is no
list of unsent messages that could get lost or be sent twice. The same exchange handles a first visit, a week
offline, and a connection that broke in the middle of an update.

The browser stores each change in IndexedDB, and tells other tabs about it, once per write. Loading applies what is
stored, so a document opens offline. Each page load is a new client with a new number. Going on with an old number would
be shorter, but if the browser had lost the last writes, two different characters would get the same id, and copies
could never agree again.

## The server

The server ([`server/src`](server/src)) stores and relays. It never builds the text of a document.

**The log.** Each document is one file of records, each with a length, a checksum and an update. An update is
confirmed and shown to others only when it is on disk. Updates that arrive during a write share the next one. When a
document is opened, reading stops at the first record that is damaged or incomplete. The rest is moved to a separate
file, not deleted, and the clients that still have those operations send them again on their own. A document that
was typed letter by letter is joined into fewer records when it is next opened. The new file replaces the old one in
one step.

**What am I missing?** For each document the server remembers how many operations of each client it has, and in which
record each stretch of them is. It compares that with the state in the hello, reads only the records that matter, and
cuts off operations the client already has. The memory needed grows with the number of records, not with the text.

**Slow clients.** There is no queue of messages for each connection. The log is the queue, and a connection only
remembers how far it has read. A slow client costs one number, and what it missed is joined into larger updates when it
is ready for more. A client that does not take a message within 30 seconds is disconnected.

**What the server checks.** Every update must be well formed, continue the operations of its authors without a gap, and
refer only to operations that are in the log. So a client can rely on getting everything in an order it can apply.

## Trust

- **Whoever has the link can do everything**: read, write, and see deleted text. The link holds 130 random bits, so it
  cannot be guessed, but it can be passed on, and there is no way to take it back.
- The document id is behind the `#` of the address. Browsers do not send that part when they load the page, and the
  page sends it in the first WebSocket message and not in an address, so that it does not end up in access logs.
- **Whoever runs the server can read everything.** Text is not encrypted end to end.
- Updates are not signed. Someone with the link can write in the name of any client number. If they send
  different operations under one id to two copies, those copies differ. Through the server this cannot happen
  to others, because the server keeps the first and drops the second.
- All input is treated as hostile. Both decoders check every length, and they are compared on 1,500 damaged
  updates. References that make no sense have a defined meaning, so all copies treat them alike.
- A person with the link can fill a document up to its size limit, or slow others down with a text made to be slow.

## How it is tested

- **Convergence**: seeded runs with 2 to 5 people who edit, undo and go offline, on a network that delays, reorders,
  repeats and loses updates.
- **Against a second implementation**: [`test/reference.ts`](test/reference.ts) is Fugue in a few dozen lines with one node
  per character. The engine must produce the same text.
- **Against each other**: TypeScript and Rust share test vectors for valid, invalid and randomly damaged updates.
- **The log**: cut at every byte, and with every single bit flipped.
- **The whole system**: two browsers with the real server, one of them offline, and a server that is killed while someone
  types.
