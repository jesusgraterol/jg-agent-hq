# Testing

Claude ordinary-input coverage is essential. The real runtime, SQLite and disposable native-boundary fixture exercise silent replay delay beyond 30 seconds, the five-minute boundary in warm and reopened parked sessions, and an autonomous turn before replay. A held settings response writes no input, a paused stdin drains the original large frame after resuming, and a broken pipe or process exit still marks control lost. Scoped Stop covers a matching acknowledgement between admission and controller reservation, group-exit proof, retained receipt and queue, replay safety and peer isolation. Run the changed timing and cancellation scenarios three times without retries. Startup cancellation remains active until initialization succeeds.

Claude empty-cycle coverage is essential. Unit tests replay repeated transcript-only notifications followed by UUID-free results with no intervening model output. They also verify scratch-state cleanup, an input still waiting for replay, the continuous idle deadline and retained steer identities, and bounded result metadata without provider content. Real runtime, SQLite and native-boundary tests verify managed idle control, no turn transitions or live items for those cycles, a subsequent ordinary input, and quarantine for malformed results, mismatched result UUIDs, UUID-free results during an active HQ input, and an HQ replay during a native turn. Repeat the changed control integration file three times without retries.

Owned native qualification on 2026-11-20 UTC used Claude Code 2.1.327 and Node.js 24.15.0 on Linux, with normal native settings and authentication. In a disposable managed session, a background Agent waited on two owned background commands. The first interim notice had model output. The second was written with `queueTranscriptOnly: true` and `promptSource: "system"`. Its result had `subtype: "success"`, `is_error: false`, no `user_message_uuid`, `num_turns: 0`, and `duration_api_ms: 0`. Usage was present with zero input, output, cache-read and cache-creation tokens. No stream or assistant frame preceded that result. The same managed session accepted and completed an ordinary input while the remaining background command was still running. The owned gate was released, background work settled, and the disposable sessions were purged after verifying all owned runtime and process groups had exited.

Saved autonomous-steer confirmation coverage is essential: the real runtime, SQLite and native-boundary fixture confirm a background follow-up’s exact saved input under its captured original history turn, retain the generated target turn and complete without another write. Changed source identities and content cannot acknowledge it. Repeat changed control integration coverage three times without retries.

Serial Claude steer expiry coverage is essential. Fake-clock cases cover two/three waiting steers, before-/after-result replays across long intervening turns, full idle-deadline rearming, saved confirmations and controller cleanup. Real runtime/SQLite/native-boundary tests retain serial input delivery, exact-once writes and usable idle control while advancing the replay clock. Rejection diagnostics retain bounded UUID metadata without native content. Repeat changed control integration coverage three times without retries.

Claude replay-boundary coverage is essential. Unit cases cover a replay before its preceding result followed by a separately completed native answer, consumed/unknown UUID refusal, bounded metadata and retirement on new explicit input. Real runtime/SQLite/control integration exercises both before-result and after-result replay orderings through the native CLI double, retaining one input and steer delivery, matching saved provenance and usable idle control. Repeat the changed control integration file three times without retries. These deterministic frames reproduce a defect consistent with the 2026-11-13 operator transcript; its original rejected live frame was not retained, so the exact incident ordering remains unverified.

Package tests consume built public exports. Run `pnpm build` before focused tests; `pnpm check:package` builds once, runs the unit and integration categories, typechecks, and checks formatting. `pnpm test:unit` and `pnpm test:integration` keep their complete categories. The website has its own README and verification boundary.

The publication workflow runs only `pnpm check:package` on its two Node versions, then publishes the exact consumer-tested archive. It installs no browser. The separate Pages workflow verifies and deploys the site after successful main publication; website failure cannot fail the publication workflow.

## Essential and full selections

Rejected Codex resume coverage is essential: the real runtime, SQLite and synthetic native CLI boundary verify rejection after close, a rejected recovery followed by successful explicit recovery in the same runtime, unchanged failed receipts, preserved native identity and no input replay. A malformed native resume result remains uncertain and blocks another current-runtime recovery. Repeat the changed outcomes integration file three times without retries. These fixtures establish the recovery state transitions, not the exact native refusal that triggered a historical incident.

