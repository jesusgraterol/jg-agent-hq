import { z } from 'zod';

import {
  UsageSnapshotSchema,
  UsageCreditsSchema,
  ThreadSummarySchema,
  HistoryItemSchema,
  AsyncQuestionSchema,
  AsyncInputSchema,
  MAX_ITEM_IMAGES,
  MAX_ITEM_TEXT_LENGTH,
  type IActivity,
  type IHistoryFile,
  type IHistoryItem,
  type IAsyncInput,
  type IItemDetail,
  type IThreadSummary,
  type IUsageSnapshot,
  type INativeLineage,
  type ISessionState,
} from '../../contracts/index.js';

import {
  countLines,
  describeBase64Image,
  keepTextEnd,
  toActivity,
  textPrefix,
  toWholeFileDiff,
} from '../../sessions/index.js';
import { nativeProvenance } from '../../sessions/evidence/index.js';

import {
  TurnSummarySchema,
  type INativeItem,
  type INativeThread,
  type INativeThreadStatus,
  type INativeTurn,
  type INativeUsage,
  type ITurnSummary,
} from './types.js';
import { KNOWN_NATIVE_STATES } from './constants.js';
import { parseNative } from './validations.js';
import { toTurnError } from './turn-error/index.js';

/** Preserves exact native tree identities independently of managed-agent relationships. */
export const toNativeLineage = (thread: INativeThread): INativeLineage => ({
  sessionId: thread.sessionId ?? null,
  parentThreadId: thread.parentThreadId ?? null,
  forkedFromId: thread.forkedFromId ?? null,
});

/**
 * Maps a native thread status to the shared session state; an active thread can wait on the
 * operator, and a status newer than this adapter knows is unknown.
 */
export const toSessionState = (status: INativeThreadStatus): ISessionState =>
  status.type === 'active'
    ? status.activeFlags?.some(
        (flag) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput',
      )
      ? 'waiting'
      : 'running'
    : status.type === 'idle'
      ? 'idle'
      : status.type === 'notLoaded'
        ? 'closed'
        : status.type === 'systemError'
          ? 'failed'
          : 'unknown';

/** @returns The native state a session status names, or `unknown` for one newer than this adapter knows. */
export const toNativeState = (
  status: INativeThreadStatus,
): (typeof KNOWN_NATIVE_STATES)[number] | 'unknown' =>
  KNOWN_NATIVE_STATES.find((state) => state === status.type) ?? 'unknown';

/**
 * Converts native seconds to the public millisecond-based metadata contract.
 * @throws
 * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
 */
export const toThreadSummary = (thread: INativeThread): IThreadSummary =>
  parseNative(ThreadSummarySchema, {
    provider: 'codex',
    nativeId: thread.id,
    nativeLineage: toNativeLineage(thread),
    workspaceRoot: thread.cwd,
    name: thread.name ?? null,
    createdAt: thread.createdAt * 1000,
    updatedAt: thread.updatedAt * 1000,
    nativeState: toNativeState(thread.status),
    state: toSessionState(thread.status),
    ownership: 'external',
    managedId: null,
    historyState: 'available',
    terminal: null,
    backgroundCommands: 0,
    continuedIn: null,
  });

/**
 * Returns turn metadata without hydrating its potentially growing item collection.
 * @throws
 * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
 */
export const toTurnSummary = (turn: INativeTurn): ITurnSummary =>
  parseNative(TurnSummarySchema, {
    nativeId: turn.id,
    state: turn.status,
    startedAt: turn.startedAt == null ? null : turn.startedAt * 1000,
    completedAt: turn.completedAt == null ? null : turn.completedAt * 1000,
    ...(turn.status === 'failed' && turn.error ? { error: toTurnError(turn.error, false) } : {}),
  });

const TextPartsSchema = z.object({
  content: z
    .array(
      z.union([
        z.object({ type: z.literal('text'), text: z.string() }),
        z.object({ type: z.string().refine((type) => type !== 'text') }),
      ]),
    )
    .max(128),
});
const MessageSchema = z.object({ text: z.string(), phase: z.string().nullish() });

