import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { Exception, extractMessage, hasErrorCode } from 'jg-exception';
import { isPathWithin } from 'jg-fs';
import { z } from 'zod';

import {
  ActivitySchema,
  MAX_ITEM_IMAGES,
  MAX_ITEM_TEXT_LENGTH,
  type IActivity,
  type IHistoryItem,
  type IItemDetail,
} from '../../../contracts/index.js';
import {
  countLines,
  describeBase64Image,
  keepTextEnd,
  limitItemText,
  toActivity,
  toWholeFileDiff,
} from '../../../sessions/index.js';
import { nativeProvenance } from '../../../sessions/evidence/index.js';
import { HQ_ERRORS } from '../../../errors/index.js';

import {
  FilePatchSchema,
  QueuedPromptSchema,
  ToolInputSchema,
  type IFilePatch,
  type IRecord,
} from './types.js';

const EXCLUDED = new Set(['_archive', '_archives', '_backup', '_backups']);

const hasExcludedSegment = (path: string): boolean =>
  path.split(sep).some((part) => EXCLUDED.has(part));

/**
 * Resolves only the verified native project layout, without following directory links.
 * @returns The exact native project directory; no recursive discovery is used.
 * @throws
 * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
 */
export const projectDirectory = (workspaceRoot: string): string => {
  const root = resolve(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'));
  if ([...root.split(sep), ...workspaceRoot.split(sep)].some((part) => EXCLUDED.has(part)))
    throw HQ_ERRORS.create('claudeHistoryUnavailable', {
      data: { kind: 'agent-unavailable' },
    });
  // longer native project keys use another format; this reader does not guess that format
  const key = workspaceRoot.replace(/[^a-zA-Z0-9]/g, '-');
  if (key.length > 200)
    throw HQ_ERRORS.create('claudeHistoryUnavailable', {
      data: { kind: 'agent-unavailable' },
    });
  const directory = join(root, 'projects', key);
  for (const path of [root, join(root, 'projects'), directory]) {
    const entry = lstatSync(path);
    if (!entry.isDirectory() || entry.isSymbolicLink() || realpathSync(path) !== path)
      throw HQ_ERRORS.create('claudeHistoryUnavailable', {
        data: { kind: 'agent-unavailable' },
      });
  }
  if (!isPathWithin(root, directory))
    throw HQ_ERRORS.create('claudeHistoryUnavailable', {
      data: { kind: 'agent-unavailable' },
    });
  return directory;
};

/**
 * Names the record a record follows in its conversation: its parent, or, for the boundary a
 * compaction writes, which starts a new chain with no parent, the record before the compaction,
 * so the history reads on past it.
 * @param record The record.
 * @returns The record it follows, or null for the conversation's first.
 * @example
 * const parent = readClaudeParentUuid({ type: 'system', subtype: 'compact_boundary', parentUuid: null, logicalParentUuid: 'a1' });
 * // => 'a1'
 */
export const readClaudeParentUuid = (record: IRecord): string | null =>
  record.parentUuid ??
  (record.type === 'system' && record.subtype === 'compact_boundary'
    ? (record.logicalParentUuid ?? null)
    : null);

/**
 * Verifies a native cwd within its selected workspace, including removed subdirectories.
 * @returns Whether existing path ancestors remain inside the workspace without excluded segments.
 */
export const isClaudeWorkspaceCwd = (cwd: string | undefined, workspaceRoot: string): boolean => {
  if (cwd === workspaceRoot) return true;
  if (
    !cwd ||
    cwd.length > 4096 ||
    !isAbsolute(cwd) ||
    resolve(cwd) !== cwd ||
    hasExcludedSegment(cwd)
  )
    return false;
  if (!isPathWithin(workspaceRoot, cwd)) return false;
  let ancestor = cwd;
  while (ancestor !== workspaceRoot) {
    try {
      const canonical = realpathSync(ancestor);
      if (hasExcludedSegment(canonical)) return false;
      return isPathWithin(workspaceRoot, canonical);
    } catch (cause) {
      if (!hasErrorCode(cause, 'ENOENT') && !hasErrorCode(cause, 'ENOTDIR')) throw cause;
      ancestor = dirname(ancestor);
    }
  }
  return true;
};

/**
 * Verifies the native cwd one of a session's records names, inside its workspace or not, such as
 * a sibling task worktree the session moved into.
 * @returns Whether it is an absolute, normalized path whose segments, and those of its nearest
 * existing ancestor's real path, name no excluded folder.
 */
export const isClaudeRecordCwd = (cwd: string | undefined, workspaceRoot: string): boolean => {
  if (cwd === workspaceRoot) return true;
  if (!cwd || cwd.length > 4096 || !isAbsolute(cwd) || resolve(cwd) !== cwd) return false;
  if (hasExcludedSegment(cwd)) return false;
  // the filesystem root always resolves, so the walk ends there at the latest
  for (let ancestor = cwd; ; ancestor = dirname(ancestor)) {
    try {
      return !hasExcludedSegment(realpathSync(ancestor));
    } catch (cause) {
      if (!hasErrorCode(cause, 'ENOENT') && !hasErrorCode(cause, 'ENOTDIR')) throw cause;
    }
  }
};

/**
 * Opens only one direct native UUID transcript, refusing links and traversal.
 * @returns The descriptor, which its caller must close.
 * @throws
 * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
 */
export const openTranscript = (directory: string, nativeId: string): number => {
  if (!z.uuid().safeParse(nativeId).success)
    throw HQ_ERRORS.create('claudeHistoryUnavailable', {
      data: { kind: 'agent-unavailable' },
    });
  return openSync(join(directory, `${nativeId}.jsonl`), constants.O_RDONLY | constants.O_NOFOLLOW);
};

/**
 * Deletes the files Claude Code keeps for one session in a workspace's project directory: its
 * transcript and the folder beside it that holds its subagents and saved tool results. A link at
 * either path is removed without following it, and a path that doesn't exist is already gone, as
 * is every file of a workspace without a project directory.
 * @param workspaceRoot The canonical workspace the session ran in.
 * @param nativeId The session's ID, a UUID, which names both paths.
 * @returns A promise that resolves once neither path exists.
 * @throws
 * - JG_AGENT_HQ_REQUEST_INVALID: The HQ request is invalid
 * - JG_AGENT_HQ_PROVIDER_FAILED: The HQ provider integration failed
 */
export const deleteTranscript = async (workspaceRoot: string, nativeId: string): Promise<void> => {
  if (!z.uuid().safeParse(nativeId).success)
    throw HQ_ERRORS.create('requestInvalid', { data: { kind: 'invalid-request' } });
  try {
    let directory: string;
    try {
      directory = projectDirectory(workspaceRoot);
    } catch (cause) {
      if (hasErrorCode(cause, 'ENOENT')) return;
      throw cause;
    }
    for (const path of [join(directory, `${nativeId}.jsonl`), join(directory, nativeId)]) {
      let entry;
      try {
        entry = await lstat(path);
      } catch (cause) {
        if (hasErrorCode(cause, 'ENOENT')) continue;
        throw cause;
      }
      await rm(path, { recursive: entry.isDirectory() });
    }
  } catch (cause) {
    throw new Exception(`The HQ provider integration failed: ${extractMessage(cause)}`, {
      code: 'JG_AGENT_HQ_PROVIDER_FAILED',
      data: { kind: 'agent-unavailable' },
      cause,
    });
  }
};

// the bytes at a transcript's end that a `continued-in` record is looked for in
const CONTINUED_TAIL_BYTES = 65_536;

// the record Claude Code writes at a transcript's end when it moves the chat into a new session
const ContinuedInSchema = z.object({
  type: z.literal('continued-in'),
  continuedInSessionId: z.uuid(),
});

/**
 * Reads the session a Claude session's chat continues in: the one the last `continued-in` record
 * in its transcript's final 65,536 bytes names, when no message follows that record and the named
 * session's transcript is in the same project directory. A session resumed after the move wrote
 * messages after it, so it continues in none.
 * @param directory The Claude project directory that holds the transcript.
 * @param nativeId The session's ID.
 * @returns The continuing session's ID, or null, including when a transcript can't be read.
 */
export const readContinuedIn = (directory: string, nativeId: string): string | null => {
  let fd: number;
  try {
    fd = openTranscript(directory, nativeId);
  } catch {
    return null;
  }
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - CONTINUED_TAIL_BYTES);
    const tail = Buffer.alloc(size - start);
    readSync(fd, tail, 0, tail.length, start);
    // a tail that starts inside a line leaves that partial line out
    const lines = tail.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    let continuedIn: string | null = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const moved = ContinuedInSchema.safeParse(record);
      if (moved.success) continuedIn = moved.data.continuedInSessionId;
      else if (z.object({ type: z.enum(['user', 'assistant']) }).safeParse(record).success)
        continuedIn = null;
    }
    if (continuedIn === null) return null;
    const entry = lstatSync(join(directory, `${continuedIn}.jsonl`), { throwIfNoEntry: false });
    return entry?.isFile() ? continuedIn : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
};

