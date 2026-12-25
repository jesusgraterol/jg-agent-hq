import { delay } from 'jg-utilities';
import { scheduler } from 'node:timers/promises';

import type {
  IHqResponse,
  IUsageSnapshot,
  IProviderModelsRequest,
  IProviderModelPage,
  IConfigurationRequest,
} from '../../contracts/index.js';
import type { IStore } from '../../store/index.js';
import type { IHistoryRequest } from '../../sessions/index.js';
import type { IProviderSkills, IThreadList, IThreadListRequest } from '../types.js';
import { HQ_ERRORS, isCleanupUnconfirmed } from '../../errors/index.js';

import { createClaudeRpc } from './rpc.js';
import { ClaudeUsageSchema } from './types.js';
import { toClaudeUsageSnapshot } from './transformers.js';
import { readClaudeModels } from './models/index.js';
import { toClaudeConfiguration } from './configuration/index.js';
import { toClaudeSkills } from './control/index.js';

// the session-less read process closes after this long without a read, and reopens on the next one
const METADATA_IDLE_SECONDS = 300;
// share a failed start across workspace reads until the next refresh
const METADATA_RETRY_MS = 5_000;
// a usage result read this recently answers the next read without asking Claude again
const USAGE_KEPT_MS = 60_000;

/**
 * Lazily connects read-only Claude capabilities; Codex needs no Claude installation. A read in a
 * folder starts with the additional directories sessions get.
 * @param store The store transcript reads use.
 * @param additionalDirectories The directories every session and folder read adds.
 * @returns The read adapter with independent usage and transcript availability.
 */
