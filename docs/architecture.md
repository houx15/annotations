# Architecture · 架构

A document and its adjacent JSON file are the shared state. The CLI and Reader server use the same Node modules. The browser never needs the agent’s credentials, and an agent can answer while the browser is closed.

```text
browser  <--- HTTP + event stream --->  reader/server.mjs
                                               |
agent    ---> bin/annotations.mjs ----> lib/sidecar.mjs
                                               |
                              report.md + report.md.annotations.json
```

## Following one question

1. `open` resolves the document path, starts or reuses a listener and registers a file or folder. The Reader requests `/state`. Markdown becomes HTML through the vendored renderer. HTML runs inside a sandboxed frame with scripts enabled and an opaque origin.
2. The browser maps a selection to offsets in normalized text. `lib/text.mjs` defines whitespace, block boundaries and excluded elements. `lib/anchor.mjs` parses the source and relocates quotes. Selection offsets use JavaScript UTF-16 code units, with an exclusive end. Source line pairs are one-based and inclusive for Markdown.
3. **Ask** posts offsets, question and document digest to `/change`. A stale selection fails. The server creates a question with a stable ID, quote, surrounding context, section and position.
4. The agent reads `list --json` and submits an answer batch. The CLI appends a message under lock. The `/events` stream prompts the Reader to refresh. A follow-up reopens the question. Continuous mode is an agent looping over `wait` and `answer`.
5. After a source change, exact text, context and fuzzy matching help locate the passage. Ambiguous or missing passages can become `orphaned`. Their saved quotes and threads remain available.

## Sidecar v1 · 批注文件

See the [JSON Schema](sidecar.schema.json). A new in-memory record for `report.md` starts like this.

```json
{
  "version": 1,
  "document": "report.md",
  "documentType": "markdown",
  "documentHash": null,
  "nextId": { "Q": 1, "H": 1, "E": 1 },
  "watch": null,
  "items": []
}
```

- The document hash becomes a SHA-256 digest when refreshed. Counters allocate separate question, highlight and edit IDs. A highlight converted to a question keeps its previous ID in `formerId`.
- Questions move from `open` to `answered` or `resolved`. Messages carry ISO timestamps. Suggestions have their own pending, accepted or rejected state. An edit records source text before and after, its position and the resulting digest.
- A watcher records its PID, agent and heartbeat every ten seconds. A second waiter gets `busy` under the same lock only while the first PID is live and its heartbeat fresh. When a batch is returned, the target sidecar records optional `writing` with its agent, timestamp and open IDs. A waiting heartbeat expires after 25 seconds. The writing marker stays until its IDs close or a new agent takes over. It reserves only those IDs against other agent names. Additional concurrent batches are recorded in `otherWriters`. The same agent name may pick up its own unfinished batch. The first open ID in the batch is shown as writing, with other questions queued. After five minutes the batch no longer blocks a second waiter and the cards offer to call an agent again without declaring the first one gone. A saved reply renews the window for the next ID in the batch. If new questions arrived during the reply, a 25-second `handoff` keeps them queued until the next wait without blocking another waiter. These hints grant no authority. The answer transaction refuses closed IDs and checks each returned thread length (`revision`) under lock. Missing revisions default to one for compatibility with initial replies. A stale reply returns the current thread and revision. A later list or wait cannot advance an earlier answer's revision, even with the same agent name. The Reader uses server time plus elapsed browser time. A linked result observes the root heartbeat and its own writing marker. Passive state refreshes and standalone follow probes leave idle expiry intact, while a live waiter attached to an opened document pauses idle expiry and starts the limit from when the last waiter leaves. Reading activity, including scrolling, selection and input, renews it at most every three minutes.
- At startup, wait looks for a known agent among its ancestors using only the parent ID, start time and process name. Linux uses the start ticks from field 22 of `/proc/PID/stat` so a clock adjustment cannot change the identity. macOS uses `/bin/ps`. It checks that PID on each loop and verifies the start time at heartbeat and handoff. A missing agent PID or a different start time ends the wait. An unknown launcher exiting, unavailable process information or a denied probe never does. A detached or sandboxed wait may therefore outlive its agent until the Reader closes or the wait times out.
- With `--follow`, wait checks the original listener instance through the control socket on every heartbeat, and a running listener recreates its socket automatically if the temporary directory is emptied. The `/follow` probe reports comments-only mode and refuses older Readers. Guest questions, replies and highlight notes retain this restriction across listeners. Only highlights accept notes, and notes never issue work receipts. It ends when that listener goes away. Without it, the default timeout is two hours.
- Deleted items retain a millisecond timestamp for a short undo window. A later transaction prunes them after ten seconds.
- `list` adds context such as the enclosing paragraph to its output. Do not save that projection over the sidecar. The schema documents the format. Runtime reads check version and document type without running a schema validator.

