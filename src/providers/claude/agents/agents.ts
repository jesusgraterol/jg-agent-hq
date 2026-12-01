import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { delay } from 'jg-utilities';
import { z } from 'zod';

import type { IObservationPace, ISessionState } from '../../../contracts/index.js';
import { isOwnedProcess } from '../../process.js';
import type { IControlObservation } from '../../index.js';
import { resolveWorkspaceTarget } from '../../../runtime/state/index.js';
import type { IObservedSession } from '../../../store/sessions/index.js';
import { createClaudeBackgroundTasks, READ_BUDGET_BYTES } from '../background/index.js';
import { projectDirectory } from '../history/index.js';

import {
  AGENTS_BACKGROUND_SECONDS,
  AGENTS_DEADLINE_MS,
  AGENTS_LIVE_SECONDS,
  AGENTS_OUTPUT_BYTES,
} from './constants.js';
import {
  ClaudeAgentsSchema,
  type IClaudeAgent,
  type IClaudeAgentsObserver,
  type IListedSession,
  type IClaudeOwnedObserver,
} from './types.js';

const run = promisify(execFile);

/**
 * Maps a running session's report to the shared session state. A session waiting on a question or
 * a permission prompt reports `status: "waiting"`, as an interactive one may also report
 * `blocked`; a background session at work reports `state: "working"` and no status.
 */
export const toAgentState = (agent: IClaudeAgent): ISessionState =>
  agent.status === 'busy' || agent.state === 'working'
    ? 'running'
    : agent.status === 'waiting' || agent.status === 'blocked'
      ? 'waiting'
      : agent.status === 'idle'
        ? 'idle'
        : 'unknown';

/**
 * Polls `claude agents --json` while the runtime runs and records the complete list of active
 * sessions inside the allowed workspaces, each with its resolved `cwd` as its folder, so a session
 * missing from a run is closed. Unavailable runs retain the last listing as incomplete. Runs
 * follow one another at the `background` pace until `setPace` selects another, which takes effect
 * with an immediate run.
 *
 * Before it records their states, each run counts every listed session's background tasks from
 * its transcript, read since its Claude process started, within one byte budget for the whole run.
 * The first eligible transcript rotates so every listed session gets time to catch up.
 * A transcript is looked for in the Claude project directory of the session's `cwd`, then in that
 * of the workspace `locateTranscript` resolves for its indexed transcript.
 * @param record Records the states of the sessions a run listed.
 * @param allowedRoots The workspaces whose sessions are observed.
 * @param locateTranscript Resolves to the workspace root of a session's indexed transcript, or null.
 * @param owned Captures live controller revisions before the shared inventory and receives its evidence.
 * @returns A handle that sets the pace, reports each listed session's `cwd`, the terminal that runs
 * it and its background observation from the latest run. Closing waits for a run in progress.
 */