// Codex serializes absent suggested choices as null; the public contract omits them.
const NativeAsyncQuestionSchema = AsyncQuestionSchema.extend({
  options: AsyncQuestionSchema.shape.options.nullable(),
}).transform(({ options, ...question }) => (options == null ? question : { ...question, options }));

/** Normalizes async question bundles and leaves informational notices as transcript messages. */
const toAsyncInput = (item: INativeItem['item']): IAsyncInput | undefined => {
  if (item.type !== 'agentMessage' || item.delivery !== 'async' || item.questions == null)
    return undefined;
  const questions = z.array(NativeAsyncQuestionSchema).min(1).max(32).safeParse(item.questions);
  if (!questions.success) return { delivery: 'async', state: 'unavailable', reason: 'invalid' };
  const input = AsyncInputSchema.safeParse({
    delivery: 'async',
    state: 'available',
    questions: questions.data,
  });
  return input.success
    ? input.data
    : { delivery: 'async', state: 'unavailable', reason: 'too-large' };
};
const WebSearchSchema = z.object({ query: z.string() });
const StatusSchema = z.object({
  status: z.string(),
  durationMs: z.number().int().nonnegative().nullish(),
});
const ActionSchema = z.object({
  type: z.string(),
  name: z.string().nullish(),
  path: z.string().max(4096).nullish(),
});
const TitleSchema = z.object({ title: z.string().trim().min(1).max(256) });
const CommandSchema = z.object({
  command: z.string(),
  commandActions: z.array(ActionSchema).nullish().catch(undefined),
  aggregatedOutput: z.string().nullable().optional(),
});
const ChangesSchema = z.object({
  changes: z
    .array(
      z.object({
        path: z.string().min(1).max(4096),
        kind: z.object({ type: z.string() }),
        diff: z.string(),
      }),
    )
    .max(128),
});
const ToolSchema = z.object({
  tool: z.string(),
  title: z.string().trim().min(1).max(256).nullish().catch(undefined),
  server: z.string().optional(),
  status: z.string(),
  arguments: z.unknown(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  contentItems: z.unknown().optional(),
});

/** Counts one change's lines; an added or deleted file without hunks is its whole content. */
const toHistoryFile = (change: z.infer<typeof ChangesSchema>['changes'][number]): IHistoryFile => {
  const lines = change.diff.split('\n');
  const hunk = lines.findIndex((line) => line.startsWith('@@'));
  if (hunk === -1)
    return {
      path: change.path,
      added: change.kind.type === 'add' ? countLines(change.diff) : 0,
      removed: change.kind.type === 'delete' ? countLines(change.diff) : 0,
    };
  const body = lines.slice(hunk);
  return {
    path: change.path,
    added: body.filter((line) => line.startsWith('+') && !line.startsWith('+++')).length,
    removed: body.filter((line) => line.startsWith('-') && !line.startsWith('---')).length,
  };
};

/** Unwraps one quoted POSIX shell script. Leave interpolation and extra arguments alone. */
const displayCommand = (raw: string): string => {
  const wrapped =
    /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh) -l?c (?:'((?:[^']|'\\'')*)'|"([^"$`\\]*)")$/.exec(raw);
  const script = wrapped ? (wrapped[1]?.replaceAll("'\\''", "'") ?? wrapped[2]!) : raw;
  // remove a single directory prefix only when what follows is a simple command
  const cd = /^cd (?:-- )?(?:[./\w~-]+|'[^'\n]+'|"[^"\\$`\n]+") && ([^;&|\n]+)$/.exec(script);
  return cd?.[1] ?? script;
};

/** Uses action metadata only when a single action describes the entire command. */
const commandLabel = (
  command: z.infer<typeof CommandSchema>,
): Pick<IActivity, 'kind' | 'label' | 'command' | 'path'> => {
  const display = displayCommand(command.command);
  const action = command.commandActions?.length === 1 ? command.commandActions[0] : undefined;
  const path = action?.path ?? null;
  if (action?.type === 'read' && (action.name || path))
    return { kind: 'read', label: 'Read ' + (action.name || path), command: display, path };
  if (action?.type === 'listFiles')
    return { kind: 'read', label: path ? 'List ' + path : 'List files', command: display, path };
  if (action?.type === 'search')
    return {
      kind: 'search',
      label: path ? 'Search ' + path : 'Search files',
      command: display,
      path,
    };
  return { kind: 'command', label: 'Run command', command: display, path: null };
};

