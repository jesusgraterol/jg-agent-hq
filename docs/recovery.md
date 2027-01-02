# Snapshot recovery

Hosts can prepare their own supported schema through `initializeHostStorage` before native rejoin, including when a retained Codex turn still runs. This startup phase does not alter native schema compatibility, authorize snapshot rollback, or permit changing reserved runtime tables. A rejected host initialization closes startup resources; the host must roll back its SQL transaction and close its connection. Existing live maintenance still refuses active native execution.

The runtime supplies local capture, encrypted packing and offline restore primitives, each of which inspects the complete snapshot. The Node signatures and inventory contract live in [the API reference](../api/README.md#snapshot-and-restore).

If the SQLite worker dies, the host should let the failed runtime finish closing and exit with an error. Loss after startup can leave the runtime lock in place because the worker cannot confirm release of durable controls. Use the existing [runtime ownership checks](../api/README.md#lock-lifecycle) before restarting. Never remove the lock to force a restart.

## Capture

Capture runs while agents keep working, under the state root's `snapshot` lock. Keep the host's own connections from writing host tables until capture resolves. Capture includes committed WAL data, application tables and action.key.

Capture leaves out the index the runtime keeps of Claude transcripts, the `agent_hq_claude_file` and `agent_hq_claude_entry` rows, which make up most of a database that has read Claude sessions, and compacts the copy with `VACUUM INTO`, which keeps the rowids of every table, including application tables. The snapshot of such a database is a small fraction of its size.

A successful snapshot has exact file hashes and a final completion marker. The header records the package version that captured it, and the database stamp binds its schema, action-key fingerprint and writing package version; restore and runtime startup reject a mismatched key or another schema. Keep it private. It excludes repositories and other workspace files, native transcripts/authentication, external references and transient runtime credentials. Inspection establishes complete local file/database evidence; hashes provide integrity rather than sender authentication.

## Restore

Stop all connections to the proposed destination and choose a new recovery workspace. Restore validates source and staged copies and refuses every existing target. It creates the recovered state directory, a recovery.jsonl copy of the source manifest and a recovered.json completion record. Never use output left incomplete by a crash. Caught failures clean only the output that operation created.

Start the runtime with the returned stateRoot and explicit allowedRoots. Source root permissions are not imported. The runtime gets a new epoch; approvals expire, queued input waits and native ownership is uncertain. Inspect uncertain receipts without replaying input.

The recovered runtime rebuilds the Claude history index from the transcripts on its first Claude history read, as a fresh state root does. With many transcripts, that indexing can outlast one read's 30-second budget; such a read reports the history unavailable and later reads continue it. A Claude session is listed again only once its transcript is back in Claude's own folder.

Recover repositories and native files separately. Source paths are retained as evidence; never blindly replace repository files. Reconcile native ownership before enabling execution. The snapshot does not promise path translation or restore authentication.

A saved Claude input can resolve an uncertain steering receipt when an authorized history, detail or evidence read verifies its exact action, session, workspace, turn and original-text fingerprint. This confirms delivery only. It does not recover ownership, resume a session, resend input or release queued work.

## Rollback

Roll back by restoring an earlier snapshot into a new recovery workspace; never overwrite the current state root. A snapshot from another schema is refused with an error naming the package version that wrote it, so restore it with that version. Rollback accepts losing every change made after that snapshot, including host changes and later runtime receipts. Reconcile native ownership before enabling work.

## Package downgrade

Version 14.0.0 changes history, live items and step detail requests. Switch the runtime and its consumers together in either direction. Stop the host first and keep the existing database and `action.key` together. The 13.9.0 storage schema is unchanged. Restart with a matching client and reload history and live snapshots. An interrupted draft cannot be recovered from an in-memory writing marker.

Version 13.0.0 uses the same storage schema as 12.0.1, including the existing action key and host `user_version`; startup accepts that schema without migration or reset. The writing package version is diagnostic. Snapshot capture and restore retain longer managed names under the same schema.

The expanded name contract is still a breaking change for older consumers: 12.x strict schemas reject managed names longer than 32 characters. Before installing 12.x, pause new session creation and naming actions, inventory every managed session using bounded `managed-threads` pages for each workspace, and use 13.x supported `thread-rename` actions to shorten each longer name. Resolve occupied or pending-name conflicts and verify the complete inventory contains no name longer than 32 before switching runtime and consumers together. Renaming retains the managed and native identities. Do not edit the database or stamp, reset storage, or replay session creation to make a downgrade work. Keep the existing database and `action.key` together.

## Claude connection recovery

When `thread-recover` starts a Claude process, it uses the current host's `claudePermissionMode` if configured. A recovery does not replay the previous process's settings or input. Hosts that omit the mode leave it to Claude. Ordinary starts, resumes and adoptions can override the host default with an explicit session permission mode.

An ordinary Claude input can await a matching echo or result for up to five minutes after stdin accepts it. Compaction and a slow pipe can leave the receipt submitted. After five minutes it becomes uncertain while the controller remains managed. The runtime retains its original action and input IDs for a late match. A preparation deadline before stdin accepts the frame instead records a failed action with no input write.

When the managed-thread detail exposes `unconfirmedInputActionId`, an operator can confirm Stop for that action by sending `thread-close` with `interrupt: true` and that exact `expectedUnconfirmedActionId`. This stops the selected controller and may end work still running. A matching acknowledgement before shutdown is reserved keeps the session active and refuses Stop. Process exit must be confirmed before release. The original receipt retains its delivery evidence and earlier queue entries stay paused. Review saved history after exit before choosing which work to send.

An owned Claude controller is quarantined when structurally transported frames violate HQ's interpretation assumptions, or its attributed lifecycle/approval evidence conflicts. HQ suspends rich output, acknowledgements and new control mutations for that session, marks a live gap, and continues bounded draining. Its native work can still run; pending requests after quarantine are left unanswered and may block progress. A default background count of zero or a saved transcript does not establish that the work stopped.

Automatic cleanup requires a fresh complete native inventory that matches the live child PID, native identity, authorized workspace and controller generation, plus an independently validated empty full task snapshot and no unresolved native or HQ requests. Native start identity is checked where available. New activity invalidates the proof; partial task activity makes earlier task emptiness unknown until another full snapshot arrives. Missing, malformed, stale or unknown evidence leaves the controller alive. Quarantine cancels idle parking and fences a park already awaiting settings; the ordinary 60-minute idle timer cannot stop quarantined work.

An operator can instead confirm `thread-close` with `interrupt: true` for that exact current-runtime owned controller. This ends its native process group and unfinished background work without guessing a turn identity. Cancellation sends nothing. A repeated action ID returns its existing receipt; a competing close conflicts. An unconfirmed shutdown keeps control uncertain. Previous-runtime uncertainty and a competing terminal do not authorize this exception.

A failed owned Claude connection leaves its conversation uncertain until the runtime proves that controller's entire process group has stopped. Confirmed exit releases only the matching conversation to managed, inactive state in the current runtime, unless a competing native terminal is observed. The native identity, saved history and receipts remain intact. A confirmed `thread-resume` then reopens that same conversation; the host can use its existing inactive-session input flow.

Pending approvals expire and queued entries stay paused. Unacknowledged input remains uncertain, and acknowledged input whose completion was lost stays acknowledged without an invented completion. Inspect native evidence before deciding what work to send next. Neither confirmed shutdown nor resume repeats earlier input. If group exit cannot be confirmed, keep the conversation uncertain and investigate the retained controller; restarting HQ is not proof that its native work stopped.

Session-identity violations, malformed JSON/framing, oversized or incomplete frames, broken pipes and genuine store/shared-provider failures retain their separate fatal handling. Quarantine contains an interpretation failure; it cannot repair corrupt transport or persistence.

## Codex connection recovery

Async question subscriptions are ephemeral. Recreate the host's `observeAsyncInputs` subscription after startup and recover from authorized bounded native history when it requests catch-up. Persist host resolution/checkpoint metadata in application-owned tables; the package stores neither question bodies nor an observation replay log. Deduplicate exact session/turn/item identities, preserve unresolved questions after turn completion, and never resend an answer merely because its observation or acknowledgement was lost. Snapshot rollback can lose host resolution metadata even when native input already arrived, so reconcile native action evidence before allowing a replacement answer. This feature does not change the package storage stamp or action key.

A quarantined session can still be monitored while a CLI runs it. Native observations update its live state without recovering ownership; the summary keeps uncertain ownership and its existing managed identity. Monitoring sends no input and leaves the control ledger and earlier queued entries unchanged.

A shared Codex daemon restart can interrupt every managed Codex session's live connection while HQ stays running. The runtime rechecks only its previously controlled sessions with no action in flight and rejoins verified native turns without changing settings or repeating input. Matching-turn completions advance their waiting queues. A stable changed turn restores control while earlier receipts remain unresolved and earlier queues stay paused, including through later reconnects. Pending submissions are excluded. A turn changing during the join retains control only when the same controller has already recorded that exact native transition and state, with no action in flight. This reconciliation repeats no native operation or events and leaves earlier queued input paused. Unknown, unobserved or overlapping transitions stay uncertain. The same policy applies to previously managed sessions retained at runtime restart; existing uncertain or externally discovered identities are never automatically adopted. Native turn IDs cannot distinguish a daemon continuation from another client's work or establish exclusive control, so keep competing controllers closed. Native command handles may have been lost, so rejoining establishes session control rather than successful command execution. See [runtime lifecycle](../api/README.md#runtime-lifecycle).

For a known Codex session left uncertain, inspect its native identity and close competing controllers before explicit recovery. The current HQ runtime can recover it once no action remains in flight; restarting HQ is unnecessary. Other recovery modes and providers retain their stopped-producing-runtime requirement. `thread-recover` with `recovery: { kind: 'resume' }` can rejoin its already known Codex identity whether unloaded or still held idle or active. The verified current turn is bound before joining and checked again afterward; no settings or input are sent. Reissued approvals can then be answered explicitly. Earlier queued entries stay paused, uncertain input receipts stay unresolved, and unknown state or a turn changing during the join leaves control uncertain. Never use attach/create to replace a known native identity or replay work to recover control.

Quarantined Codex records retain their producing epoch and turn evidence across shutdown. Earlier releases could instead leave a known record managed and inactive after shutdown; inspect that state and use a confirmed `thread-resume` only once its native session is idle or unloaded. Do not change ownership records by hand or replace the identity to bypass the native-state checks.

A definitively rejected Codex resume, including a recovery resume, leaves its failed receipt intact and quarantines the same native identity while releasing the settled action's reservation. After inspection, explicit recovery can rejoin it without restarting HQ or repeating input. Earlier queued input remains paused. An unconfirmed dispatched resume retains its reservation: an uncertain outcome does not establish rejection or permit another current-runtime resume.

An ordinary Codex send that definitively fails before any native turn is recorded releases its pending reservation and leaves the session quarantined. Inspect the same native identity and confirm no competing controller before using `thread-recover` with `recovery: { kind: 'resume' }`. The current runtime can also recover an older record whose pending slot still points to that exact failed send, provided there is no recorded turn, completion or active turn. The join preserves the failed receipt and earlier history and sends no input or settings. Review paused queued entries before explicitly sending or cancelling them. If delivery is still uncertain, the pending reservation continues to fence current-runtime recovery.

## Off-machine durability

The development helper examples/shared-storage.ts demonstrates a host-owned application table, maintenance, capture and offline restore using public exports. Capture already returns verified metadata, so the helper avoids an immediate extra full-database inspection. Its application transaction commits independently of capture. Inspect the restored values before starting a recovered runtime with explicitly chosen roots.

For off-machine copies, `packHqSnapshot` encrypts a snapshot into one AES-256-GCM archive with a 32-byte key the host supplies, and `unpackHqSnapshot` verifies the archive before writing a fresh snapshot directory to restore from. The archive carries action.key with the database. A lost key makes every archive packed with it unrecoverable, so keep the key outside the backups it protects. The host owns the key, scheduling, uploads, retention and the last successful backup status. Losing the disk can lose all changes after the last successful off-machine backup. Producing a local snapshot alone does not protect against disk failure.