Native failure coverage is essential: the public runtime retains diagnostics before, inside and after terminal completion, redacts credentials and bounds results, rejects unknown/non-transient classifications, and fences competing conditional continuations. Newer or queued input, native retries and policy failures prevent continuation; a failed continuation cannot chain. Repeat the changed ordering and admission scenarios three times without retries. Synthetic native frames establish application behavior, not reproduction of a real provider refusal.

Essential protects consequential guarantees, including expensive ones. All unassessed cases remain selected until their family is reviewed. Granular and focused commands stay complete by default; native `full` tags exclude secondary coverage only when an essential filter is explicitly applied.

| Assessed boundary                              | Essential guarantee                                                                                                                                                                                                                      |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Actions                                        | Exact action/request correlation, admission deduplication, permission scope, private prompt data, no replay, and required recovery. Delayed ordinary-input acknowledgement and scoped Stop stay essential.                               |
| Runtime, browser-host admission, and contracts | Private IPC/process ownership, SQLite integrity, schema/key preservation, operator isolation, drain-before-shutdown, exact credits, bounded observations, and account-specific freshness. Browser-host tests protect backend authority.  |
| Claude/Codex control and provider registry     | External-session ownership, native lifecycle confirmation, fail-closed capabilities, cross-session/provider isolation, raw-frame bounds, websocket protocol/keepalive, confirmed child-process teardown, and native pagination ordering. |
| Inputs and results                             | Authorized regular files, traversal/link/content-hash refusal, queued delivery integrity, complete bounded results, output-schema validation, and worst-case admitted frame sizes.                                                       |
| Action waits and live state                    | Notification/read races, bounded revision/gap state, completion/flush reconciliation, and shutdown cancellation.                                                                                                                         |

The remaining native families stay essential: Claude history qualification and exact session evidence protect ownership, private diagnostics, revision-bound pagination, and complete Unicode-safe results; configuration/models/skills protect allowed native capabilities and process bounds; locks protect exclusive ownership and explicit recovery; storage, transition retention, snapshots and encrypted archives protect durable state, host schema ownership, integrity and no replay. CLI tests exercise the same authority and recovery boundaries through the installed command. Package/release tests protect the actual public consumer and exact-archive publication guards. Large history cases remain essential because they uniquely establish bounded reads and stable continuation under concurrent inserts.

Item timestamp regressions retain exact per-item milliseconds across live notifications, paged history and item details, reject malformed native times, and prevent turn-time substitution and extra turn-history requests. These runtime paths remain essential; the isolated timestamp projection permutations and extra read-only history kind/text examples remain full-only. Those projected fields do not drive admission, permission decisions, receipt deadlines, or cursor identity. The native thread-list sort-parameter check stays essential because it verifies the requested ordering for native pagination. Reasoning omission, bounded output, full file-change evidence, state/outcome mapping, and capability-root scope remain essential in the same mixed files.

Use the native essential selections after building:

```sh
pnpm build
pnpm test:unit --tagsFilter='!full'
pnpm test:integration --tagsFilter='!full'
```

No suite environment variable leaks into a later invocation. Omit the filter for complete granular/focused coverage. Empty required selections fail. Entirely full-only files must be excluded before imports when one is introduced; the current assessed files all contain essential coverage.

Root `test`, `check:package`, and `check` select essential coverage. `test:full`, `check:package:full`, and `check:full` retain complete coverage at the same package or package/website boundary. Granular and focused commands remain complete by default. Package CI uses `pnpm check:package`, retaining one package build, the consumer-tested release producer and both Node versions. The separate Pages workflow runs the website essential check after successful main publication. Full is reserved for explicit local requests, with complete focused coverage still required for affected behavior. No full CI input, schedule, or recurring manual routine is added.

Live input provenance remains essential. The real runtime, IPC and SQLite ledger correlate native messages without pre-tagged SDK rows, retain the same identity after persistence, and reject mismatched request, turn, content and session evidence. A held native acknowledgement qualifies live-before-acknowledgement ordering and revision-based wake-up without another output token. Identical text sent through another action never acquires the browser action's identity. All rows retain `grantsAuthority: false`.