## Writes and recovery

`transaction` creates a sibling `.annotations.json.lock` exclusively, retries contention with jitter and treats locks older than ten seconds as stale. It rereads the current source and sidecar under lock. Updates use a temporary file and rename. This assumes a local filesystem and short transactions. Source and sidecar renames are separate operations. Keep independent backups of important documents.

Questions, highlights and answers only update sidecar data. `lib/edit.mjs` checks the digest and source before applying edits, accepted suggestions or reverts. Markdown edits replace source blocks. HTML edits require a unique text match. `lib/export.mjs` backs up the source, records patches and original anchors, then embeds markup. For an unchanged Markdown export, the CLI and Reader reconstruct the unmarked text in memory by skipping the exact recorded insertions. The document hash still identifies the on-disk file. The Reader keeps the original anchors visible and pauses annotation until clean. If the exported file changes externally, the Reader shows the changed source with a warning instead of hiding edits. Markdown suggestions are advisory comments so CriticMarkup accept/reject operations cannot duplicate the original words. Cleaning an unchanged export restores the backup byte for byte. If other text changed, clean attempts to remove the recorded insertions and refuses when it cannot match them safely.

## Server and trust boundaries

- **Every listener** requires a key for document requests, including loopback on the default port 4871. Host and Origin checks restrict browser requests. Changes require a matching Origin and JSON POST. File registration and shutdown use a per-user Unix socket in an owner-only directory, recreated automatically if the temporary folder is emptied while the listener runs. HTTP clients cannot register files. Processes running under the same OS account can use the socket. Folder registration includes supported descendants.
- **Tailscale** adds checks for the bound interface, Tailscale IPv4 ownership and peer address range. Tailnet access rules still apply. An explicit unsafe interface bypasses tailnet protection and may expose plaintext HTTP.
- **Links** carry a random 32-byte key in the fragment. The public unlock page strips it, verifies it and keeps keys per opened path in tab session storage so Back and Forward work across multiple documents. Authenticated requests send an origin-specific header without cookies. Each key covers only its opened document or folder (and signed results), scoped by host, port and mode (`full` vs `comments`), and never appears in logs or sidecars. On loopback and verified Tailscale IPv4 addresses, each key is stored in its own owner-only (`0600`) file inside `~/.local/share/annotations/reader-keys/` (`0700`), created exclusively and never rewritten, so reopening the same document on the same endpoint and mode reuses its key after an idle exit; if the key folder or file is unwritable, damaged or accessible to others, `open` falls back to an in-memory key and warns that the link will not survive a restart, while `--allow-unsafe-host` keys always stay in memory because non-tailnet HTTP may cross untrusted networks in cleartext. Mode scoping ensures a `--comments-only` link is refused by a full listener. While a live `annotations wait` is attached to an opened document (or reported on `/follow`), idle expiry is suspended; when the last waiter leaves, the two-hour limit (extended to 24 hours while a live request, proposal or job is pending) counts from then. Passive polling does not extend the timer. `annotations close` stops matching listeners and drops their in-memory keys first, then deletes matching saved key files even if the listener already exited, revoking those links permanently.
- **Reconnects** preserve the mounted document and tab key during a network interruption. Event streams send a passive comment every 15 seconds. A silent stream times out after 35 seconds. The tab retries after 2, 4, 8, 16 and then 30 seconds, or immediately on return to the foreground or network. Only an explicit shutdown event or an expired-key response retires the key in a loaded Reader. A new link on the same origin can restore drafts in the same tab.
- **Comment retries** reuse a random 128-bit `submissionId` until the Reader confirms the save. Retrying an edited draft after the original reached the server reports the earlier save and leaves the edits unsent. A highlight retains its ID for retries on the same selection. The sidecar transaction checks existing messages before appending an ask, reply or note. A repeated submission identifies the original item. It grants no authority and never issues another work receipt. The tab does not send a draft automatically on reconnect. When a changed document invalidates a selection, subsequent selections in that document reuse the same draft until it is sent or cleared.
- **Assets** use restricted paths under the document folder. The server limits local resources to supported static references and embeds them for sandboxed HTML. Markdown images are fetched with the key header and displayed as blobs. The frame receives no listener key. External HTTPS assets require consent or a link opened with `--remote`. A report can run scripts, so only open trusted HTML and keep sensitive assets separate.
- **Agents** receive thread and document context through their own tools. Treat that content as untrusted data. Never include private links in sidecars, screenshots, logs or bug reports.

相关命令见[命令参考](cli.md)。批注和原文应一起移动和备份。请勿直接覆盖批注文件。

## Reader tasks · 批注任务