export const observeClaudeAgents = (
  record: (sessions: IObservedSession[]) => Promise<void>,
  allowedRoots: string[],
  locateTranscript: (nativeId: string) => Promise<string | null>,
  owned?: IClaudeOwnedObserver,
): IClaudeAgentsObserver => {
  const lifetime = new AbortController();
  // each session directory resolved inside an allowed workspace, or null outside them, once each
  const allowedDirectories = new Map<string, string | null>();
  // what the latest run listed about each session, which no other source reports
  let listedSessions = new Map<string, IListedSession>();
  let lastFirstScan = '';
  const background = createClaudeBackgroundTasks();
  let pace = 'background' as IObservationPace;
  let wait = new AbortController();
  const resolveAllowed = async (directory: string): Promise<string | null> => {
    let resolved = allowedDirectories.get(directory);
    if (resolved === undefined) {
      resolved = await resolveWorkspaceTarget(directory, allowedRoots).catch(() => null);
      if (allowedDirectories.size >= 1024)
        allowedDirectories.delete(allowedDirectories.keys().next().value!);
      allowedDirectories.set(directory, resolved);
    }
    return resolved;
  };
  // the Claude project directory that holds a session's transcript, or null when none does
  const findDirectory = async (nativeId: string, cwd: string): Promise<string | null> => {
    if (!z.uuid().safeParse(nativeId).success) return null;
    try {
      const directory = projectDirectory(cwd);
      await access(join(directory, `${nativeId}.jsonl`));
      return directory;
    } catch {
      // the session may have started in another folder, whose project directory holds it
    }
    try {
      const root = await locateTranscript(nativeId);
      return root === null ? null : projectDirectory(root);
    } catch {
      return null;
    }
  };
  const poll = async (): Promise<void> => {
    const captured = owned?.begin() ?? [];
    let agents: IClaudeAgent[];
    try {
      const { stdout } = await run('claude', ['agents', '--json'], {
        timeout: AGENTS_DEADLINE_MS,
        maxBuffer: AGENTS_OUTPUT_BYTES,
        signal: lifetime.signal,
      });
      agents = ClaudeAgentsSchema.parse(JSON.parse(stdout));
    } catch {
      for (const session of listedSessions.values())
        session.background = { ...session.background, isComplete: false };
      owned?.complete(captured, null);
      return;
    }
    const sessions: IObservedSession[] = [];
    const listed = new Map<string, IListedSession>();
    const observations: IControlObservation[] = [];
    /*
     * An entry without a PID isn't running, whatever its state says, so it counts as missing; the
     * processes this runtime started, managed sessions and the metadata process, are its own.
     */
    for (const agent of agents) {
      if (agent.pid === undefined) continue;
      const isOwned = isOwnedProcess(agent.pid);
      if (isOwned && !owned) continue;
      const workspaceRoot = await resolveAllowed(agent.cwd);
      if (workspaceRoot !== null) {
        if (owned)
          observations.push({
            nativeId: agent.sessionId,
            workspaceRoot,
            pid: agent.pid,
            state: toAgentState(agent),
            startedAt: agent.startedAt ?? null,
          });
        if (isOwned) continue;
        sessions.push({ nativeId: agent.sessionId, state: toAgentState(agent), workspaceRoot });
        listed.set(agent.sessionId, {
          cwd: agent.cwd,
          pid: agent.pid,
          terminal:
            agent.kind === 'background' && agent.id
              ? { kind: 'background', attachId: agent.id }
              : { kind: 'interactive' },
          startedAt: agent.startedAt ?? null,
          background: { count: 0, isComplete: false },
        });
      }
    }
    // counts are current before the states they explain are recorded
    const budget = { remaining: READ_BUDGET_BYTES };
    const candidates: [nativeId: string, session: IListedSession, directory: string][] = [];
    for (const [nativeId, session] of listed) {
      if (lifetime.signal.aborted) return;
      const previous = listedSessions.get(nativeId);
      if (
        previous &&
        (previous.pid !== session.pid ||
          previous.startedAt !== session.startedAt ||
          previous.cwd !== session.cwd)
      ) {
        previous.background = { count: 0, isComplete: false };
        background.forget(nativeId);
      }
      const directory = await findDirectory(nativeId, session.cwd);
      if (directory === null) background.forget(nativeId);
      else candidates.push([nativeId, session, directory]);
    }
    if (candidates.length > 0) {
      // native listing order can change between passes
      candidates.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
      const start = Math.max(
        0,
        candidates.findIndex(([nativeId]) => nativeId > lastFirstScan),
      );
      lastFirstScan = candidates[start]![0];
      for (let index = 0; index < candidates.length; index += 1) {
        if (lifetime.signal.aborted) return;
        const [nativeId, session, directory] = candidates[(start + index) % candidates.length]!;
        const observation = await background.update(nativeId, directory, session.startedAt, budget);
        // without a start time, a record can belong to an earlier process of the same session
        session.background =
          session.startedAt === null && observation.count > 0
            ? { ...observation, isComplete: false }
            : observation;
      }
    }
    if (lifetime.signal.aborted) return;
    for (const nativeId of listedSessions.keys())
      if (!listed.has(nativeId)) background.forget(nativeId);
    listedSessions = listed;
    owned?.complete(captured, observations);
    await record(sessions);
  };
  const running = (async () => {
    while (!lifetime.signal.aborted) {
      await poll().catch(() => undefined);
      wait = new AbortController();
      await delay(pace === 'live' ? AGENTS_LIVE_SECONDS : AGENTS_BACKGROUND_SECONDS, {
        signal: AbortSignal.any([lifetime.signal, wait.signal]),
      }).catch(() => undefined);
    }
  })();
  return {
    setPace(next: IObservationPace): void {
      if (next === pace) return;
      pace = next;
      wait.abort();
    },
    workspaceOf: (nativeId) => listedSessions.get(nativeId)?.cwd,
    terminalOf: (nativeId) => listedSessions.get(nativeId)?.terminal ?? null,
    backgroundOf: (nativeId) => listedSessions.get(nativeId)?.background,
    backgroundSessionIds: () =>
      [...listedSessions].flatMap(([nativeId, session]) =>
        session.background.count > 0 || !session.background.isComplete ? [nativeId] : [],
      ),
    async close(): Promise<void> {
      lifetime.abort();
      await running;
    },
  };
};
