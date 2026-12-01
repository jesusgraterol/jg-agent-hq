import { z } from 'zod';

import {
  SkillPageSchema,
  SkillSchema,
  ThreadSummarySchema,
  TurnErrorSchema,
} from '../contracts/index.js';
import { NativeIdSchema } from '../contracts/identities/index.js';
import type {
  IActionCommand,
  IManagedThread,
  IThreadSummary,
  IApprovalPresentation,
  ISkill,
  IHqResponse,
  IProviderId,
  IProviderCapabilitySet,
  IHistoryItem,
  IUsageSnapshot,
  INativeSkillInput,
  IProviderModelsRequest,
  IProviderModelPage,
  ISessionSettings,
  ITurnSettings,
  IConfigurationRequest,
  ISessionConfiguration,
  IPreparedInput,
  ISessionState,
} from '../contracts/index.js';
import type { IProviderInputFile } from './inputs/index.js';
import type { IHistoryRequest } from '../sessions/index.js';
import type { INativeObservation, INativeOutcome } from '../store/control/index.js';
import type { IObservedThread } from '../store/sessions/index.js';

// control acknowledgements retain exact identities without interpreting unknown execution states
export const ProviderThreadSchema = ThreadSummarySchema.pick({
  nativeId: true,
  nativeLineage: true,
  workspaceRoot: true,
}).extend({
  nativeState: z.enum(['notLoaded', 'idle', 'systemError', 'active', 'unknown']),
});
export type IProviderThread = z.infer<typeof ProviderThreadSchema>;
export const ProviderInspectionSchema = z.object({
  thread: ThreadSummarySchema,
  canAdopt: z.boolean(),
  canResume: z.boolean(),
});
export type IProviderInspection = z.infer<typeof ProviderInspectionSchema>;
// a session a shared native process kept running, with its latest turn, or null before any turn
export const ProviderReattachmentSchema = z.object({
  thread: ProviderThreadSchema,
  latestTurn: z
    .object({
      nativeId: NativeIdSchema,
      state: z.enum(['running', 'completed', 'failed', 'interrupted']),
      // the saved turn is still in progress, so its state comes from the session's status
      isInferred: z.boolean().optional(),
      error: TurnErrorSchema.optional(),
    })
    .nullable(),
});
export type IProviderReattachment = z.infer<typeof ProviderReattachmentSchema>;

// the notification a live re-check stands in for: a turn's start or end, an approval's resolution,
// or one the adapter couldn't identify
export const ResyncLossSchema = z.enum([
  'turn-started',
  'turn-completed',
  'approval-resolved',
  'unknown',
]);
export type IResyncLoss = z.infer<typeof ResyncLossSchema>;

// adapters must honor cancellation and keep delivery uncertain when native consumption is unproven
export type IProviderCall = {
  signal: AbortSignal;
  checkDeadline?(): void;
  onEnqueued?(): void;
  controlScope?: string;
  requiresQuiescence?: boolean;
};

// proof returned only after an exact owned controller and its process group have been released
export type IStoppedControl = { nativeId: string; workspaceRoot: string; scope: string };

// identity supplied by an owned controller; its factory/registry binds provider and runtime epoch
export type IControlSource = { nativeId: string; workspaceRoot: string; scope: string };

// a shared native inventory captures activity before its command starts, without a per-session poll
export type IControlSnapshot = IControlSource & { pid: number; revision: number };
export type IControlObservation = {
  nativeId: string;
  workspaceRoot: string;
  pid: number;
  state: ISessionState;
  startedAt: number | null;
};

/*
 * One page of a workspace's sessions, last activity first: its `cursor` is the continuation an
 * earlier page returned, or null for the first page, and its `nextCursor` the provider's own
 * continuation, or null after its last session.
 */
export type IThreadListRequest = {
  search: string | undefined;
  limit: number;
  cursor: string | null;
};
export type IThreadList = { data: IThreadSummary[]; nextCursor: string | null };

// adapters name the action and phase the native request answers; the registry adds the lineage
export type IAgentProviderOutcome = INativeOutcome extends infer TOutcome
  ? TOutcome extends unknown
    ? Omit<TOutcome, 'nativeLineage'>
    : never
  : never;