export const createClaudeProvider = (store: IStore, additionalDirectories: string[]) => {
  let connection: Awaited<ReturnType<typeof createClaudeRpc>> | undefined;
  let opening: Promise<Awaited<ReturnType<typeof createClaudeRpc>>> | undefined;
  const metadataReads = new Set<Promise<Awaited<ReturnType<typeof createClaudeRpc>>>>();
  let isClosing = false;
  // ends a read process that is still starting when the adapter closes
  const lifetime = new AbortController();
  let retryAt: number | undefined;
  let generation = 0;
  let reads = 0;
  let idleClose: AbortController | undefined;
  // a closing idle read process, whose failure surfaces at shutdown
  let retiring: Promise<void> | undefined;
  let version: string | null = null;
  // the first read process that started and initialized confirms the CLI for transcript reads
  let isVerified = false;
  let refresh: Promise<IUsageSnapshot> | undefined;
  // when the kept usage result was read, and a count of the changes that outdate it
  let usageReadAt: number | null = null;
  let usageChanges = 0;
  /** Ends the kept usage result early, after an account, limit or connection change. */
  const expireUsage = (): void => {
    usageChanges += 1;
    usageReadAt = null;
  };
  const unavailable = (): IUsageSnapshot => ({
    provider: 'claude',
    state: 'unavailable',
    source: 'native',
    observedAt: null,
    ordinaryUsageAllowed: null,
    windows: [],
    credits: null,
    resetCredits: null,
  });
  let latest = unavailable();
  /** Marks the latest usage stale once it is a minute old or one of its windows has reset. */
  const currentUsage = (): IUsageSnapshot => {
    if (
      (latest.observedAt !== null && Date.now() - latest.observedAt > 60_000) ||
      latest.windows.some((window) => window.resetsAt !== null && window.resetsAt <= Date.now())
    )
      latest = { ...latest, state: 'stale' };
    return latest;
  };
  const connect = async () => {
    connection = await createClaudeRpc(
      (reason) => {
        expireUsage();
        if (reason === 'account') {
          generation += 1;
          latest = unavailable();
        } else latest = { ...latest, state: latest.observedAt === null ? 'unavailable' : 'stale' };
      },
      undefined,
      undefined,
      lifetime.signal,
    );
    version = connection.version;
    isVerified = true;
    return connection;
  };
  const open = () => {
    if (isClosing)
      return Promise.reject(
        HQ_ERRORS.create('claudeFailed', { data: { kind: 'agent-unavailable' } }),
      );
    if (retryAt !== undefined && Date.now() >= retryAt) {
      opening = undefined;
      retryAt = undefined;
    }
    return (opening ??= connect().catch((cause: unknown) => {
      // never replace a process whose shutdown we could not confirm
      retryAt = isCleanupUnconfirmed(cause) ? Infinity : Date.now() + METADATA_RETRY_MS;
      throw cause;
    }));
  };
  /** Closes the read process once it has gone unused, so the next read opens a fresh one. */
  const retire = (): void => {
    idleClose = undefined;
    const native = connection;
    if (!native || reads > 0 || isClosing) return;
    connection = undefined;
    opening = undefined;
    retiring = native.close();
    retiring.catch(() => undefined);
  };
  /**
   * Runs one read on the session-less process, opening it when it is closed.
   * @returns The read's result; the process closes after the idle period without another read.
   * @throws
   * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
   * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
   */
  const withMetadata = async <T>(
    read: (native: Awaited<ReturnType<typeof createClaudeRpc>>) => Promise<T>,
  ): Promise<T> => {
    idleClose?.abort();
    idleClose = undefined;
    reads += 1;
    try {
      return await read(await open());
    } finally {
      reads -= 1;
      if (reads === 0 && !isClosing) {
        const controller = new AbortController();
        idleClose = controller;
        void delay(METADATA_IDLE_SECONDS, { signal: controller.signal }).then(
          retire,
          () => undefined,
        );
      }
    }
  };
  /**
   * Confirms once that the Claude CLI starts and initializes; later calls keep that result
   * instead of opening the read process again.
   * @returns Confirmation that the CLI was verified.
   * @throws
   * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
   * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
   */
  const verify = async (): Promise<void> => {
    if (!isVerified) await withMetadata(async () => undefined);
  };
  /** Runs one bounded metadata read and confirms native shutdown before releasing its slot. */
  const withReadConnection = async <T>(
    workspaceRoot: string,
    signal: AbortSignal | undefined,
    read: (native: Awaited<ReturnType<typeof createClaudeRpc>>) => Promise<T>,
  ): Promise<T> => {
    if (isClosing || metadataReads.size >= 4)
      throw HQ_ERRORS.create('claudeFailed', { data: { kind: 'agent-unavailable' } });
    const starting = createClaudeRpc(
      () => {},
      undefined,
      { workspaceRoot, additionalDirectories },
      signal,
    );
    metadataReads.add(starting);
    let native: Awaited<ReturnType<typeof createClaudeRpc>> | undefined;
    let hasUnconfirmedStartup = false;
    try {
      native = await starting;
      if (isClosing)
        throw HQ_ERRORS.create('claudeFailed', { data: { kind: 'agent-unavailable' } });
      return await read(native);
    } catch (cause) {
      hasUnconfirmedStartup = !native && isCleanupUnconfirmed(cause);
      throw cause;
    } finally {
      if (native) await native.close();
      if (!hasUnconfirmedStartup) metadataReads.delete(starting);
    }
  };
  return {
    /**
     * Verifies native initialization without requesting usage or starting inference, keeping the
     * runtime's first successful check.
     * @returns Confirmation that the CLI was verified.
     * @throws
     * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
     * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
     */
    async ensureReady(): Promise<void> {
      await verify();
    },
    /**
     * Reads current native model choices without a user prompt.
     * @returns A bounded page whose continuation is tied to the observed inventory.
     * @throws
     * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
     * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
     * - JG_AGENT_HQ_CURSOR_INVALID: The HQ cursor does not match this request
     */
    async readModels(command: IProviderModelsRequest): Promise<IProviderModelPage> {
      return withMetadata(async (native) =>
        readClaudeModels(await native.requestControl({ subtype: 'list_models' }), command),
      );
    },
    /**
     * Opens a workspace-scoped read lane without a user prompt or model turn.
     * @returns Known effective native fields; the lane is closed before returning.
     * @throws
     * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
     * - JG_AGENT_HQ_CURSOR_INVALID: The HQ cursor does not match this request
     * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
     */
    async readConfiguration(command: IConfigurationRequest, signal?: AbortSignal) {
      return withReadConnection(command.workspaceRoot, signal, async (native) =>
        toClaudeConfiguration(
          await native.requestControl({ subtype: 'get_settings' }),
          native.initialization.agents,
          native.initialization.current_permission_mode,
          undefined,
          false,
          undefined,
          {},
          command,
        ),
      );
    },
    /**
     * Reads the commands a session started in the folder would list, explicit-only skills
     * included, from a read lane with no user prompt or model turn.
     * @returns The native inventory with unavailable fields left explicit; the lane is closed
     * before returning.
     * @throws
     * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
     * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
     */
    async readWorkspaceSkills(
      workspaceRoot: string,
      signal?: AbortSignal,
    ): Promise<IProviderSkills> {
      return withReadConnection(workspaceRoot, signal, async (native) => ({
        ...toClaudeSkills({ skills: native.initialization.commands }),
        observedAt: native.initializedAt,
      }));
    },
    // the last observed version stays known while the read process is closed
    get version() {
      return connection?.version ?? version;
    },
    get isAvailable() {
      return connection?.isAvailable ?? false;
    },
    // a read process still starting reports idle, and one that failed or stopped unavailable
    get state(): 'idle' | 'ready' | 'unavailable' {
      if (connection?.isAvailable) return 'ready';
      return connection || retryAt !== undefined ? 'unavailable' : 'idle';
    },
    /**
     * Reads only a verified local transcript capability without resuming a session.
     * @returns One bounded native-file read through the owned worker.
     * @throws
     * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
     * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
     * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
     * - JG_AGENT_HQ_IMAGE_UNAVAILABLE: The HQ image is unavailable
     * - JG_AGENT_HQ_STORE_FAILED: The HQ store failed
     * - JG_AGENT_HQ_CURSOR_INVALID: The HQ cursor does not match this request
     * - JG_AGENT_HQ_PROVIDER_FAILED: The HQ provider integration failed
     */
    async readHistory(command: IHistoryRequest): Promise<IHqResponse> {
      const deadline = Date.now() + 30_000;
      await verify();
      while (!isClosing && Date.now() < deadline) {
        const result = await store.call('claudeHistory', 'read', command);
        if (result.kind !== 'indexing') return result;
        await scheduler.yield();
      }
      throw HQ_ERRORS.create('claudeHistoryUnavailable', {
        data: { kind: 'agent-unavailable' },
      });
    },
    /**
     * Lists one page of a workspace's transcripts, indexing new transcript bytes first on a first
     * page, within the same 30-second budget and its caller's signal.
     * @returns The page, with the continuation its next page seeks from.
     * @throws
     * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
     * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
     * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
     * - JG_AGENT_HQ_CURSOR_INVALID: The HQ cursor does not match this request
     * - JG_AGENT_HQ_STORE_FAILED: The HQ store failed
     */
    async listThreads(
      workspaceRoot: string,
      page: IThreadListRequest,
      signal: AbortSignal,
    ): Promise<IThreadList> {
      const deadline = Date.now() + 30_000;
      await verify();
      while (!isClosing && !signal.aborted && Date.now() < deadline) {
        const result = await store.call('claudeHistory', 'list', workspaceRoot, page);
        if (result !== 'indexing') return result;
        await scheduler.yield();
      }
      throw HQ_ERRORS.create('claudeHistoryUnavailable', {
        data: { kind: 'agent-unavailable' },
      });
    },
    /**
     * Reads account windows, retaining a failed observation as stale rather than zero. A result
     * read less than 60 seconds ago answers without asking Claude again, unless an account, limit
     * or connection change ended it.
     * @returns Actual native windows or an explicit freshness/unavailable state.
     */
    readUsage(): Promise<IUsageSnapshot> {
      if (refresh) return refresh;
      if (usageReadAt !== null && Date.now() - usageReadAt < USAGE_KEPT_MS)
        return Promise.resolve(currentUsage());
      const changes = usageChanges;
      return (refresh = (async () => {
        try {
          await withMetadata(async (native) => {
            const epoch = generation;
            const parsed = ClaudeUsageSchema.safeParse(await native.requestUsage());
            if (!parsed.success)
              throw HQ_ERRORS.create('claudeFailed', {
                data: { kind: 'agent-unavailable' },
                cause: parsed.error,
              });
            if (epoch === generation) latest = toClaudeUsageSnapshot(parsed.data, Date.now());
          });
        } catch {
          latest = { ...latest, state: latest.observedAt === null ? 'unavailable' : 'stale' };
        } finally {
          refresh = undefined;
          // a change during the read outdates its result, so the next read asks Claude again
          if (changes === usageChanges) usageReadAt = Date.now();
        }
        return currentUsage();
      })());
    },
    /**
     * Closes even a connection still starting when runtime shutdown began.
     * @returns Confirmed native shutdown, or no work when the adapter was unused.
     * @throws
     * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
     * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
     */
    async close(): Promise<void> {
      isClosing = true;
      lifetime.abort();
      idleClose?.abort();
      idleClose = undefined;
      const results = await Promise.allSettled([
        ...(retiring ? [retiring] : []),
        ...[...(opening ? [opening] : []), ...metadataReads].map(async (starting) => {
          let native: Awaited<ReturnType<typeof createClaudeRpc>>;
          try {
            native = await starting;
          } catch (cause) {
            if (isCleanupUnconfirmed(cause)) throw cause;
            return;
          }
          await native.close();
        }),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
  };
};