const BlockSchema = z.object({
  type: z.string(),
  id: z.string().min(1).max(4096).optional(),
  text: z.string().optional(),
  content: z.unknown().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
  tool_use_id: z.string().min(1).max(4096).optional(),
  is_error: z.boolean().optional(),
  source: z.unknown().optional(),
});
type IBlock = z.infer<typeof BlockSchema>;
type IPresentation = Pick<IHistoryItem, 'nativeType' | 'kind' | 'text' | 'parts'>;

const UNSUPPORTED = '[Unsupported native content]';
// the wrappers Claude Code writes around what it shows outside a model message
const LOCAL_OUTPUT = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/;
const SHELL_INPUT = /^<bash-input>([\s\S]*)<\/bash-input>$/;
const SHELL_OUTPUT = /^<bash-stdout>([\s\S]*)<\/bash-stdout><bash-stderr>([\s\S]*)<\/bash-stderr>$/;
const COMMAND = /^<command-(?:message|name)>/;
const COMMAND_NAME = /<command-name>\/?([^<]*)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
const PERSISTED_OUTPUT =
  /^<persisted-output>\nOutput too large \(([^)\n]{1,64})\)\. Full output saved to: [^\n]*\n\nPreview \([^)\n]*\):\n([\s\S]*?)\n?<\/persisted-output>([\s\S]*)$/;