/**
 * Shares one projection across history and live reads. Only session evidence needs a full text
 * representation of the record, including tool bodies.
 * @returns The item, or null for private reasoning.
 * @throws
 * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
 */
export const toHistoryItem = (
  { turnId, item, startedAtMs, completedAtMs }: INativeItem,
  fullBody = false,
  isStarting = false,
): IHistoryItem | null => {
  let kind: IHistoryItem['kind'] = 'unsupported';
  let text = '';
  let phase: IHistoryItem['phase'] = null;
  let inputText: string | null = null;
  const startedAt = startedAtMs ?? item.startedAtMs ?? null;
  const completedAt = completedAtMs ?? item.completedAtMs ?? null;
  const parts: IActivity[] = [];
  const step = (
    fields: Pick<IActivity, 'kind' | 'label'> &
      Partial<Pick<IActivity, 'command' | 'path' | 'preview' | 'files'>>,
  ) => {
    const native =
      item.type === 'webSearch' || item.type === 'imageView'
        ? null
        : parseNative(StatusSchema, item);
    const outcome =
      native?.status === 'completed'
        ? 'succeeded'
        : native?.status === 'failed' || native?.status === 'declined'
          ? 'failed'
          : null;
    parts.push(
      toActivity({
        role: 'step',
        blockIndex: 0,
        startedAt,
        durationMs:
          native?.durationMs ??
          (startedAt !== null && completedAt !== null && completedAt >= startedAt
            ? completedAt - startedAt
            : null),
        status: isStarting || native?.status === 'inProgress' ? 'running' : 'completed',
        outcome,
        ...fields,
      }),
    );
  };
  switch (item.type) {
    case 'reasoning':
      return null;
    case 'userMessage': {
      kind = 'user-message';
      const { content } = parseNative(TextPartsSchema, item);
      text = content.map((part) => ('text' in part ? part.text : `[${part.type}]`)).join('\n');
      const [first] = content;
      inputText = first && 'text' in first ? first.text : null;
      break;
    }
    case 'agentMessage': {
      kind = 'agent-message';
      const message = parseNative(MessageSchema, item);
      text = message.text;
      if (message.phase === 'commentary' || message.phase === 'final_answer') phase = message.phase;
      break;
    }
    case 'contextCompaction':
      // Codex records no summary of what it compacted
      kind = 'notice';
      break;
    case 'commandExecution': {
      kind = 'command';
      const command = parseNative(CommandSchema, item);

      step({ ...commandLabel(command), preview: command.aggregatedOutput ?? '' });
      if (fullBody) text = `${command.command}\n${command.aggregatedOutput ?? ''}`;
      break;
    }
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      kind = 'tool';
      const tool = parseNative(ToolSchema, item);
      const name = tool.server ? tool.server + '/' + tool.tool : tool.tool;
      const result = tool.result ?? tool.contentItems ?? tool.error;
      const body = result == null ? '' : JSON.stringify(result);
      step({
        kind: 'tool',
        label: tool.title ?? TitleSchema.safeParse(tool.arguments).data?.title ?? name,
        preview: body,
      });
      if (fullBody)
        text = `${name} (${tool.status})\n${JSON.stringify(tool.arguments)}\n${body || 'null'}`;
      break;
    }
    case 'webSearch': {
      kind = 'tool';
      const { query } = parseNative(WebSearchSchema, item);
      step({ kind: 'search', label: 'Search the web', preview: query });
      if (fullBody) text = query;
      break;
    }
    case 'imageView': {
      kind = 'tool';
      const { path } = parseNative(z.object({ path: z.string() }), item);
      step({
        kind: 'read',
        label: 'View image',
        path: path.length <= 4096 ? path : null,
        preview: path,
      });
      if (fullBody) text = path;
      break;
    }
    case 'fileChange': {
      kind = 'file-change';
      const { changes } = parseNative(ChangesSchema, item);
      const files = changes.map(toHistoryFile);
      step({
        kind: 'edit',
        label: files.length === 1 ? 'Edit ' + files[0]!.path : 'Edit files',
        files,
        path: files.length === 1 ? files[0]!.path : null,
        preview: changes[0]?.diff ?? '',
      });
      if (fullBody) text = changes.map((change) => `${change.path}\n${change.diff}`).join('\n');
      break;
    }
  }
  const body = fullBody ? text : textPrefix(text, MAX_ITEM_TEXT_LENGTH);
  const asyncInput = toAsyncInput(item);
  return parseNative(HistoryItemSchema, {
    nativeId: item.id,
    turnId,
    nativeType: item.type,
    kind,
    provenance: nativeProvenance(
      kind,
      kind === 'user-message' && typeof item.clientId === 'string' ? item.clientId : null,
      inputText,
    ),
    text: body,
    isTruncated: body.length < text.length,
    ...(asyncInput ? { asyncInput } : {}),
    phase,
    parts,
    createdAt:
      item.type === 'userMessage' ? (startedAt ?? completedAt) : (completedAt ?? startedAt),
  });
};