Claude settings-notice regressions remain essential: the native double emits the local-command user replay before acknowledging applied model settings, as the actual CLI does. Repeated text and skill inputs retain one exact acknowledged live/saved identity without a phantom turn, replay or lost control. Autonomous output still starts a real native turn; idle notices and task notifications do not.

Claude confirmed-exit recovery remains essential. Real runtime, IPC, SQLite and owned child-process groups distinguish connection loss from proven shutdown, preserve uncertain deliveries and paused queues, and reopen the same native identity without replay. Held shutdown, concurrent runtime close, admitted close, stale controller generations, competing native terminals and mismatched ledger identities exercise release fences. Registry unit coverage separately verifies that an unconfirmed session cleanup does not disable its peers; it does not substitute for process-group proof.

Claude quarantine coverage is essential: semantic/order and conflicting persisted evidence must preserve both the affected native process and another session's approvals, live controls and input. Cases retain approval digest/capacity checks, the shared lifecycle bound, registry callback/control-response classification, late uncertain acknowledgements, unknown/malformed/stale monitor evidence and exact PID/workspace/controller/start identities. Controlled delays qualify both the cancelled idle timer and a park already waiting for settings. Stop cases cover deduplication, competing admission, automatic-cleanup overlap, ended reservations, previous-runtime/no-handle refusals and no queue replay.

Owned native qualification on 2026-11-12 UTC used Claude Code 2.1.322 and Node.js 24.15.0 on Linux, with normal native settings/authentication. An injected uncorrelated result quarantined a real background Agent while its command waited on a test-owned gate. Its completion marker was written with the process alive and HQ uncertain; native tool completion, a full empty task snapshot and fresh idle inventory then allowed verified inactive settlement. The same native conversation resumed and completed ordinary input. A separate real AskUserQuestion remained unanswered/alive after quarantine until explicit Stop; another owned session stayed alive. Natural background handback was observed, but the original rejected live frame was not reproduced. A permission reply whose parent turn ended before tool-result correlation stayed uncertain rather than being falsely acknowledged. Disposable sessions were deleted and all owned groups and runtimes were confirmed stopped. This establishes those journeys on this host, alongside the deterministic race/bounds tests.

Async question coverage remains essential: exact native identity and ordered choices across live/saved/detail/evidence reads, complete serialized-byte bounds and evidence continuation, controlled-session observation without browser polling, subscriber failure isolation/unsubscribe/shutdown, output-gap/reconnect catch-up, and separation from native approvals and ordinary final results. Informational notices with missing or null question metadata retain their transcript text, and only question bundles reach controlled-session question observers. Final-result cases cover both event orderings, oversized async text, async-only turns and a validated structured ordinary result. Before releasing this contract, qualify the built public API against an actual owned Codex session; synthetic CLI fixtures do not establish real async emission or reconnect behavior.

## Website boundary

`pnpm --dir website test` and `check` select essential; `test:full` and `check:full` include every existing category. Granular unit, integration, E2E, and `:artifact` commands remain complete. Both aggregate checks build once. Full runs locally only when explicitly requested; changed website behavior still requires complete focused coverage.

Essential website tests enforce unsafe URL/Markdown rejection, exact bounded regular-file source access, rejection of adjacent private/test sources, real damaged-output privacy checks, and the exact-release/deployment gate. Ordinary content/link rendering, names, metadata/image permutations, asset reproduction, and all production-browser E2E are full-only. Entirely full-only unit/asset files are excluded by essential commands before imports.

The existing production build always runs its DOM/artifact verifier. It uses Chromium to reject leaked tests, private paths and invalid output, so Pages retains the required Chromium installation. Package publication does not install Chromium. This is required website build preparation, not an additional browser smoke test. The production verifier and its guarantees are unchanged.

## Integration isolation

Integration files run on two isolated fork workers, with tests within a file remaining sequential. Keep each test's SQLite database, Unix socket, workspace, native configuration, fixture control files, and lock state under its own temporary root. Process environment and module mocks stay within the owning worker. Do not introduce fixed shared paths or ports, process-wide working-directory changes, or state that depends on another file's execution order.