// a part of a tool result made of content blocks, as the CLI shows it, with an image as [Image]
const toResultPartText = (part: unknown): string => {
  const block = BlockSchema.safeParse(part).data;
  if (!block) return UNSUPPORTED;
  if (block.type === 'text') return block.text ?? '';
  return block.type === 'image' ? '[Image]' : `[Native ${block.type}]`;
};

/**
 * Shows a tool result as the CLI does: its text, the parts of one made of content blocks, such as
 * a screenshot's caption and image, and one saved to a file as its size and preview, without the
 * file's path.
 */
const toResultText = (block: IBlock): string => {
  if (Array.isArray(block.content)) return block.content.map(toResultPartText).join('\n');
  if (typeof block.content !== 'string') return `[Native ${block.type}]`;
  const persisted = PERSISTED_OUTPUT.exec(block.content);
  return persisted
    ? `Output too large (${persisted[1]}), saved to a file\n${persisted[2]}${persisted[3]}`
    : block.content;
};

// an edit's hunks as unified diff lines
const toPatchLines = (patch: IFilePatch): string[] =>
  patch.structuredPatch.flatMap((hunk) => [
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    ...hunk.lines,
  ]);

/** Reads an Edit or Write result's file, counting every line of a created file as added. */
const toFileChange = (patch: IFilePatch): { text: string; files: IActivity['files'] } => {
  if (patch.type === 'create' && patch.content !== undefined)
    return {
      text: `${patch.filePath}\n${patch.content}`,
      files: [{ path: patch.filePath, added: countLines(patch.content), removed: 0 }],
    };
  const lines = toPatchLines(patch);
  return {
    text: [patch.filePath, ...lines].join('\n'),
    files: [
      {
        path: patch.filePath,
        added: lines.filter((line) => line.startsWith('+')).length,
        removed: lines.filter((line) => line.startsWith('-')).length,
      },
    ],
  };
};

