import { z } from 'zod';

import { AsyncInputSchema } from './async-inputs/index.js';

import {
  EvidenceRequestSchema,
  EvidencePageSchema,
  HistoryKindSchema,
  HistoryProvenanceSchema,
} from './evidence/index.js';

import {
  ProviderCapabilitiesSchema,
  ProviderIdSchema,
  ProviderStatusSchema,
} from './providers/index.js';

import {
  DEFAULT_PAGE_SIZE,
  MAX_ITEM_IMAGE_BYTES,
  MAX_ITEM_IMAGES,
  MAX_ACTIVITY_TEXT_LENGTH,
  MAX_ITEM_TEXT_LENGTH,
  MAX_PAGE_SIZE,
  MAX_WAIT_MS,
  MAX_WORKSPACE_ROOTS,
  PUBLIC_ERROR_MESSAGES,
} from './constants.js';
import { SkillPageSchema } from './skills/index.js';

import { NativeIdSchema, CursorSchema, NativeLineageSchema } from './identities/index.js';
import { ProviderModelPageSchema, ProviderModelsRequestSchema } from './models/index.js';
import { ConfigurationRequestSchema, SessionConfigurationSchema } from './configuration/index.js';
import {
  ObservationPaceSchema,
  SessionStateSchema,
  SessionTransitionPageSchema,
} from './sessions/index.js';
import {
  ActionEnvelopeSchema,
  ActionReceiptSchema,
  ActionSummarySchema,
  ActionWaitSchema,
  ManagedThreadSchema,
  NativeApprovalSchema,
} from './actions/index.js';
import { LocksSchema } from './locks/index.js';

// pagination is validated before adapters receive a native continuation
const PageFields = {
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: CursorSchema.optional(),
};
// positions refer to the original native array, including hidden blocks
const BlockIndexSchema = z.number().int().nonnegative();
const TargetFields = {
  provider: ProviderIdSchema,
  workspaceRoot: z.string().min(1).max(4096),
  nativeId: NativeIdSchema,
};
// how many UTF-16 code units of text each item, or queued input, keeps
const TextLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_ITEM_TEXT_LENGTH)
  .default(MAX_ITEM_TEXT_LENGTH);
// how long a long-poll waits for a change before it answers with none
const WaitSchema = z.number().int().min(1).max(MAX_WAIT_MS).optional();