// the fields a detail reads beyond what history presents
const CommandDetailSchema = CommandSchema.extend({
  exitCode: z.number().int().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
});
const DynamicToolSchema = ToolSchema.extend({ namespace: z.string().nullable().optional() });
const UserImagesSchema = z.object({
  content: z
    .array(
      z
        .object({ type: z.string(), url: z.string().optional(), path: z.string().optional() })
        .catchall(z.unknown()),
    )
    .max(128),
});
const BASE64_DATA_URL = /^data:[^,]*;base64,/;

/** Presents one change's diff; an added or deleted file without hunks is its whole content. */
const toChangeDiff = (change: z.infer<typeof ChangesSchema>['changes'][number]): string => {
  if (change.diff.split('\n').some((line) => line.startsWith('@@'))) return change.diff;
  if (change.kind.type === 'add') return toWholeFileDiff(change.diff, '+');
  if (change.kind.type === 'delete') return toWholeFileDiff(change.diff, '-');
  return change.diff;
};

/** Presents a tool call with its input and result as JSON text, the result keeping its end. */
const toToolDetail = (
  server: string | null,
  name: string,
  input: unknown,
  result: unknown,
): IItemDetail['tool'] => {
  const kept = result === undefined || result === null ? null : keepTextEnd(JSON.stringify(result));
  return {
    server,
    name,
    input: JSON.stringify(input ?? null),
    result: kept?.text ?? null,
    isResultStartCut: kept?.isStartCut ?? false,
  };
};

/**
 * Lists the images a native item holds or names, in order: an image view's file, and a user
 * message's attached files and images, an image it holds as a data URL described by its data.
 * @returns At most 64 sources: a file's path, base64 data, or a URL HQ never fetches.
 * @throws
 * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
 */
export const toImageSources = ({
  item,
}: Pick<INativeItem, 'item'>): (
  | { kind: 'path'; path: string }
  | { kind: 'data'; data: string }
  | { kind: 'url' }
)[] => {
  if (item.type === 'imageView')
    return [{ kind: 'path', path: parseNative(z.object({ path: z.string() }), item).path }];
  if (item.type !== 'userMessage') return [];
  return parseNative(UserImagesSchema, item)
    .content.filter((part) => part.type === 'image' || part.type === 'localImage')
    .slice(0, MAX_ITEM_IMAGES)
    .map((part) => {
      if (part.type === 'localImage' && part.path !== undefined)
        return { kind: 'path', path: part.path };
      if (part.type === 'image' && part.url !== undefined && BASE64_DATA_URL.test(part.url))
        return { kind: 'data', data: part.url.slice(part.url.indexOf(',') + 1) };
      return { kind: 'url' };
    });
};

/**
 * Reads what a developer inspects in one native item beyond its display text: a command with its
 * output, exit code and duration, a tool call, a file change's diffs, or the images it names.
 * @returns The detail's parts; the item itself comes from `toHistoryItem`.
 * @throws
 * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
 */