/**
 * Presents an operator-side text record; a task notification, which the CLI doesn't show, is
 * dropped, and a `!` shell output takes its input's UUID as its call.
 */
// the `/name args` the operator typed, which Claude records as command markup, or null for other text
const readCommandText = (text: string): string | null => {
  const name = COMMAND.test(text) ? COMMAND_NAME.exec(text)?.[1] : undefined;
  if (!name) return null;
  const args = COMMAND_ARGS.exec(text)?.[1];
  return args ? `/${name} ${args}` : `/${name}`;
};

const toUserPresentation = (
  record: IRecord,
  text: string,
  fullBody: boolean,
  blockIndex: number,
): IPresentation | null => {
  const base = { nativeType: record.type, parts: [] };
  if (text.startsWith('<task-notification>')) return null;
  const local = LOCAL_OUTPUT.exec(text);
  if (local) return { ...base, kind: 'notice', text: local[1]! };
  if (text.startsWith('[Request interrupted by user')) return { ...base, kind: 'notice', text };
  const input = SHELL_INPUT.exec(text);
  const output = SHELL_OUTPUT.exec(text);
  if (input || output) {
    const command = input ? input[1]!.trim() : null;
    const body = output ? [output[1], output[2]].filter(Boolean).join('\n') : '';
    return {
      ...base,
      kind: 'command',
      text: fullBody ? (command ?? body) : '',
      parts: [
        toActivity({
          kind: 'command',
          blockIndex,
          role: input ? 'call' : 'result',
          status: input ? 'running' : 'completed',
          label: 'Run command',
          command,
          preview: body,
          callId: input ? record.uuid! : (record.parentUuid ?? null),
        }),
      ],
    };
  }
  return { ...base, kind: 'user-message', text: readCommandText(text) ?? text };
};

/*
 * The text a user record's input sent: its whole content, or its first block when that is text,
 * with a slash command or skill as the `/name args` that was sent, not the markup Claude records.
 * Queued prompt text is already the original input and is never stripped as command markup.
 */
const readInputText = (record: IRecord, isQueuedInput = false): string | null => {
  const content = record.message?.content;
  const first = Array.isArray(content) ? BlockSchema.safeParse(content[0]).data : undefined;
  const text =
    typeof content === 'string' ? content : first?.type === 'text' ? (first.text ?? null) : null;
  return text === null || isQueuedInput ? text : (readCommandText(text) ?? text);
};

const SkillInputSchema = z.object({ skill: ActivitySchema.shape.skill.unwrap() });
const QuestionInputSchema = z.object({ questions: ActivitySchema.shape.questions.unwrap() });
// Claude records answers separately, sometimes on the other side of a history page boundary.
const ANSWER_PREFIX =
  /^(?:(?:The user|User) (?:has )?answered(?: your questions)?|Your questions have been answered): "/u;