// only implemented operations can be admitted; native RPC is never exposed
export const HqRequestSchema = z.discriminatedUnion('kind', [
  EvidenceRequestSchema,
  ProviderModelsRequestSchema,
  ConfigurationRequestSchema,
  z.strictObject({ kind: z.literal('status') }),
  z.strictObject({
    kind: z.literal('capabilities'),
    provider: ProviderIdSchema,
    threadId: z.uuid().optional(),
  }),
  z.strictObject({ kind: z.literal('stop') }),
  /*
   * Sessions across folders and providers, last activity first, with the managed sessions no turn
   * has started; `excludeContinued` leaves out those whose chat continues in another session.
   */
  z.strictObject({
    kind: z.literal('threads'),
    workspaceRoots: z
      .array(TargetFields.workspaceRoot)
      .min(1)
      .max(MAX_WORKSPACE_ROOTS)
      .refine((roots) => new Set(roots).size === roots.length, {
        message: 'Each workspace root is listed once',
      }),
    providers: z
      .array(ProviderIdSchema)
      .min(1)
      .max(ProviderIdSchema.options.length)
      .refine((providers) => new Set(providers).size === providers.length, {
        message: 'Each provider is listed once',
      })
      .default([...ProviderIdSchema.options]),
    search: z.string().max(1024).optional(),
    excludeContinued: z.boolean().default(false),
    ...PageFields,
  }),
  z.strictObject({ kind: z.literal('thread'), ...TargetFields }),
  // newest first: a page toward older items, or one item by its native ID within its turn
  z
    .strictObject({
      kind: z.literal('items'),
      ...TargetFields,
      turnId: NativeIdSchema.optional(),
      nativeItemId: NativeIdSchema.optional(),
      textLimit: TextLimitSchema,
      ...PageFields,
    })
    .refine(
      (command) =>
        command.nativeItemId === undefined ||
        (command.turnId !== undefined && command.cursor === undefined),
      { message: 'One item is read within its turn, without a cursor', path: ['nativeItemId'] },
    ),
  // one item's detail, by its native ID within its turn
  z.strictObject({
    kind: z.literal('item-detail'),
    ...TargetFields,
    blockIndex: BlockIndexSchema.optional(),
    turnId: NativeIdSchema,
    nativeItemId: NativeIdSchema,
  }),
  // one image of an item, by its index in the item's detail
  z.strictObject({
    kind: z.literal('item-image'),
    ...TargetFields,
    turnId: NativeIdSchema,
    nativeItemId: NativeIdSchema,
    index: z
      .number()
      .int()
      .min(0)
      .max(MAX_ITEM_IMAGES - 1),
  }),
  z.strictObject({ kind: z.literal('usage'), provider: TargetFields.provider }),
  // a managed session's catalog with threadId, else the one a session started in the folder gets
  z.strictObject({
    kind: z.literal('skills'),
    provider: TargetFields.provider,
    workspaceRoot: TargetFields.workspaceRoot,
    threadId: z.uuid().optional(),
    search: z.string().max(1024).optional(),
    ...PageFields,
  }),
  z.strictObject({ kind: z.literal('action'), action: ActionEnvelopeSchema }),
  z.strictObject({ kind: z.literal('receipt'), actionId: z.uuid() }),
  // waits until the receipt has a native thread ID, or a final delivery state, or the time runs out
  z.strictObject({
    kind: z.literal('action-wait'),
    actionId: z.uuid(),
    until: z.enum(['native', 'settled']),
    timeoutMs: z.number().int().min(1).max(MAX_WAIT_MS),
  }),
  z.strictObject({
    kind: z.literal('managed-threads'),
    workspaceRoot: TargetFields.workspaceRoot,
    ...PageFields,
  }),
  z.strictObject({ kind: z.literal('managed-thread'), threadId: z.uuid() }),
  z.strictObject({ kind: z.literal('suggest-thread-name'), topic: z.string().min(1).max(1024) }),
  z.strictObject({
    kind: z.literal('actions'),
    threadId: z.uuid(),
    textLimit: TextLimitSchema,
    ...PageFields,
  }),
  z.strictObject({
    kind: z.literal('approvals'),
    threadId: z.uuid(),
    state: NativeApprovalSchema.shape.state.optional(),
    ...PageFields,
  }),
  // with `waitMs`, waits for the window to change after `afterRevision`
  z.strictObject({
    kind: z.literal('live-items'),
    threadId: z.uuid(),
    afterRevision: z.number().int().nonnegative().optional(),
    waitMs: WaitSchema,
    textLimit: TextLimitSchema,
  }),
  // with `waitMs`, waits for a transition after `afterSequence`
  z.strictObject({
    kind: z.literal('session-states'),
    afterSequence: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(128).default(32),
    waitMs: WaitSchema,
  }),
  z.strictObject({ kind: z.literal('active-sessions') }),
  z.strictObject({ kind: z.literal('observation-pace'), pace: ObservationPaceSchema }),
  // the machine's jg-locks locks; HQ only reads them
  z.strictObject({ kind: z.literal('locks') }),
]);
export type IHqRequest = z.infer<typeof HqRequestSchema>;
export type IHqRequestInput = z.input<typeof HqRequestSchema>;

// how a terminal runs a Claude session: in its own window, or in Claude Code's background service
export const SessionTerminalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('interactive') }),
  z.object({ kind: z.literal('background'), attachId: z.string().min(1).max(64) }),
]);
export type ISessionTerminal = z.infer<typeof SessionTerminalSchema>;

// native discovery is external/read-only until explicitly adopted for control
export const ThreadSummarySchema = z.object({
  provider: ProviderIdSchema,
  nativeId: NativeIdSchema,
  nativeLineage: NativeLineageSchema.nullable(),
  workspaceRoot: z.string(),
  name: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  nativeState: z.enum(['notLoaded', 'idle', 'systemError', 'active', 'unknown']),
  state: SessionStateSchema,
  ownership: z.enum(['external', 'managed', 'uncertain']),
  managedId: z.uuid().nullable(),
  historyState: z.enum(['available', 'unavailable']),
  // the terminal that runs the session, while one does; always null for Codex
  terminal: SessionTerminalSchema.nullable(),
  // the last complete count for this process, or 0 when there is none
  backgroundCommands: z.number().int().nonnegative(),
  backgroundCommandsIncomplete: z.literal(true).optional(),
  // the session a Claude session's chat continues in, when its transcript names one beside it
  continuedIn: NativeIdSchema.nullable(),
});
export type IThreadSummary = z.infer<typeof ThreadSummarySchema>;