export const toItemDetail = (
  { item }: INativeItem,
  blockIndex?: number,
): Omit<IItemDetail, 'item'> => {
  const detail: Omit<IItemDetail, 'item'> = {
    ...(blockIndex === undefined ? {} : { blockIndex }),
    command: null,
    tool: null,
    files: [],
    images: [],
  };
  switch (item.type) {
    case 'commandExecution': {
      const command = parseNative(CommandDetailSchema, item);
      const output =
        command.aggregatedOutput == null ? null : keepTextEnd(command.aggregatedOutput);
      detail.command = {
        command: command.command,
        output: output?.text ?? null,
        isOutputStartCut: output?.isStartCut ?? false,
        exitCode: command.exitCode ?? null,
        durationMs: command.durationMs ?? null,
      };
      break;
    }
    case 'mcpToolCall': {
      const tool = parseNative(ToolSchema, item);
      detail.tool = toToolDetail(
        tool.server ?? null,
        tool.tool,
        tool.arguments,
        tool.result ?? tool.error,
      );
      break;
    }
    case 'dynamicToolCall': {
      const tool = parseNative(DynamicToolSchema, item);
      detail.tool = toToolDetail(
        tool.namespace ?? null,
        tool.tool,
        tool.arguments,
        tool.contentItems,
      );
      break;
    }
    case 'webSearch':
      detail.tool = toToolDetail(null, item.type, parseNative(WebSearchSchema, item), undefined);
      break;
    case 'fileChange':
      detail.files = parseNative(ChangesSchema, item).changes.map((change) => ({
        ...toHistoryFile(change),
        diff: toChangeDiff(change),
      }));
      break;
  }
  detail.images = toImageSources({ item }).map((source, index) => ({
    index,
    ...(source.kind === 'data'
      ? describeBase64Image(source.data)
      : { mediaType: null, byteCount: null }),
  }));
  return detail;
};

/**
 * Preserves actual bucket/window identities and reset boundaries without inventing missing data.
 * @throws
 * - JG_AGENT_HQ_CODEX_FAILED: The Codex integration failed
 */
export const toUsageSnapshot = (usage: INativeUsage, observedAt: number): IUsageSnapshot => {
  const nativeBuckets = usage.rateLimitsByLimitId;
  const buckets =
    nativeBuckets && Object.keys(nativeBuckets).length > 0
      ? nativeBuckets
      : usage.rateLimits
        ? { [usage.rateLimits.limitId ?? 'single']: usage.rateLimits }
        : {};
  const windows: IUsageSnapshot['windows'] = [];
  const credits: NonNullable<IUsageSnapshot['credits']> = [];
  for (const [bucketId, bucket] of Object.entries(buckets)) {
    if (bucket.credits) {
      const observed = UsageCreditsSchema.safeParse({
        bucket: bucketId,
        hasCredits: bucket.credits.hasCredits,
        isUnlimited: bucket.credits.unlimited,
        balance: bucket.credits.balance,
      });
      if (observed.success) credits.push(observed.data);
    }
    for (const window of ['primary', 'secondary'] as const) {
      const entry = bucket[window];
      if (entry)
        windows.push({
          id: `${bucketId}:${window}`,
          bucket: bucketId,
          label: bucket.limitName ?? null,
          window,
          usedPercent: entry.usedPercent,
          remainingPercent: Math.max(0, 100 - entry.usedPercent),
          durationMinutes: entry.windowDurationMins ?? null,
          resetsAt: entry.resetsAt == null ? null : entry.resetsAt * 1000,
          period:
            entry.windowDurationMins === 300
              ? 'five-hour'
              : entry.windowDurationMins === 10080
                ? 'seven-day'
                : 'other',
          nativeKind: null,
          group: null,
          scope: null,
        });
    }
  }
  const reached = Object.values(buckets).some((bucket) => bucket.rateLimitReachedType != null);
  const state =
    windows.length === 0
      ? 'unavailable'
      : usage.ordinaryUsageAllowed === false || reached
        ? 'exhausted'
        : 'available';
  return parseNative(UsageSnapshotSchema, {
    provider: 'codex',
    state,
    source: 'native',
    observedAt,
    ordinaryUsageAllowed: usage.ordinaryUsageAllowed ?? null,
    windows,
    credits: credits.length > 0 ? credits : null,
    resetCredits: usage.rateLimitResetCredits ?? null,
  });
};