// runtime-owned callbacks accept normalized evidence, never arbitrary native RPC
export type IAgentProviderEvents = {
  observe(observation: INativeObservation, source?: IControlSource): void;
  item(
    nativeId: string,
    item: IHistoryItem,
    isComplete: boolean,
    replacedIds?: string[],
    source?: IControlSource,
  ): void;
  gap(nativeId: string, source?: IControlSource): void;
  // how many commands a session now runs in the background, between or during its turns
  background(nativeId: string, count: number, source?: IControlSource): void;
  delta(
    nativeId: string,
    turnId: string,
    itemId: string,
    text: string,
    source?: IControlSource,
  ): void;
  prompt(prompt: INativePrompt, source?: IControlSource): void;
  // a request on a session that HQ can't present, which HQ refuses only on a session it controls
  unpresentable(nativeId: string, reject: () => Promise<void>, source?: IControlSource): void;
  /*
   * A notification the adapter lost, which HQ makes up for by reading the session. Without a
   * session, every session HQ controls through this adapter is read.
   */
  resync(nativeId: string | undefined, lost: IResyncLoss, source?: IControlSource): void;
  outcome(outcome: IAgentProviderOutcome, thread?: IProviderThread, source?: IControlSource): void;
  // the live state of a session another client drives, inside the allowed workspaces, with what
  // the adapter's first read of it found
  session(
    nativeId: string,
    state: ISessionState,
    thread: IObservedThread,
    source?: IControlSource,
  ): void;
  unavailable(nativeId?: string, controlScope?: string, source?: IControlSource): void;
  // interpretation loss is separate from native transport failure and shutdown proof
  quarantined(source: IControlSource, enqueuedActionId?: string): void;
  quiescent(source: IControlSource): void;
};

// factories receive trusted configuration and runtime lifetime ownership
export type IAgentProviderContext = {
  allowedRoots: string[];
  runtimeEpoch: string;
  signal: AbortSignal;
  events: IAgentProviderEvents;
};
export type IAgentProviderFactory = {
  id: IProviderId;
  /**
   * Creates one lazy adapter, cleaning up partial initialization before rejecting.
   * @returns The runtime-owned adapter; its close method confirms complete cleanup.
   */
  create(context: IAgentProviderContext): Promise<IAgentProvider>;
};

/*
 * Each native integration implements these concrete HQ operations with its own protocol validation.
 * Adapter failures may carry provider diagnostics; registry-bound calls normalize them to the
 * canonical provider/request/access/state/capability contracts documented in api/README.md.
 */