/** Keeps unknown tool inputs out of the row, including passwords passed to custom tools. */
const toCall = (block: IBlock, blockIndex: number): IActivity => {
  const name = block.name ?? 'Tool';
  const input = ToolInputSchema.safeParse(block.input).data;
  const base = { blockIndex, callId: block.id ?? null, role: 'call', status: 'running' } as const;
  if (name === 'Skill') {
    const skill = SkillInputSchema.safeParse(block.input);
    const call = toActivity({ ...base, kind: 'tool', label: name });
    return skill.success ? { ...call, skill: skill.data.skill } : call;
  }
  if (name === 'AskUserQuestion') {
    const question = QuestionInputSchema.safeParse(block.input);
    const call = toActivity({ ...base, kind: 'tool', label: name });
    return question.success ? { ...call, questions: question.data.questions } : call;
  }
  if (name === 'Bash')
    return toActivity({
      ...base,
      kind: 'command',
      label: input?.description?.trim() || 'Run command',
      command: input?.command ?? null,
    });
  const kind =
    name === 'Read'
      ? 'read'
      : name === 'Edit' || name === 'Write' || name === 'MultiEdit'
        ? 'edit'
        : name === 'Grep' || name === 'Glob'
          ? 'search'
          : 'tool';
  const path = kind === 'search' ? input?.path : kind === 'tool' ? null : input?.file_path;
  return toActivity({ ...base, kind, label: path ? name + ' ' + path : name, path: path ?? null });
};

/** Keeps original block positions even when private reasoning precedes a visible call. */
const toPresentation = (
  record: IRecord,
  isQueuedInput: boolean,
  fullBody: boolean,
): IPresentation | null => {
  const base = { nativeType: record.type, parts: [] };
  if (record.type !== 'user' && record.type !== 'assistant')
    return { ...base, kind: 'unsupported', text: UNSUPPORTED };
  const message = record.type === 'user' ? 'user-message' : 'agent-message';
  const content = record.message?.content;
  if (typeof content !== 'string' && !Array.isArray(content))
    return { ...base, kind: 'unsupported', text: UNSUPPORTED };
  const blocks =
    typeof content === 'string'
      ? []
      : content
          .map((raw: unknown, blockIndex) => ({
            block: BlockSchema.safeParse(raw).data,
            blockIndex,
          }))
          .filter(({ block }) => block?.type !== 'thinking' && block?.type !== 'redacted_thinking');
  if (Array.isArray(content) && blocks.length === 0) return null;
  const text =
    typeof content === 'string'
      ? content
      : blocks.every(({ block }) => block?.type === 'text')
        ? blocks.map(({ block }) => block!.text ?? '').join('\n')
        : undefined;
  if (record.isCompactSummary) return { ...base, kind: 'notice', text: text ?? UNSUPPORTED };
  if (text !== undefined)
    return isQueuedInput
      ? { ...base, kind: 'user-message', text }
      : record.type === 'user'
        ? toUserPresentation(record, text, fullBody, blocks[0]?.blockIndex ?? 0)
        : { ...base, kind: 'agent-message', text };
  const results = blocks.filter(({ block }) => block?.type === 'tool_result');
  const patch =
    results.length === 1 ? FilePatchSchema.safeParse(record.toolUseResult).data : undefined;
  const parts: IHistoryItem['parts'] = [];
  const lines: string[] = [];
  for (const { block, blockIndex } of blocks) {
    if (!isQueuedInput && block?.type === 'tool_use') {
      parts.push(toCall(block, blockIndex));
      if (fullBody) lines.push((block.name ?? 'Tool') + '\n' + JSON.stringify(block.input ?? {}));
    } else if (!isQueuedInput && block?.type === 'tool_result') {
      const change = patch ? toFileChange(patch) : null;
      const preview = change?.text ?? toResultText(block);
      const result = toActivity({
        blockIndex,
        role: 'result',
        callId: block.tool_use_id ?? null,
        kind: change ? 'edit' : 'tool',
        status: 'completed',
        label: patch ? 'Edit ' + patch.filePath : 'Tool result',
        path: patch?.filePath ?? null,
        files: change?.files ?? [],
        outcome: block.is_error ? 'failed' : 'succeeded',
        preview,
      });
      parts.push(
        preview.length <= MAX_ITEM_TEXT_LENGTH && ANSWER_PREFIX.test(preview)
          ? { ...result, answer: preview }
          : result,
      );
      if (fullBody) lines.push(preview);
    } else {
      const prose = !block
        ? UNSUPPORTED
        : block.type === 'text'
          ? (block.text ?? '')
          : '[Native ' + block.type + ']';
      parts.push({ kind: 'text', blockIndex, text: prose });
      lines.push(prose);
    }
  }
  if (parts.every((part) => part.kind === 'text'))
    return { ...base, kind: message, text: lines.join('\n') };
  return {
    nativeType: results.length === blocks.length ? 'tool-result' : record.type,
    kind: patch ? 'file-change' : 'tool',
    text: fullBody ? lines.join('\n') : '',
    parts,
  };
};