A runtime connects both CLIs as it starts, so `installCodexFixture` installs the Claude fixture beside Codex's, and no test starts an installed CLI. A test that counts native processes or calls waits for that warm-up first with `waitForWarmUp`, and one that needs a CLI's controls in place, or the CLI gone, at start sets them up and then starts a runtime of its own. A finished Claude turn's live items leave the window once its saved history holds them, which the warm-up makes immediate, so a test reads that window while the fixture's `holdResult` holds the turn's result.

`withClaudeRuntime` owns temporary provider configuration, real SQLite/IPC/runtime components, and synthetic external native CLIs. Its teardown is registered with the runner as well as the callback; it closes the runtime, verifies recorded native processes have stopped, restores environment variables, and removes only its fixture. Local runtime, lock, browser-host, crash/recovery, and tarball fixtures own their corresponding roots and processes. Additional runtimes and host database connections close in `finally` blocks.

The timeout regression uses a uniquely named disposable child test and removes it after the child runner finishes. The actual packed-consumer test remains the single archive producer; `JG_HQ_RELEASE_DIRECTORY` selects an owned output directory for retaining its verified archive. Parallel files must never rebuild or mutate the shared production output; fault-injection tests modify isolated copies instead.

## Controlled waits

`scripts/test-support/delays.ts` holds selected `jg-utilities` delay lengths until a test releases them. Abort signals still cancel immediately, and other delay lengths stay real. Use this existing control for intended idle or observation intervals rather than sleeping or globally accelerating time.

The Claude agents tests release each five-second observer interval and wait for the real native run and its state writes to finish. Their pace test still verifies the requested 5/30-second lengths and immediate pace changes. Late-output tests retain the real ten-second child-process deadline; ownership, cancellation, SQLite, IPC, and shutdown behavior remain real.

Observer coverage includes a cold scan, same-identity catch-up, oversized records that span passes, a replaced transcript and process, and confirmed zero. A sparse multi-transcript backlog verifies that other sessions make progress while the largest remains incomplete. Session reads keep the published count until a poll supplies newer evidence. Browser receipt tests reopen real SQLite with a near-limit native result and compare the full and metadata-only reads, including operator isolation. These fixture tests complement actual Claude control and observation qualification.

Owned qualification on 2026-12-01 UTC used Claude Code 2.1.332 and Node.js 24.15.0 on Linux. A managed conversation acknowledged and completed ordinary input under its original native identity. A separate Claude process appeared in the native inventory with the exact test workspace and PID. The package projected one running background command, then a complete count of zero after it finished. Both disposable runtimes and the external process group were closed and their workspace artifacts removed.

Important guarantees remain required regardless of cost. A timeout, privacy or ownership boundary, durable action acknowledgement, or recovery check does not become secondary because it is slow.

## Verification

Startup host initialization coverage is essential: trusted function validation, exclusive ownership before provider/IPC admission, reserved-table protection, callback error identity and transactional rollback, failed-start cleanup/retry, and host migration before a retained running Codex turn rejoins without input replay. It preserves native schema/action keys and the live-maintenance refusal. Repeat the changed storage integration file three retry-free times. Before publishing this startup contract, qualify an owned actual Codex running turn across runtime restart and host initialization; synthetic CLI tests do not establish independent native survival.

Prefer complete focused checks during development. Run a changed integration file three consecutive times with retries disabled:

```sh
pnpm build
pnpm test:integration src/providers/claude/agents/agents.test-integration.ts --repeats=2 --retry=0
```

Vitest 5.0.3 counts two repeats after the initial run. A worker or shared fixture change also requires retry-free combined integration verification so cross-file interactions are exercised. Reuse successful results while relevant source, dependencies, configuration, selection, and environment inputs are unchanged.

For performance comparisons, retain current per-file timings, case counts, worker count, and retry settings. Package builds always clean and rebuild their output; test results are not reused as a substitute for execution. Compare the same package source and report preparation separately. Local timings establish the tested host only, not a promised Actions duration.