export type IAgentProvider = {
  /** @returns The exact current owned controller, without opening or changing native execution. */
  getControlSource?(nativeId: string): IControlSource | undefined;
  /** Identifies the current controller's expired, still-unacknowledged ordinary input. */
  getUnconfirmedInputActionId?(nativeId: string): string | undefined;
  /** @returns Whether the exact controller has suspended rich interpretation. */
  isControlQuarantined?(source: IControlSource): boolean;
  /** @returns Whether the exact owned controller contained the interpretation failure. */
  quarantineControl?(source: IControlSource, cause?: unknown): boolean;
  /** @returns Whether a known owned controller can establish its background activity. */
  hasBackgroundEvidence?(nativeId: string): boolean | undefined;
  /** @returns Snapshots of the live owned handles before a shared inventory request. */
  snapshotControls?(): IControlSnapshot[];
  /** Applies one complete native inventory, or unknown evidence after a failed request. */
  observeControls?(snapshots: IControlSnapshot[], observations: IControlObservation[] | null): void;
  readonly state: 'idle' | 'ready' | 'unavailable';
  readonly version: string | null;
  readonly isAvailable: boolean;
  /** @returns Current operation support and supported input/configuration schemas. */
  readCapabilities(
    nativeId: string | undefined,
    call: IProviderCall,
  ): Promise<IProviderCapabilitySet>;
  /** @returns One bounded native model catalog page with query-bound continuation. */
  readModels(command: IProviderModelsRequest, call: IProviderCall): Promise<IProviderModelPage>;
  /** @returns Known native settings and one bounded agent/profile choice page. */
  readConfiguration(
    command: IConfigurationRequest,
    nativeId: string | undefined,
    call: IProviderCall,
  ): Promise<ISessionConfiguration>;
  /** @returns One page of the workspace's native sessions, each checked against the workspace. */
  listThreads(
    workspaceRoot: string,
    page: IThreadListRequest,
    call: IProviderCall,
  ): Promise<IThreadList>;
  /** @returns One authorized, bounded native history response with query-bound continuation. */
  readHistory(command: IHistoryRequest, call: IProviderCall): Promise<IHqResponse>;
  /** @returns Verified native metadata and explicit eligibility for adoption or reattachment. */
  inspectThread(
    nativeId: string,
    workspaceRoot: string,
    call: IProviderCall,
  ): Promise<IProviderInspection>;
  /**
   * Reads a session a shared native process kept running after the previous runtime stopped,
   * without joining it. A built-in provider whose sessions outlive the runtime implements this and
   * reattachThread.
   * @returns The session's native metadata, checked against its workspace, and its latest turn.
   */
  readReattachment?(
    nativeId: string,
    workspaceRoot: string,
    call: IProviderCall,
  ): Promise<IProviderReattachment>;
  /**
   * Joins a session a shared native process kept running, without changing its settings. The
   * native process then sends this runtime the requests still waiting on an answer.
   * @returns The session once joined, with its latest turn.
   */
  reattachThread?(
    requestId: string,
    nativeId: string,
    workspaceRoot: string,
    call: IProviderCall,
  ): Promise<IProviderReattachment>;
  /** @returns Native quota observations without starting a model turn. */
  readUsage(call: IProviderCall): Promise<IUsageSnapshot>;
  /**
   * @returns The bounded native skill inventory of the selected session, or without one the
   * inventory a session started in the folder gets.
   */
  readSkills(
    workspaceRoot: string,
    nativeId: string | undefined,
    call: IProviderCall,
  ): Promise<IProviderSkills>;
  /** @returns The exact native invocation spelling from validated inventory metadata. */
  formatSkill(skill: ISkill, argumentsText: string): string;
  /** @returns The exact created native session identity and workspace. */
  startThread(
    requestId: string,
    workspaceRoot: string,
    settings: ISessionSettings,
    call: IProviderCall,
  ): Promise<IProviderThread>;
  /** @returns The exact resumed native session identity and workspace. */
  resumeThread(
    requestId: string,
    nativeId: string,
    workspaceRoot: string,
    name: string,
    settings: ISessionSettings,
    call: IProviderCall,
  ): Promise<IProviderThread>;
  /** @returns Native acknowledgement of the selected session's name change. */
  nameThread(requestId: string, nativeId: string, name: string, call: IProviderCall): Promise<void>;
  /**
   * Checks media and output options before action admission and dispatch, without a session for
   * a create's first input.
   * @returns Confirmation that the selected native control supports the input.
   * @throws
   * - JG_AGENT_HQ_CAPABILITY_UNAVAILABLE: The HQ capability is unavailable
   * - JG_AGENT_HQ_PROVIDER_FAILED: The HQ provider integration failed
   * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
   */
  validateInput(
    nativeId: string | undefined,
    input: IPreparedInput,
    call: IProviderCall,
  ): Promise<void>;
  /**
   * Starts one native turn; completion arrives separately.
   * @returns The acknowledged native turn identity or Claude's bounded submission outcome.
   * @throws
   * - JG_AGENT_HQ_ACTION_CONFLICT: The HQ action conflicts with its recorded state
   * - JG_AGENT_HQ_CAPABILITY_UNAVAILABLE: The HQ capability is unavailable
   * - JG_AGENT_HQ_PROVIDER_FAILED: The HQ provider integration failed
   * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
   * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
   * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
   */
  startTurn(
    requestId: string,
    nativeId: string,
    text: string,
    skill: INativeSkillInput | null,
    settings: ITurnSettings,
    files: IProviderInputFile[],
    call: IProviderCall,
  ): Promise<{ id: string } | { kind: 'submitted' | 'not-enqueued' }>;
  /**
   * Sends text and qualified attachments to the exact active turn.
   * @returns The acknowledged active turn identity, without creating a new turn.
   * @throws
   * - JG_AGENT_HQ_ACTION_CONFLICT: The HQ action conflicts with its recorded state
   * - JG_AGENT_HQ_CAPABILITY_UNAVAILABLE: The HQ capability is unavailable
   * - JG_AGENT_HQ_PROVIDER_FAILED: The HQ provider integration failed
   * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
   * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
   * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
   */
  steer(
    requestId: string,
    nativeId: string,
    expectedTurnId: string,
    text: string,
    files: IProviderInputFile[],
    call: IProviderCall,
  ): Promise<string>;
  /** @returns Acknowledgement of the interruption request, without implying completion. */
  interrupt(
    requestId: string,
    nativeId: string,
    nativeTurnId: string,
    call: IProviderCall,
  ): Promise<void>;
  /** @returns Native cleanup acknowledgement, or false if the exact input no longer permits Stop. */
  cleanThread(
    requestId: string,
    nativeId: string,
    stop: { scope: string; actionId: string; onStarted: () => void } | undefined,
    call: IProviderCall,
  ): Promise<void | false>;
  /** @returns Confirmed cleanup and release of the selected owned native controller. */
  releaseThread(
    requestId: string,
    nativeId: string,
    expectedScope: string | undefined,
    call: IProviderCall,
  ): Promise<void>;
  /**
   * Deletes a session no process runs from the provider's storage, in the workspace it ran in. A
   * session already gone counts as deleted.
   * @returns Confirmation that the provider holds the session no more.
   * @throws
   * - JG_AGENT_HQ_REQUEST_INVALID: The HQ request is invalid
   * - JG_AGENT_HQ_PROVIDER_FAILED: The HQ provider integration failed
   * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
   * - JG_AGENT_HQ_STORE_FAILED: The HQ store failed
   */
  deleteThread(
    requestId: string,
    nativeId: string,
    workspaceRoot: string,
    call: IProviderCall,
  ): Promise<void>;
  /** @returns Confirmed native background cleanup before the runtime closes its transports. */
  prepareShutdown(nativeId: string, call: IProviderCall): Promise<void>;
  /**
   * @returns Confirmed shutdown, with identity proof when an owned controller was released.
   * @throws
   * - JG_AGENT_HQ_ACTION_CONFLICT: The HQ action conflicts with its recorded state
   * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
   * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
   * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
   */
  stopControl(nativeId: string | undefined, call: IProviderCall): Promise<IStoppedControl | void>;
  /** @returns Confirmed shutdown of every process and resource owned by this adapter. */
  close(): Promise<void>;
};