/**
 * Reads the message a queued command attachment holds: input Claude Code took into a running turn,
 * which it records as an attachment rather than a user record.
 * @param record The record.
 * @returns The message as a user record's content and the native input it came from, or null for
 * any other record, such as a background task notification.
 * @throws
 * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
 */
export const readClaudeQueuedInput = (
  record: IRecord,
): { content: string | unknown[]; inputId: string | null } | null => {
  if (record.type !== 'attachment' || record.isMeta) return null;
  const header = z
    .object({ type: z.string(), commandMode: z.unknown().optional() })
    .safeParse(record.attachment);
  if (!header.success || header.data.type !== 'queued_command') return null;
  if (typeof header.data.commandMode === 'string' && header.data.commandMode !== 'prompt')
    return null;
  const queued = QueuedPromptSchema.safeParse(record.attachment);
  if (!queued.success || !z.uuid().safeParse(record.uuid).success)
    throw HQ_ERRORS.create('claudeHistoryUnavailable', { data: { kind: 'agent-unavailable' } });
  return { content: queued.data.prompt, inputId: queued.data.source_uuid };
};

/**
 * Presents a queued prompt as its user record while retaining the graph identity.
 * @returns The normalized message record, or the original non-prompt record.
 * @throws
 * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
 */
const toMessageRecord = (record: IRecord): IRecord => {
  const queued = readClaudeQueuedInput(record);
  return queued
    ? { ...record, type: 'user', message: { role: 'user', content: queued.content } }
    : record;
};

/**
 * Presents one native record as the CLI shows it, shared by history pages, live items and
 * evidence. Outcome and files come from the full record, before the text is cut, and its time
 * from the record's `timestamp`. A message queued while a turn ran shows as the user message it
 * is, whose native input is the one Claude Code names.
 * @returns The item, or null for a record the CLI leaves out, such as thinking or a task notification.
 * @throws
 * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
 */
export const toClaudeItem = (
  native: IRecord,
  turnId: string,
  fullBody = false,
): IHistoryItem | null => {
  if (!native.uuid)
    throw HQ_ERRORS.create('claudeHistoryUnavailable', {
      data: { kind: 'agent-unavailable' },
    });
  const queued = readClaudeQueuedInput(native);
  const record = toMessageRecord(native);
  const presentation = toPresentation(record, queued !== null, fullBody);
  if (!presentation) return null;
  const createdAt = Date.parse(record.timestamp ?? '');
  const time = Number.isFinite(createdAt) ? createdAt : null;
  // evidence paginates the entire normalized text independently of the row budget
  const item: IHistoryItem = {
    ...presentation,
    parts: fullBody
      ? []
      : presentation.parts.map((part) =>
          part.kind !== 'text' && part.role === 'call' ? { ...part, startedAt: time } : part,
        ),
    phase: null,
    nativeId: native.uuid,
    turnId,
    provenance:
      presentation.kind === 'user-message'
        ? nativeProvenance(
            presentation.kind,
            queued?.inputId ?? native.uuid,
            readInputText(record, queued !== null),
          )
        : nativeProvenance(presentation.kind),
    isTruncated: false,
    createdAt: time,
  };
  return fullBody ? item : limitItemText(item, MAX_ITEM_TEXT_LENGTH);
};