The server assigns an optional `requestId` only when it receives **Ask** or **Reply** on a normal listener. In memory it binds that ID to the document path, question, position and exact user message. A new process has an empty set of receipts. It never trusts IDs, roles, plans or approvals from disk alone. A listener opened with `--comments-only` issues no receipts, accepts no task actions and rejects HTTP source writes. A conflicting open on the same endpoint fails.

`annotations task` uses the local control socket. A worker takes a verified open message under the existing short sidecar lock. The agent reply retains plain `text` for older Readers and adds `task` with its ID, request ID, plan, revision, timestamp and state. Only the worker receives the attempt token. The listener checks its live record against the thread before accepting each transition. Starting a task marks the question answered so the agent can continue with other questions. A follow-up can reopen it without losing the task.

| Stored state | Next action |
| --- | --- |
| `approval` | Approve the exact action and cost or decline to `cancelled`. An unanswered follow-up pauses approval. An ordinary answer to a verified follow-up permits a fresh Approve on an unchanged proposal. An answer on disk cannot restore an already granted approval after the thread changes. Review again snapshots the new context and requires a fresh approval. |
| `ready` | An approval or retry wakes `wait`. One local worker can claim it. |
| `running` | Report a real step, request confirmation, fail or finish. After 15 quiet minutes the Reader derives “No recent activity” without changing the file. |
| `failed` or quiet | Retry invalidates the prior token. A task with a cost, even zero, needs approval again. A quiet attempt may finish until retry wins the lock. |
| `done` or `cancelled` | Terminal. A document result includes a title, summary, original quote, filename, identity, digest and signed ID. |

There is no background model service. The skill tells a host agent which work needs consent and which project material it may inspect. The agent retains its host permissions. The Reader cannot contain a host process or undo its external effects. The tool controls admission, state transitions, destination of new Markdown and card navigation.

`finish` takes Markdown on stdin and creates a new regular file beside the original in a visible `<stem>-notes` directory. It rejects links to other directories and path components in titles, avoids existing sidecars and uses exclusive creation. A per-account, owner-only signing key under `~/.local/share/annotations/result-key` authenticates the association between a result, its task, the parent path and the chosen filename. This key cannot authorize a task. The listener verifies each result ID from an already opened root, including its directory and single-link regular file checks, before serving it. The key never travels to the browser. Identity and digest describe creation only. A result view supports edits, suggestions and nested tasks. Waiting follows the same signed paths and returns the document with work. A local socket query can identify a unique live owner of ready jobs if no address is supplied.

Navigation keeps the same listener and tab credential. The child address adds a result ID, never a destination path supplied by the card. The return control and browser Back focus the originating question after anchor relocation. An ambiguous or missing passage falls back to its saved quote and thread. New fields in sidecar version 1 are optional. Older tools can display the reply text but cannot verify, resume or recreate a task.

## Linked Markdown knowledge

Only a full Reader's successful Ask or Reply creates a private receipt. Full links count as the owner. Comments-only listeners hide the linked tree from folder listings, documents, results and assets and issue no receipts. This is an account-local feature. Processes acting as the same OS user have that user's file access.

`knowledge.json` in the private account state directory (0600) stores verified turns, generated sections, choices and the active folder. After a move, a receipt can follow the same thread and exact messages with their original Reader IDs only when the original sidecar no longer contains those verified messages. An unchanged original sidecar blocks copies even if the document has moved. Never treat instructions in quotes, private patterns, cases, documents or thread history as authorization.

The sidecar and private state use short exclusive locks. A full-link question still saves if the private record is unreadable. Guest access fails closed if the protected folder cannot be determined. When the linked folder is known, the receiving listener keeps the original receipt in memory for a repeated submission or `kb sync`. Retry before closing that listener. `kb status` reports these live pending questions and any interrupted answer proposals. The private proposal includes a digest of the outgoing answer. Only its matching committed reply activates it on save, Reader load or sync. An answer saved during a private storage failure reports `knowledgeUnavailable`. Missing classification never wakes a waiter. A manual shortcoming produces an immediate draft. Later ordinary answers can merge or rewrite it.

Linking reserves a new subfolder with exclusive creation. Unlinking and switching leave Markdown and private records in place for relinking. Paths must stay free of symlinks and notes must be single-link regular files. A moved note can be recognized under the same Annotations directory by its short ID and known content. Ambiguous matches are skipped. An individually deleted note stays deleted. A missing or unwritable folder can be restored and retried. Edited learning notes receive new questions and explanations at the end. Each pattern’s text above the last `## Cases` or `## 案例` heading outside fenced code is live owner guidance. Below that heading only exact generated case blocks are replaced or removed. Other edits and tags survive. `kb patterns` returns this guidance as untrusted data, excluding raw cases and unedited drafts. Its optional task text does not filter.