/*
 * Running and waiting sessions, plus idle sessions with background work or incomplete external
 * Claude activity, newest state change first, with whether more are active.
 */
export const ActiveSessionsSchema = z.object({
  data: z.array(ThreadSummarySchema).max(MAX_PAGE_SIZE),
  isTruncated: z.boolean(),
});
export type IActiveSessions = z.infer<typeof ActiveSessionsSchema>;

/*
 * One page of sessions, last activity first, and the folders and providers left out of it because
 * their provider couldn't be read; a page that names one may miss its sessions.
 */
export const ThreadsPageSchema = z.object({
  data: z.array(ThreadSummarySchema).max(MAX_PAGE_SIZE),
  nextCursor: CursorSchema.nullable(),
  unavailable: z
    .array(z.object({ provider: ProviderIdSchema, workspaceRoot: z.string() }))
    .max(MAX_WORKSPACE_ROOTS * ProviderIdSchema.options.length),
});
export type IThreadsPage = z.infer<typeof ThreadsPageSchema>;

// one file a file change touched, with the lines it added and removed
export const HistoryFileSchema = z.object({
  path: z.string().min(1).max(4096),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
});
export type IHistoryFile = z.infer<typeof HistoryFileSchema>;

// one independently addressable operation or half of a call/result pair
export const ActivitySchema = z.object({
  blockIndex: BlockIndexSchema,
  role: z.enum(['step', 'call', 'result']),
  callId: z.string().min(1).max(4096).nullable(),
  kind: z.enum(['command', 'read', 'edit', 'search', 'tool', 'other']),
  skill: z.string().min(1).max(MAX_ACTIVITY_TEXT_LENGTH).optional(),
  // operator questions and the native reply are independent of activity preview truncation
  questions: z
    .array(
      z.object({
        question: z.string().min(1).max(4096),
        header: z.string().max(256).optional(),
        options: z
          .array(
            z.object({
              label: z.string().min(1).max(8192),
              description: z.string().max(8192).optional(),
            }),
          )
          .max(32)
          .default([]),
        multiSelect: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(32)
    .optional(),
  answer: z.string().max(MAX_ITEM_TEXT_LENGTH).optional(),
  label: z.string().min(1).max(MAX_ACTIVITY_TEXT_LENGTH),
  command: z.string().max(MAX_ACTIVITY_TEXT_LENGTH).nullable(),
  path: z.string().max(4096).nullable(),
  preview: z.string().max(MAX_ACTIVITY_TEXT_LENGTH),
  isPreviewCut: z.boolean(),
  status: z.enum(['running', 'completed']),
  startedAt: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  outcome: z.enum(['succeeded', 'failed']).nullable(),
  files: z.array(HistoryFileSchema).max(MAX_PAGE_SIZE),
});
export type IActivity = z.infer<typeof ActivitySchema>;

const ProseSchema = z.object({
  kind: z.literal('text'),
  blockIndex: BlockIndexSchema,
  text: z.string(),
});

// plain messages keep their text, work records put interleaved prose and activity in native order
export const HistoryItemSchema = z.object({
  nativeId: NativeIdSchema,
  turnId: NativeIdSchema,
  nativeType: z.string(),
  kind: HistoryKindSchema,
  provenance: HistoryProvenanceSchema,
  text: z.string(),
  isTruncated: z.boolean(),
  asyncInput: AsyncInputSchema.optional(),
  phase: z.enum(['commentary', 'final_answer']).nullable(),
  parts: z.array(z.union([ProseSchema, ActivitySchema])),
  createdAt: z.number().int().nullable(),
});
export type IHistoryItem = z.infer<typeof HistoryItemSchema>;

// the image formats HQ recognizes by their first bytes
export const ItemImageMediaTypeSchema = z.enum([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
export type IItemImageMediaType = z.infer<typeof ItemImageMediaTypeSchema>;

/*
 * What a developer inspects in one item, beyond its display text. Each part is null, or empty,
 * when the item has none, and a field the provider doesn't record is null. Output and results
 * keep their last 65,536 UTF-16 code units, with the start-cut flag set when they lost their
 * start. `images` lists every image the item holds or names, in order, by its index, with its
 * format and size when the item holds the image itself.
 */
export const ItemDetailSchema = z.object({
  item: HistoryItemSchema,
  blockIndex: BlockIndexSchema.optional(),
  command: z
    .object({
      command: z.string().nullable(),
      output: z.string().max(MAX_ITEM_TEXT_LENGTH).nullable(),
      isOutputStartCut: z.boolean(),
      exitCode: z.number().int().nullable(),
      durationMs: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
  tool: z
    .object({
      server: z.string().nullable(),
      name: z.string().nullable(),
      input: z.string().nullable(),
      result: z.string().max(MAX_ITEM_TEXT_LENGTH).nullable(),
      isResultStartCut: z.boolean(),
    })
    .nullable(),
  files: z.array(HistoryFileSchema.extend({ diff: z.string() })).max(MAX_PAGE_SIZE),
  images: z
    .array(
      z.object({
        index: z
          .number()
          .int()
          .min(0)
          .max(MAX_ITEM_IMAGES - 1),
        mediaType: ItemImageMediaTypeSchema.nullable(),
        byteCount: z.number().int().nonnegative().nullable(),
      }),
    )
    .max(MAX_ITEM_IMAGES),
});
export type IItemDetail = z.infer<typeof ItemDetailSchema>;

// an image's bytes in base64, recognized by its first bytes and at most 4 MiB
export const ItemImageSchema = z.object({
  mediaType: ItemImageMediaTypeSchema,
  data: z
    .string()
    .max(Math.ceil(MAX_ITEM_IMAGE_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
});
export type IItemImage = z.infer<typeof ItemImageSchema>;

/*
 * An active agent message reports writing by identity, with empty text and no prose parts.
 * A finished message replaces it once. Questions remain available in asyncInput.
 */
export const LiveItemsSchema = z.object({
  revision: z.number().int().nonnegative(),
  unchanged: z.boolean(),
  data: z
    .array(
      HistoryItemSchema.extend({ state: z.enum(['active', 'awaiting-flush']) }).refine(
        (item) =>
          item.state !== 'active' ||
          (item.kind !== 'agent-message' && item.nativeType !== 'assistant') ||
          (item.text === '' &&
            !item.isTruncated &&
            item.parts.every((part) => part.kind !== 'text')),
      ),
    )
    .max(128),
  hasGap: z.boolean(),
  // the commands the session runs in the background, as its provider last reported, 0 for none
  backgroundCommands: z.number().int().nonnegative(),
});

// exact native credit observations; balances have no assumed currency or arithmetic semantics
export const UsageCreditsSchema = z.object({
  bucket: z.string().max(256),
  hasCredits: z.boolean(),
  isUnlimited: z.boolean(),
  balance: z.string().max(256).nullable(),
});
export type IUsageCredits = z.infer<typeof UsageCreditsSchema>;

// availability is independent of the provider's potentially capped reset-credit detail list
export const UsageResetCreditsSchema = z.object({
  availableCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type IUsageResetCredits = z.infer<typeof UsageResetCreditsSchema>;

// native model/surface scope identifies independent account meters
export const UsageWindowScopeSchema = z.object({
  model: z
    .object({ id: z.string().max(256).nullable(), displayName: z.string().max(256) })
    .nullable(),
  surface: z.string().max(256).nullable(),
});
export type IUsageWindowScope = z.infer<typeof UsageWindowScopeSchema>;

export const UsageWindowSchema = z.object({
  id: z.string(),
  bucket: z.string(),
  label: z.string().nullable(),
  window: z.enum(['primary', 'secondary']),
  usedPercent: z.number().finite().min(0),
  remainingPercent: z.number().min(0).max(100),
  durationMinutes: z.number().int().positive().nullable(),
  resetsAt: z.number().int().nullable(),
  period: z.enum(['five-hour', 'seven-day', 'other']).optional(),
  nativeKind: z.string().max(256).nullable().optional(),
  group: z.string().max(256).nullable().optional(),
  scope: UsageWindowScopeSchema.nullable().optional(),
});
export const UsageSnapshotSchema = z.object({
  provider: ProviderIdSchema,
  state: z.enum(['available', 'exhausted', 'stale', 'unavailable']),
  source: z.literal('native'),
  observedAt: z.number().int().nullable(),
  ordinaryUsageAllowed: z.boolean().nullable(),
  windows: z.array(UsageWindowSchema).max(MAX_PAGE_SIZE),
  credits: z.array(UsageCreditsSchema).max(MAX_PAGE_SIZE).nullable().optional(),
  resetCredits: UsageResetCreditsSchema.nullable().optional(),
});
export type IUsageSnapshot = z.infer<typeof UsageSnapshotSchema>;

export const RuntimeStatusSchema = z.object({
  runtimeEpoch: z.uuid(),
  pid: z.number().int().positive(),
  startedAt: z.number().int(),
  store: z.enum(['ready', 'unavailable']),
  providers: z.array(ProviderStatusSchema).max(ProviderIdSchema.options.length),
});
export type IRuntimeStatus = z.infer<typeof RuntimeStatusSchema>;
const PageResultFields = { nextCursor: CursorSchema.nullable(), source: z.literal('native') };
export const HqResponseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session-evidence'), result: EvidencePageSchema }),
  z.object({ kind: z.literal('configuration'), result: SessionConfigurationSchema }),
  z.object({ kind: z.literal('models'), result: ProviderModelPageSchema }),
  z.object({ kind: z.literal('status'), result: RuntimeStatusSchema }),
  z.object({ kind: z.literal('capabilities'), result: ProviderCapabilitiesSchema }),
  z.object({
    kind: z.literal('stop'),
    result: z.object({ accepted: z.literal(true), runtimeEpoch: z.uuid() }),
  }),
  z.object({ kind: z.literal('threads'), result: ThreadsPageSchema }),
  z.object({ kind: z.literal('thread'), result: ThreadSummarySchema }),
  z.object({
    kind: z.literal('items'),
    result: z.object({
      data: z.array(HistoryItemSchema).max(MAX_PAGE_SIZE),
      ...PageResultFields,
      history: z.literal('persisted'),
    }),
  }),
  // null for an unknown or hidden item, or one in another turn
  z.object({ kind: z.literal('item-detail'), result: ItemDetailSchema.nullable() }),
  z.object({ kind: z.literal('item-image'), result: ItemImageSchema }),
  z.object({ kind: z.literal('usage'), result: UsageSnapshotSchema }),
  z.object({ kind: z.literal('skills'), result: SkillPageSchema }),
  z.object({ kind: z.literal('action'), result: ActionReceiptSchema }),
  z.object({ kind: z.literal('receipt'), result: ActionReceiptSchema.nullable() }),
  z.object({ kind: z.literal('action-wait'), result: ActionWaitSchema }),
  z.object({
    kind: z.literal('managed-threads'),
    result: z.object({
      data: z.array(ManagedThreadSchema).max(MAX_PAGE_SIZE),
      nextCursor: CursorSchema.nullable(),
    }),
  }),
  z.object({ kind: z.literal('managed-thread'), result: ManagedThreadSchema.nullable() }),
  z.object({
    kind: z.literal('suggest-thread-name'),
    result: z.object({ name: ManagedThreadSchema.shape.name }),
  }),
  z.object({
    kind: z.literal('actions'),
    result: z.object({
      data: z.array(ActionSummarySchema).max(MAX_PAGE_SIZE),
      nextCursor: CursorSchema.nullable(),
    }),
  }),
  z.object({
    kind: z.literal('approvals'),
    result: z.object({
      data: z.array(NativeApprovalSchema).max(MAX_PAGE_SIZE),
      nextCursor: CursorSchema.nullable(),
    }),
  }),
  z.object({ kind: z.literal('live-items'), result: LiveItemsSchema }),
  z.object({ kind: z.literal('session-states'), result: SessionTransitionPageSchema }),
  z.object({ kind: z.literal('active-sessions'), result: ActiveSessionsSchema }),
  z.object({
    kind: z.literal('observation-pace'),
    result: z.object({ pace: ObservationPaceSchema }),
  }),
  z.object({ kind: z.literal('locks'), result: LocksSchema }),
]);
export type IHqResponse = z.infer<typeof HqResponseSchema>;
// the response to a command of one kind, which always carries that kind
export type IHqResponseOf<TKind extends IHqRequest['kind']> = Extract<IHqResponse, { kind: TKind }>;

export const ErrorKindSchema = z.enum(
  Object.keys(PUBLIC_ERROR_MESSAGES) as [
    keyof typeof PUBLIC_ERROR_MESSAGES,
    ...(keyof typeof PUBLIC_ERROR_MESSAGES)[],
  ],
);
export type IErrorKind = z.infer<typeof ErrorKindSchema>;
export const IpcRequestSchema = z.strictObject({
  id: z.uuid(),
  runtimeEpoch: z.uuid(),
  command: HqRequestSchema,
});
export const IpcResponseSchema = z.discriminatedUnion('success', [
  z.object({
    id: z.uuid(),
    success: z.literal(true),
    response: HqResponseSchema,
  }),
  z.object({
    id: z.uuid(),
    success: z.literal(false),
    error: z.object({ kind: ErrorKindSchema, message: z.string() }),
  }),
]);
export type IIpcResponse = z.infer<typeof IpcResponseSchema>;