// a record's content blocks, without the ones that don't parse
const toBlocks = (record: IRecord): IBlock[] => {
  const content = record.message?.content;
  return Array.isArray(content)
    ? content.flatMap((block: unknown) => BlockSchema.safeParse(block).data ?? [])
    : [];
};
// a record's text, when it holds text alone
const toText = (record: IRecord): string | undefined => {
  const content = record.message?.content;
  if (typeof content === 'string') return content;
  const blocks = toBlocks(record);
  return Array.isArray(content) &&
    blocks.length > 0 &&
    blocks.every((block) => block.type === 'text')
    ? blocks.map((block) => block.text ?? '').join('\n')
    : undefined;
};
// the result Claude Code records on a Bash call
const ShellResultSchema = z.object({ stdout: z.string(), stderr: z.string() });
const Base64SourceSchema = z.object({ type: z.literal('base64'), data: z.string() });
const MCP_TOOL = /^mcp__(.+?)__(.+)$/;

/** Presents a command with its output, keeping the output's end; Claude records no exit code. */
const toCommandDetail = (command: string | null, output: string | null): IItemDetail['command'] => {
  const kept = output === null ? null : keepTextEnd(output);
  return {
    command,
    output: kept?.text ?? null,
    isOutputStartCut: kept?.isStartCut ?? false,
    exitCode: null,
    durationMs: null,
  };
};

/** Presents a tool call or result, an MCP tool's name split into its server and tool. */
const toToolDetail = (
  name: string | null,
  input: string | null,
  result: string | null,
): IItemDetail['tool'] => {
  const mcp = name === null ? null : MCP_TOOL.exec(name);
  const kept = result === null ? null : keepTextEnd(result);
  return {
    server: mcp ? mcp[1]! : null,
    name: mcp ? mcp[2]! : name,
    input,
    result: kept?.text ?? null,
    isResultStartCut: kept?.isStartCut ?? false,
  };
};

// a tool result's text: its string content, or the text of its content blocks
const toResultBody = (block: IBlock): string | null =>
  block.content == null
    ? null
    : Array.isArray(block.content)
      ? block.content
          .flatMap((part: unknown) => BlockSchema.safeParse(part).data ?? [])
          .filter((part) => part.type === 'text')
          .map((part) => part.text ?? '')
          .join('\n')
      : toResultText(block);

// a Bash call's command
const toShellCommand = (input: unknown): string | null =>
  z.object({ command: z.string() }).safeParse(input).data?.command ?? null;

/** Preserves both the original content position and the message-wide image index. */
const imageSources = (record: IRecord) => {
  const content = record.message?.content;
  const images: { blockIndex: number; data: string | null }[] = [];
  if (!Array.isArray(content)) return images;
  for (const [blockIndex, raw] of content.entries()) {
    const block = BlockSchema.safeParse(raw).data;
    const sources =
      block?.type === 'tool_result' && Array.isArray(block.content) ? block.content : [raw];
    for (const source of sources) {
      const image = BlockSchema.safeParse(source).data;
      if (image?.type !== 'image') continue;
      images.push({
        blockIndex,
        data: Base64SourceSchema.safeParse(image.source).data?.data ?? null,
      });
      if (images.length === MAX_ITEM_IMAGES) return images;
    }
  }
  return images;
};

/**
 * Lists the images in a message or its results, including queued messages.
 * @returns Up to 64 base64 bodies, null for an image without a base64 source.
 * @throws
 * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
 */
export const toClaudeImageData = (record: IRecord): (string | null)[] =>
  imageSources(toMessageRecord(record)).map((image) => image.data);

/** Describes just the selected block's images without renumbering them. */
const toImages = (record: IRecord, blockIndex?: number): IItemDetail['images'] =>
  imageSources(record).flatMap((image, index) =>
    blockIndex !== undefined && image.blockIndex !== blockIndex
      ? []
      : [
          {
            index,
            ...(image.data === null
              ? { mediaType: null, byteCount: null }
              : describeBase64Image(image.data)),
          },
        ],
  );