Determine release impact from the actual packed payload, including npm's always-packed `package.json` and `README.md`. Reusing a published version permits changes only to `test`, `test:full`, `check`, `check:full`, `check:package`, and `check:package:full` scripts and README text inside one `[testing-commands:start]: #` / `[testing-commands:end]: #` block, including its optional blank separator. All other manifest fields, scripts, README text, shipped paths, file permissions, and contents must match. Malformed markers fail closed. This skips publication and does not change the installed package.

The candidate archive must still match its raw SHA-512 receipt. A differing published archive is downloaded from the fixed registry URL with no redirects, under the existing shared 20-second deadline and a 16 MiB compressed limit, and checked against the registry's own SHA-512 before comparison. Non-extracting inspection accepts npm's regular-file USTAR payload, caps expansion at 64 MiB, individual files at 16 MiB, and entries at 4096, and rejects links, extension records, unsafe/duplicate paths, corrupt checksums, truncation, and trailing data. Newly submitted releases still require the complete tested archive's exact integrity when checking publication visibility. These release-integrity cases stay essential. Never use publication as a verification command. Tests must not enter production output or the tarball.

## Measured integration cost

On 2026-10-30, on Linux with Node.js 24.15.0 and Vitest 5.0.3, the same 482 cases across 27 files ran with retries disabled and no membership exclusions, before and after the test-owned wait controls and parallel files:

| Selection                                        | Workers | Test time                          |
| ------------------------------------------------ | ------- | ---------------------------------- |
| Original intervals and serial files              | 1       | 543.13 seconds                     |
| Controlled observer intervals and parallel files | 2       | 274.65, 229.46, and 236.47 seconds |

The median was 236.47 seconds, about 56% below baseline, and the agents file fell from 92.19 seconds to roughly 23 seconds while keeping its real native timeout checks. The original intervals no longer exist, so that baseline cannot be measured again.

On 2026-11-04, for 12.0.0, the complete integration category, 544 cases across 35 files, ran three times on the same platform and versions with `pnpm test:integration --retry=0` after one clean build, on 2 workers and with no membership exclusions. Vitest reported 235.90, 241.60, and 275.19 seconds, a median of 241.60 seconds; the slowest run shared the host with light editing tools. The agents file alone took 25.04 seconds. The clean package build took 3.44 seconds separately. These measurements exclude dependency installation and website work, and remain local evidence until observed in Actions.

The essential native selection retains 323 of 338 unit cases and 543 of 544 integration cases. The essential integration selection passed in 230.84 seconds, with retries disabled. The 16 full-only native cases cover timestamps and extra history presentation examples; consequential integration families remain selected. Website essential selects 14 unit and 4 integration cases; complete categories retain 42 unit, 16 integration, and 26 browser E2E cases. The mixed output test was split without removing its privacy or image-dimension assertions.

Changed-turn Codex recovery is essential: the real runtime, SQLite and native CLI boundary double verify automatic connection/startup rejoin of previously managed running and completed turns, unchanged earlier receipts and paused queues through a later matching reconnect, explicit queue-send, pending-submission exclusion and stable-turn verification. Native recovery transitions received during the join retain running or completed control, keep the original interrupted receipt and queued input unchanged, and permit subsequent ordinary input; unobserved or overlapping turn changes still quarantine. Repeat changed reconnect/startup scenarios three times without retries. Native turn IDs do not establish exclusive control; these fixtures do not qualify a real shared-daemon restart.

## Package test lifecycle

Tests consume built public exports. Unit tests cover application-owned decisions; integration tests use real temporary files, SQLite workers, IPC, child processes and an isolated tarball consumer. Synthetic CLIs replace only the external provider boundary. Every fixture removes its own resources. Production output excludes all test categories. `pnpm test` builds, then runs unit and integration suites. `pnpm check:package` is the task-completion check. Run changed integration files three consecutive times with retries disabled, using Vitest's `--repeats=2 --retry=0`.

The website's README and `docs/website.md` define its build-once check composition, category-specific scripts and owned preview/browser lifecycle. Root and website checks must both pass for task completion when workspace configuration or canonical site content changes.

The runtime fixture teardown is registered with the test runner as well as the callback, so a test timeout cannot restore environment variables during the next test.

Current local checks establish the tested host only. Release qualification must include the Node engines floor and current LTS; macOS operation requires its own runtime evidence.
