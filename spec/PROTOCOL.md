# Sync protocol, version 1

A browser and the server talk over one WebSocket at `/sync`, in binary messages. The first byte says what a
message is, and the rest is its body. Updates and states are described in [FORMAT.md](FORMAT.md).

## From the browser

| | Message | Body |
| --- | --- | --- |
| 1 | hello | `byte` protocol version 1, 26 bytes document id, then the state of the browser |
| 2 | update | an update |
| 3 | presence | up to 512 bytes that the server passes on without reading them. Empty: nothing to show. |

## From the server

| | Message | Body |
| --- | --- | --- |
| 1 | welcome | the state of the server |
| 2 | update | an update |
| 3 | presence | `varint` number of the connection, then what it sent. Empty: that person left. |
| 4 | saved | the state of the server for the authors of an update, now that it is on disk |
| 5 | full | the document has reached its size limit and the last update was not stored |

## A conversation

1. The browser says **hello**. This is always its first message, and it names the document. The id is not part of
   the address, because addresses end up in the logs of proxies.
2. The server answers **welcome** and sends **updates** with everything the browser lacks, in the order in which
   the server stored them.
3. The browser compares the state in the welcome with its own and sends **updates** with everything the server
   lacks. These can be operations of other people too, for example after the server lost part of its log.
4. From then on, each side sends what is new. The server answers each update of a browser with **saved** or
   **full**, and passes it on to the others only once it is on disk.

An update must not depend on anything the server lacks. As the browser sends its operations in the order in which
it applied them, this only happens if the two disagree about what was sent. The connection then starts over.

The document id is 26 characters from `0123456789abcdefghjkmnpqrstvwxyz`, which hold 130 random bits.

## Limits

A message is at most 1 MiB. A browser that sends too fast is not refused. The server just reads more slowly.

The server sends a WebSocket ping every 20 seconds and closes connections that have been silent for a minute, or
that do not take a message within 30 seconds.

## Close codes

| | |
| --- | --- |
| 1001 | the server is stopping, try again soon |
| 4400 | a message was not valid |
| 4409 | an update depends on something unknown, say hello again |
| 4426 | the page is older than the server, reload it |
| 4429 | too many people have the document open |
| 4500 | the document could not be read or written |

## Presence

The server does not look into presence. The editor sends JSON:

```json
{"name": "Ana", "color": 3, "anchor": [7, 41, 1], "head": [7, 48, 1]}
```

`anchor` and `head` are the ends of the selection, each as client and clock of a character and 1 if the position is
behind it or 0 if it is in front of it. `"start"` and `"end"` stand for the ends of the document. Whoever reads
this must check it, because it comes from another person's browser.