/** Looks up only the selected tool ID, or the parent UUID for a shell result. */
export const isClaudeCallFor = (candidate: IRecord, activity: IActivity): boolean =>
  activity.kind === 'command'
    ? candidate.uuid === activity.callId
    : toBlocks(candidate).some(
        (block) => block.type === 'tool_use' && block.id === activity.callId,
      );

/**
 * Reads what a developer inspects in one record beyond its display text: a Bash command or `!`
 * shell input with its output, a tool call or result, an Edit or Write patch, and the images it
 * holds. A result takes its command or tool name from the call it answers, and a queued message
 * reads as the user message it is.
 * @param native The item's record.
 * @param call The call it answers, or null when it answers none or the call isn't found.
 * @param activity The selected step, absent on a message.
 * @returns The detail's parts; the item itself comes from `toClaudeItem`.
 * @throws
 * - JG_AGENT_HQ_CLAUDE_HISTORY_UNAVAILABLE: The Claude history is unavailable
 */
export const toClaudeDetail = (
  native: IRecord,
  call: IRecord | null,
  activity?: IActivity,
): Omit<IItemDetail, 'item'> => {
  const record = toMessageRecord(native);
  const detail: Omit<IItemDetail, 'item'> = {
    command: null,
    tool: null,
    files: [],
    images: toImages(record, activity?.blockIndex),
    ...(activity ? { blockIndex: activity.blockIndex } : {}),
  };
  if (!activity) return detail;
  const text = toText(record);
  if (record.type === 'user' && text !== undefined) {
    const input = SHELL_INPUT.exec(text);
    const output = SHELL_OUTPUT.exec(text);
    if (input) detail.command = toCommandDetail(input[1]!.trim(), null);
    else if (output) {
      const callInput = SHELL_INPUT.exec((call && toText(call)) ?? '');
      detail.command = toCommandDetail(
        callInput ? callInput[1]!.trim() : null,
        [output[1], output[2]].filter(Boolean).join('\n'),
      );
    }
    return detail;
  }
  const content = record.message?.content;
  if (!Array.isArray(content)) return detail;
  const selected = BlockSchema.safeParse(content[activity.blockIndex]).data;
  if (selected?.type === 'tool_result') {
    const result = selected;
    const use =
      call &&
      toBlocks(call).find((block) => block.type === 'tool_use' && block.id === result.tool_use_id);
    const single = toBlocks(record).filter((block) => block.type === 'tool_result').length === 1;
    const patch = FilePatchSchema.safeParse(single ? record.toolUseResult : null);
    if (patch.success)
      detail.files = [
        patch.data.type === 'create' && patch.data.content !== undefined
          ? {
              path: patch.data.filePath,
              added: countLines(patch.data.content),
              removed: 0,
              diff: toWholeFileDiff(patch.data.content, '+'),
            }
          : {
              ...toFileChange(patch.data).files[0]!,
              diff: toPatchLines(patch.data).join('\n'),
            },
      ];
    if (use?.name === 'Bash') {
      const shell = ShellResultSchema.safeParse(single ? record.toolUseResult : null);
      detail.command = toCommandDetail(
        toShellCommand(use.input),
        shell.success
          ? [shell.data.stdout, shell.data.stderr].filter(Boolean).join('\n')
          : toResultBody(result),
      );
    } else detail.tool = toToolDetail(use?.name ?? null, null, toResultBody(result));
    return detail;
  }
  const use = selected?.type === 'tool_use' ? selected : undefined;
  if (use?.name === 'Bash') detail.command = toCommandDetail(toShellCommand(use.input), null);
  else if (use) detail.tool = toToolDetail(use.name ?? null, JSON.stringify(use.input ?? {}), null);
  return detail;
};
