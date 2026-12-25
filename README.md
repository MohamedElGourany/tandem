# Tandem

A text editor in which several people write at the same time, also offline, and always end up with the same text.

The part that makes this work is my own: a CRDT for text in TypeScript without dependencies, a compact binary format,
and a sync server in Rust that stores every change on disk before it passes it on.

![A document that three people have open, with the cursor of Cleo and a selection by Ben](docs/screen.png)

## Try it

You need [Node.js](https://nodejs.org) 22 or newer and [Rust](https://rustup.rs) 1.91 or newer.

```sh
git clone https://github.com/MohamedElGourany/tandem
cd tandem
npm install
npm run build
npm start
```

Open http://127.0.0.1:9180 and make a new document. Open its link in a second browser window and type in both. Then
turn the network off in the developer tools of one window, go on writing in both, and turn it on again.

## What it does

- **Merges without conflicts.** There is no "someone else changed this" and nothing to resolve. Two paragraphs written at
  the same place at the same time end up one after the other, not letter by letter.
- **Works offline.** Documents are kept in the browser. The page opens, edits and reloads without a network, and
  merges when it is back.
- **Shows who is where**, with live cursors, selections and names.
- **Undoes only your own changes**, whatever others have written in between.
- **Has a history** that you can play like a film, and from which you can bring an earlier version back.
- **Handles real typing**: input methods for Japanese and other languages, paste, autocorrect, emoji, phones, and use
  with the keyboard alone.

## How it works

```mermaid
flowchart LR
  subgraph Browser
    T[Text field] <--> C[CRDT]
    C <--> I[(IndexedDB)]
  end
  C <-->|"what the other side lacks"| S[Sync server]
  S <--> L[(Log per document)]
  S <--> O[Other browsers]
```

Every character has a permanent id and a fixed place in a tree. Copies that have seen the same changes show the same
text, in whatever order the changes came. The algorithm is
[Fugue](https://arxiv.org/abs/2305.00583) by Matthew Weidner and Martin Kleppmann. Characters typed in a row share one
block, and a B+ tree finds any position quickly, so typing in the middle of a long document costs microseconds.

When two sides connect, they compare how many changes of each person they have, and send the rest. Deletions are numbered
like insertions, so this covers everything, and the server can answer from an index without building the text.

[DESIGN.md](DESIGN.md) explains the hard parts and why they hold.

| Where | What |
| --- | --- |
| [`crdt/`](crdt) | the engine: [document](crdt/doc.ts), [index](crdt/order.ts), [format](crdt/wire.ts), [undo](crdt/undo.ts), [history](crdt/history.ts) |
| [`server/`](server) | the sync server: [format](server/src/wire.rs), [log](server/src/log.rs), [documents](server/src/document.rs), [connections](server/src/connection.rs) |
| [`web/`](web) | the editor page, without a framework |
| [`spec/`](spec) | the [format](spec/FORMAT.md), the [protocol](spec/PROTOCOL.md) and the test vectors both languages share |

## Privacy

There are no accounts. **The link is the key.** Everyone who has it can read the document, change it, and see its history,
including deleted text. You cannot take a link back. It holds 130 random bits, so nobody will guess it.

Whoever runs the server can read the documents. They are not encrypted end to end.

## Numbers

`npm run bench` compares the engine with [Yjs](https://github.com/yjs/yjs), a well-known library of this kind. The
editing sessions are generated: one person who types, corrects, jumps around and pastes, and as the worst case single
letters at random places.

Measured with Node v22.24.0, Intel(R) Xeon(R) Processor @ 2.10GHz, median of 5 runs.

**One person writing: 250,000 edits, 197,303 characters at the end**

|  | Tandem | Yjs | Yjs, v2 encoding | Yjs, keeping deleted text |
| --- | ---: | ---: | ---: | ---: |
| Edit and encode an update | 3.0 µs | 8.3 µs | 23.8 µs | 9.2 µs |
| Apply an update from someone else | 1.4 µs | 7.8 µs | 27.1 µs | 8.0 µs |
| Average update for one edit | 17.3 bytes | 23.5 bytes | 29.3 bytes | 23.5 bytes |
| Whole document, encoded | 280 kB | 438 kB | 283 kB | 473 kB |
| Loading it | 61 ms | 74 ms | 90 ms | 74 ms |
| Memory after loading | 6.7 MB | 5.6 MB | 5.7 MB | 5.4 MB |
| Memory after typing it all | 7.1 MB | 5.1 MB | 5.7 MB | 5.3 MB |
| Catching up on 100 key presses | 119 bytes | 29,986 bytes | 15,435 bytes | 29,986 bytes |

**Single letters at random places: 100,000 edits, 100,000 characters at the end**

|  | Tandem | Yjs | Yjs, v2 encoding | Yjs, keeping deleted text |
| --- | ---: | ---: | ---: | ---: |
| Edit and encode an update | 4.9 µs | 19.5 µs | 40.6 µs | 20.5 µs |
| Apply an update from someone else | 3.2 µs | 9.6 µs | 30.3 µs | 10.2 µs |
| Average update for one edit | 19.7 bytes | 28.9 bytes | 31.5 bytes | 28.9 bytes |
| Whole document, encoded | 458 kB | 1,806 kB | 646 kB | 1,806 kB |
| Loading it | 208 ms | 235 ms | 222 ms | 271 ms |
| Memory after loading | 29.6 MB | 19.8 MB | 18.6 MB | 19.8 MB |
| Memory after typing it all | 33.0 MB | 21.6 MB | 21.7 MB | 21.6 MB |
| Catching up on 100 key presses | 120 bytes | 129 bytes | 132 bytes | 129 bytes |

Where Yjs is better: it needs a sixth to a third less memory. Loading takes about the same time. Yjs also does far
more, such as rich text, maps and nested types, and has years of use behind it. Tandem handles plain text only, which
makes many things easier.

The large difference in the last row of the first table is a design choice. Yjs sends all deletions of the
document with every sync, and Tandem numbers them and sends only the new ones.

## Limits

- Plain text only, up to 500,000 characters in the editor. A document stops growing on the server when its log reaches 16 MB
  (`--max-document-mb`).
- Deleted text is never really gone. Tandem is the wrong place for secrets.
- Anyone who can reach the server can create documents. In public, put it behind a proxy that adds HTTPS and limits
  how often one address may connect. Browsers only allow offline use over HTTPS or on your own machine.
- One server process per data folder. There is no replication, so back the folder up.
- The history has no dates and names, and each person sees offline changes in the order in which they arrived there.
- The server uses Unix file calls, so it does not run on Windows. I have only tested it on Linux.
- The editor has been tested in Chromium only, with a simulated phone and simulated Japanese input. I have not tried it in
  Firefox or Safari, or on a real phone.

## Development

```sh
npm test                 # the engine and the logic of the page
npm run test:server      # the server
npm run build && npm run test:e2e    # both together in Chromium, after `npx playwright install chromium`
npm run typecheck
npx vite                 # the page with live reload on port 9181, with `npm start` in a second terminal
```

After a change to the format, `node spec/generate.ts` writes the test vectors again.

MIT licensed.