// owned native process transport; adapters own all provider protocol semantics
export type IProviderProcess = {
  readonly isRunning: boolean;
  readonly pid: number | undefined;
  write(message: unknown): Promise<void>;
  /** Queues one frame and reports its eventual write settlement independently. */
  enqueue(message: unknown, beforeWrite: () => void, finished: () => void): Promise<void>;
  close(): Promise<void>;
};

/*
 * How messages travel over an owned native process's pipes. A preamble is written first, and
 * messages wait until the decoder reports the native answer to it. A decoder may probe the
 * connection itself, failing the transport when it stops answering, until it is stopped.
 */
export type IProviderFraming = {
  preamble: Buffer | null;
  createDecoder(handlers: {
    receive(message: unknown): void;
    reply(bytes: Buffer): void;
    open(): void;
    fail(cause: unknown): void;
    // a message over the size limit was skipped instead of failing the connection
    discard(): void;
  }): { push(chunk: Buffer): void; end(): void; stop(): void };
  encode(message: unknown): Buffer;
};

// a native request owns its validation and exact response channel; bodies remain in memory
export type INativePrompt = {
  provider: IManagedThread['provider'];
  nativeThreadId: string;
  nativeTurnId: string;
  requestId: string;
  fingerprint: string;
  presentation: IApprovalPresentation;
  /**
   * Validates a reply against the exact displayed native request.
   * @returns The native response payload without widening the requested scope.
   * @throws
   * - JG_AGENT_HQ_REQUEST_INVALID: The HQ request is invalid
   */
  validate(response: Extract<IActionCommand, { kind: 'native-reply' }>['response']): unknown;
  /**
   * Writes this request's response on its owning native channel.
   * @returns Confirmation of the write, which does not prove native consumption.
   * @throws
   * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
   * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
   */
  reply(response: unknown): Promise<void>;
  /**
   * Denies this request without granting any native permission.
   * @returns Confirmation that the denial was written.
   * @throws
   * - JG_AGENT_HQ_TRANSPORT_FAILED: The HQ transport failed
   * - JG_AGENT_HQ_CLAUDE_FAILED: The Claude integration failed
   */
  reject(): Promise<void>;
};

// normalized native inventory, bounded before client paging, with the prefix that invokes a skill
export const ProviderSkillsSchema = z.object({
  invocationPrefix: SkillPageSchema.shape.invocationPrefix.unwrap(),
  skills: z.array(SkillSchema.omit({ id: true })).max(4096),
  unavailableCount: z.number().int().nonnegative(),
  observedAt: z.number().int().safe(),
});
export type IProviderSkills = z.infer<typeof ProviderSkillsSchema>;
