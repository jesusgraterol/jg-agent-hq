import { expectToThrowCode } from 'jg-exception/testing';
import { afterEach, expect, test, vi } from 'vitest';

import type { IHistoryItem } from '../../../contracts/index.js';

import { failSteers, receiveClaudeMessage } from './stream.js';
import type { IClaudeControlEvents, IClaudeSession } from './types.js';

const createSession = (): IClaudeSession => ({
  id: 'session',
  workspaceRoot: '/workspace',
  settings: {},
  scope: 'scope',
  isClosing: false,
  hasInput: true,
  isResumed: false,
  backgroundTaskCount: 0,
  opening: Promise.resolve(),
  previews: new Map(),
  requests: new Map(),
  steers: new Map(),
  input: {
    id: 'input',
    requestId: 'request',
    isAcknowledged: true,
    isEnqueued: true,
    isExpired: false,
    interruptRequested: false,
    hasInterruptionMarker: false,
    finalText: null,
    isOutputOversized: false,
    timer: setTimeout(() => undefined, 0),
  },
});
const createEvents = () => {
  const items: { item: IHistoryItem; isComplete: boolean; replacedIds?: string[] }[] = [];
  const events: IClaudeControlEvents = {
    observe: () => undefined,
    item: (_nativeId, item, isComplete, replacedIds) => {
      items.push({ item, isComplete, replacedIds });
    },
    gap: () => undefined,
    background: () => undefined,
    delta: () => undefined,
    prompt: () => undefined,
    outcome: () => undefined,
    unavailable: () => undefined,
  };
  return { events, items };
};
const streamEvent = (event: unknown) => ({ type: 'stream_event', session_id: 'session', event });

test('transcript-only task notifications and their repeated empty results leave no live turn', () => {
  const session = createSession();
  clearTimeout(session.input!.timer);
  session.input = undefined;
  session.backgroundTaskCount = 1;
  session.apiMessageId = 'previous-message';
  const { events, items } = createEvents();
  const observe = vi.spyOn(events, 'observe');
  const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    for (const uuid of ['first-notice', 'repeat-notice']) {
      receiveClaudeMessage(
        session,
        {
          ...userFrame(uuid, '<task-notification>Waiting on background work</task-notification>'),
          queueTranscriptOnly: true,
          promptSource: 'system',
        },
        events,
      );
      receiveClaudeMessage(session, emptyResult, events);
    }
    expect(observe).not.toHaveBeenCalled();
    expect(items).toStrictEqual([]);
    expect(session.nativeTurn).toBeUndefined();
    expect(session.apiMessageId).toBeUndefined();
    expect(session.backgroundTaskCount).toBe(1);
    expect(diagnostic).toHaveBeenCalledTimes(2);
    expect(JSON.parse(diagnostic.mock.calls[0]![1])).toMatchObject({
      subtype: 'success',
      isError: false,
      numTurns: 0,
      hasUserMessageUuid: false,
      hasDurationApiMs: true,
      hasUsage: true,
    });
  } finally {
    diagnostic.mockRestore();
  }
});

afterEach(() => {
  vi.useRealTimers();
});

test('parallel tools retain their stream indices and replace only the matching preview', () => {
  const session = createSession();
  clearTimeout(session.input!.timer);
  const { events, items } = createEvents();
  const receive = (frame: unknown) => receiveClaudeMessage(session, frame, events);
  receive(streamEvent({ type: 'message_start', message: { id: 'api' } }));
  const call = (id: string) => ({ type: 'tool_use', name: 'Bash', id, input: { command: 'ls' } });
  for (const [index, id] of [
    [2, 'a'],
    [3, 'b'],
  ] as const)
    receive(streamEvent({ type: 'content_block_start', index, content_block: call(id) }));
  for (const id of ['b', 'a'])
    receive({
      type: 'assistant',
      session_id: 'session',
      uuid: 'record-' + id,
      message: { id: 'api', role: 'assistant', content: [call(id)] },
    });
  expect(items.map(({ replacedIds }) => replacedIds)).toStrictEqual([
    undefined,
    undefined,
    ['live:input:api:3'],
    ['live:input:api:2'],
  ]);
  expect(items.map(({ item }) => item.parts)).toMatchObject([
    [{ blockIndex: 2, callId: 'a' }],
    [{ blockIndex: 3, callId: 'b' }],
    [{ blockIndex: 0, callId: 'b' }],
    [{ blockIndex: 0, callId: 'a' }],
  ]);
});

test('live frames and previews present what history will: thinking and notifications left out, edits as file changes', () => {
  const session = createSession();
  const { events, items } = createEvents();
  const receive = (frame: unknown) => receiveClaudeMessage(session, frame, events);
  receive(streamEvent({ type: 'message_start', message: { id: 'api-thinking' } }));
  receive(
    streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
  );
  receive(
    streamEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'private' },
    }),
  );
  receive({
    type: 'assistant',
    session_id: 'session',
    uuid: 'thinking-record',
    message: {
      id: 'api-thinking',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'private', signature: 'sig' }],
    },
  });
  receive(streamEvent({ type: 'message_start', message: { id: 'api-edit' } }));
  receive(
    streamEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: {} },
    }),
  );
  receive({
    type: 'assistant',
    session_id: 'session',
    uuid: 'edit-call',
    message: {
      id: 'api-edit',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: { file_path: 'a.ts' } }],
    },
  });
  receive({
    type: 'user',
    session_id: 'session',
    uuid: 'edit-result',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_edit', content: 'ok' }],
    },
    tool_use_result: {
      filePath: '/workspace/a.ts',
      structuredPatch: [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-old', '+new', '+more'] },
      ],
    },
  });
  receive({
    type: 'user',
    session_id: 'session',
    uuid: 'write-result',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_write', content: 'created' }],
    },
    tool_use_result: {
      type: 'create',
      filePath: '/workspace/b.ts',
      content: 'one\ntwo\nthree',
      structuredPatch: [],
    },
  });
  receive({
    type: 'user',
    session_id: 'session',
    uuid: 'notification',
    message: { role: 'user', content: '<task-notification>\n</task-notification>' },
  });
  expect(
    items.map(({ item, isComplete, replacedIds }) => {
      const [part] = item.parts;
      if (!part || part.kind === 'text') throw new Error('missing step');
      return {
        nativeId: item.nativeId,
        kind: item.kind,
        callId: part.callId,
        outcome: part.outcome,
        files: part.files,
        isComplete,
        replacedIds,
      };
    }),
  ).toStrictEqual([
    {
      nativeId: 'live:input:api-edit:0',
      kind: 'tool',
      callId: 'toolu_edit',
      outcome: null,
      files: [],
      isComplete: false,
      replacedIds: undefined,
    },
    {
      nativeId: 'edit-call',
      kind: 'tool',
      callId: 'toolu_edit',
      outcome: null,
      files: [],
      isComplete: true,
      replacedIds: ['live:input:api-edit:0'],
    },
    {
      nativeId: 'edit-result',
      kind: 'file-change',
      callId: 'toolu_edit',
      outcome: 'succeeded',
      files: [{ path: '/workspace/a.ts', added: 2, removed: 1 }],
      isComplete: true,
      replacedIds: [],
    },
    {
      nativeId: 'write-result',
      kind: 'file-change',
      callId: 'toolu_write',
      outcome: 'succeeded',
      files: [{ path: '/workspace/b.ts', added: 3, removed: 0 }],
      isComplete: true,
      replacedIds: [],
    },
  ]);
  expect(session.previews.size).toBe(0);
});

test("a skill's text, which Claude adds as a synthetic user message, stays out of the live items as it does of history", () => {
  const session = createSession();
  const { events, items } = createEvents();
  const receive = (frame: unknown) => receiveClaudeMessage(session, frame, events);
  receive({
    type: 'user',
    session_id: 'session',
    uuid: 'skill-text',
    isSynthetic: true,
    message: {
      role: 'user',
      content: [{ type: 'text', text: 'Base directory for this skill: /skills/example' }],
    },
  });
  receive({
    type: 'user',
    session_id: 'session',
    uuid: 'operator-text',
    message: { role: 'user', content: 'Use the example skill' },
  });
  expect(items.map(({ item }) => [item.nativeId, item.kind])).toStrictEqual([
    ['operator-text', 'user-message'],
  ]);
});

test(
  'a live item is timed when its frame arrives, a preview and its record alike',
  { tags: ['full'] },
  () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const session = createSession();
    const { events, items } = createEvents();
    vi.setSystemTime(new Date('2026-10-28T09:00:00.000Z'));
    receiveClaudeMessage(
      session,
      streamEvent({ type: 'message_start', message: { id: 'api' } }),
      events,
    );
    receiveClaudeMessage(
      session,
      streamEvent({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      events,
    );
    vi.setSystemTime(new Date('2026-10-28T09:00:05.000Z'));
    receiveClaudeMessage(
      session,
      {
        type: 'assistant',
        session_id: 'session',
        uuid: 'answer',
        message: { id: 'api', role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      },
      events,
    );
    expect(items.map(({ item }) => [item.nativeId, item.createdAt])).toStrictEqual([
      ['live:input:api:0', Date.parse('2026-10-28T09:00:00.000Z')],
      ['answer', Date.parse('2026-10-28T09:00:05.000Z')],
    ]);
  },
);

test('an MCP tool request prompts for approval and writes nothing', async () => {
  const written: unknown[] = [];
  const prompts: unknown[] = [];
  // the native connection is large; these frames only write to it
  const connection = {
    write: async (message: unknown) => {
      written.push(message);
    },
  } as unknown as NonNullable<IClaudeSession['connection']>;
  const session: IClaudeSession = { ...createSession(), connection };
  const { events } = createEvents();
  receiveClaudeMessage(
    session,
    {
      type: 'control_request',
      session_id: 'session',
      request_id: 'native-request',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'mcp__fixture-server__inspect',
        tool_use_id: 'tool-request',
        input: { repository: 'example' },
      },
    },
    { ...events, prompt: (prompt) => prompts.push(prompt) },
  );
  await Promise.resolve();
  expect(written).toHaveLength(0);
  expect(prompts).toHaveLength(1);
});

test('a UUID-free result during an acknowledged HQ input makes the session unavailable', () => {
  const session = createSession();
  clearTimeout(session.input!.timer);
  const { events } = createEvents();
  expectToThrowCode(
    () => receiveClaudeMessage(session, emptyResult, events),
    'JG_AGENT_HQ_CLAUDE_FAILED',
    'The Claude integration failed',
  );
});

test('an empty result before replay leaves the waiting input to complete its own turn', () => {
  const session = createSession();
  const input = session.input!;
  input.id = INPUT;
  input.requestId = '4ec5f704-12d2-4556-97ae-7459571da548:turn';
  input.isAcknowledged = false;
  const { events, items } = createEvents();
  const observe = vi.spyOn(events, 'observe');
  const outcome = vi.spyOn(events, 'outcome');
  const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    receiveClaudeMessage(session, emptyResult, events);
    expect(session.input).toBe(input);
    expect(input.isAcknowledged).toBe(false);
    expect(outcome).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(items).toStrictEqual([]);

    receiveClaudeMessage(session, userFrame(INPUT, 'The actual request'), events);
    receiveClaudeMessage(session, resultFrame(INPUT), events);
    expect(outcome).toHaveBeenCalledExactlyOnceWith({
      kind: 'turn-accepted',
      actionId: '4ec5f704-12d2-4556-97ae-7459571da548',
      phase: 'turn',
      nativeTurnId: INPUT,
    });
    expect(observe.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ kind: 'turn-started', nativeTurnId: INPUT }),
      expect.objectContaining({
        kind: 'turn-completed',
        nativeTurnId: INPUT,
        state: 'completed',
        result: expect.objectContaining({ text: 'Done' }),
      }),
    ]);
    expect(items.map(({ item }) => item.text)).toStrictEqual(['The actual request']);
    expect(session.input).toBeUndefined();
  } finally {
    clearTimeout(input.timer);
    diagnostic.mockRestore();
  }
});

test.each([
  '<local-command-stdout>Set model to `model-0001`</local-command-stdout>',
  [
    {
      type: 'text',
      text: '<local-command-stdout>Set model to `model-0001`</local-command-stdout>',
    },
  ],
  '<task-notification>Background work finished</task-notification>',
])('an idle user notice starts no turn before the real input replay: %o', (content) => {
  const session: IClaudeSession = { ...createSession(), input: undefined };
  const { events, items } = createEvents();
  const observed: string[] = [];
  events.observe = (observation) => observed.push(observation.kind);

  receiveClaudeMessage(
    session,
    { type: 'user', session_id: 'session', uuid: 'notice', message: { role: 'user', content } },
    events,
  );
  expect(session.nativeTurn).toBeUndefined();
  expect(observed).toStrictEqual([]);
  expect(items).toStrictEqual([]);

  session.input = { ...createSession().input!, isAcknowledged: false };
  receiveClaudeMessage(
    session,
    {
      type: 'user',
      session_id: 'session',
      uuid: 'input',
      message: { role: 'user', content: 'The actual request' },
    },
    events,
  );
  expect(session.input.isAcknowledged).toBe(true);
  expect(observed).toStrictEqual(['turn-started']);
  expect(items.map(({ item }) => item.text)).toStrictEqual(['The actual request']);
});

test('input replayed while a turn Claude started still runs makes the session unavailable', () => {
  const session: IClaudeSession = {
    ...createSession(),
    input: { ...createSession().input!, isAcknowledged: false },
    nativeTurn: { id: 'native', interruptRequested: false, hasInterruptionMarker: false },
  };
  const { events } = createEvents();
  expectToThrowCode(
    () =>
      receiveClaudeMessage(
        session,
        {
          type: 'user',
          session_id: 'session',
          uuid: 'input',
          message: { role: 'user', content: 'Waiting request' },
        },
        events,
      ),
    'JG_AGENT_HQ_CLAUDE_FAILED',
    'The Claude integration failed',
  );
});

// a frame of the subagent an Agent call started, which names that call
const subagent = (frame: Record<string, unknown>) => ({
  ...frame,
  session_id: 'session',
  parent_tool_use_id: 'toolu_agent',
});

test("a subagent's frames show no live item and the session's own still do, as history leaves sidechains out", () => {
  const session = createSession();
  const { events, items } = createEvents();
  const receive = (frame: unknown) => receiveClaudeMessage(session, frame, events);
  receive(
    subagent({
      type: 'user',
      uuid: 'sub-prompt',
      message: { role: 'user', content: 'Read the official pages' },
    }),
  );
  receive(subagent(streamEvent({ type: 'message_start', message: { id: 'api-sub' } })));
  receive(
    subagent(
      streamEvent({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
    ),
  );
  receive(
    subagent({
      type: 'assistant',
      uuid: 'sub-fetch',
      message: {
        id: 'api-sub',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_fetch', name: 'WebFetch', input: { url: 'x' } }],
      },
    }),
  );
  expect(items).toStrictEqual([]);
  receive({
    type: 'assistant',
    session_id: 'session',
    parent_tool_use_id: null,
    uuid: 'answer',
    message: { id: 'api-main', role: 'assistant', content: [{ type: 'text', text: 'The answer' }] },
  });
  expect(items.map(({ item }) => [item.nativeId, item.text])).toStrictEqual([
    ['answer', 'The answer'],
  ]);
  // a subagent's text is never the turn's result
  expect(session.input?.finalText).toBe('The answer');
});

test("a background subagent's frames after the session's turn start no turn of Claude's own", () => {
  const session: IClaudeSession = { ...createSession(), input: undefined };
  const observed: string[] = [];
  const { events, items } = createEvents();
  receiveClaudeMessage(
    session,
    subagent({
      type: 'assistant',
      uuid: 'sub-fetch',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Still reading' }] },
    }),
    { ...events, observe: (observation) => observed.push(observation.kind) },
  );
  expect(session.nativeTurn).toBeUndefined();
  expect(observed).toStrictEqual([]);
  expect(items).toStrictEqual([]);
});

test("a subagent's tool result still settles the approval it asked for", () => {
  const session = createSession();
  session.requests.set('native-request', {
    toolId: 'toolu_fetch',
    scopedId: 'scoped-request',
    fingerprint: 'fingerprint',
    isWritten: true,
  });
  const resolved: string[] = [];
  const { events } = createEvents();
  receiveClaudeMessage(
    session,
    subagent({
      type: 'user',
      uuid: 'sub-result',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_fetch', content: 'Fetched' }],
      },
    }),
    {
      ...events,
      observe: (observation) => {
        if (observation.kind === 'request-resolved') resolved.push(observation.requestId);
      },
    },
  );
  expect(resolved).toStrictEqual(['scoped-request']);
  expect(session.requests.size).toBe(0);
});

// the input's turn and the steer written into it, each a UUID, as results name them
const INPUT = '11111111-1111-4111-8111-111111111111';
const STEER = '22222222-2222-4222-8222-222222222222';

// a steer HQ wrote into the input's turn, with what it settled with
const addSteer = (session: IClaudeSession, id = STEER) => {
  session.input!.id = INPUT;
  const settled: { turnId?: string; error?: unknown } = {};
  session.steers.set(id, {
    inputSha256: 'a'.repeat(64),
    isAcknowledged: false,
    id,
    turnId: INPUT,
    resolve: (turnId) => {
      settled.turnId = turnId;
    },
    reject: (error) => {
      settled.error = error;
    },
  });
  return settled;
};
const userFrame = (uuid: string, content: unknown) => ({
  type: 'user',
  session_id: 'session',
  uuid,
  message: { role: 'user', content },
});
const emptyResult = {
  type: 'result',
  session_id: 'session',
  subtype: 'success',
  is_error: false,
  num_turns: 0,
  duration_api_ms: 0,
  usage: { input_tokens: 0, output_tokens: 0 },
};
const resultFrame = (userMessageUuid: string) => ({
  type: 'result',
  session_id: 'session',
  subtype: 'success',
  is_error: false,
  user_message_uuid: userMessageUuid,
  result: 'Done',
});

test('a steer Claude replays at a tool boundary joins the turn it named, which ends with one result', () => {
  const session = createSession();
  const { events, items } = createEvents();
  const observed: unknown[] = [];
  events.observe = (observation) => observed.push(observation);
  const settled = addSteer(session);

  receiveClaudeMessage(session, userFrame(STEER, 'Also run the linter.'), events);

  expect(settled).toStrictEqual({ turnId: INPUT });
  expect(session.steers.size).toBe(0);
  expect(session.nativeTurn).toBeUndefined();
  expect(items.map(({ item }) => [item.kind, item.turnId, item.text])).toStrictEqual([
    ['user-message', INPUT, 'Also run the linter.'],
  ]);
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  expect(observed).toStrictEqual([
    expect.objectContaining({ kind: 'turn-completed', nativeTurnId: INPUT, state: 'completed' }),
  ]);
});

test("a steer Claude replays after its turn's result runs as the next turn, which its result ends", () => {
  vi.useFakeTimers();
  const session = createSession();
  const { events, items } = createEvents();
  const observed: { kind: string; nativeTurnId?: string }[] = [];
  events.observe = (observation) => observed.push(observation);
  const settled = addSteer(session);

  // written while the final answer streamed, so Claude ends the turn first
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  expect(settled).toStrictEqual({});
  receiveClaudeMessage(session, userFrame(STEER, 'Also add a summary.'), events);
  vi.advanceTimersByTime(60_000);

  expect(settled).toStrictEqual({ turnId: INPUT });
  expect(session.nativeTurn?.id).toBe(STEER);
  receiveClaudeMessage(
    session,
    {
      type: 'assistant',
      session_id: 'session',
      uuid: 'answer',
      message: {
        id: 'api-answer',
        role: 'assistant',
        content: [{ type: 'text', text: 'Summary' }],
      },
    },
    events,
  );
  receiveClaudeMessage(session, resultFrame(STEER), events);

  expect(items.map(({ item }) => [item.kind, item.turnId])).toStrictEqual([
    ['user-message', STEER],
    ['agent-message', STEER],
  ]);
  // the operator's steer started it, under its own UUID
  expect(observed.map(({ kind, nativeTurnId }) => [kind, nativeTurnId])).toStrictEqual([
    ['turn-completed', INPUT],
    ['turn-started', STEER],
    ['turn-completed', STEER],
  ]);
  expect(session.nativeTurn).toBeUndefined();
});

test('a steer replayed before the previous result can complete the following native turn once', () => {
  const session = createSession();
  const { events } = createEvents();
  const observed: { kind: string; nativeTurnId?: string }[] = [];
  events.observe = (observation) => observed.push(observation);
  const settled = addSteer(session);
  receiveClaudeMessage(session, userFrame(STEER, 'Continue after the final answer.'), events);
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  const output = {
    type: 'assistant',
    session_id: 'session',
    uuid: 'next-answer',
    message: {
      id: 'next-api-answer',
      role: 'assistant',
      content: [{ type: 'text', text: 'Completed follow-up.' }],
    },
  };
  receiveClaudeMessage(session, output, events);
  const nativeTurnId = session.nativeTurn!.id;
  receiveClaudeMessage(session, resultFrame(STEER), events);
  expect(settled).toStrictEqual({ turnId: INPUT });
  expect(session.nativeTurn).toBeUndefined();
  expect(observed.map(({ kind, nativeTurnId }) => [kind, nativeTurnId])).toStrictEqual([
    ['turn-completed', INPUT],
    ['turn-started', nativeTurnId],
    ['turn-completed', nativeTurnId],
  ]);
  // consuming the replay cannot make a duplicate result authoritative for a later turn
  receiveClaudeMessage(session, { ...output, uuid: 'later-answer' }, events);
  expectToThrowCode(
    () => receiveClaudeMessage(session, resultFrame(STEER), events),
    'JG_AGENT_HQ_CLAUDE_FAILED',
  );
});

test('a following native turn still refuses a result whose input was never replayed in this session', () => {
  const session = createSession();
  const { events } = createEvents();
  addSteer(session);
  receiveClaudeMessage(session, userFrame(STEER, 'Known steering input.'), events);
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  receiveClaudeMessage(
    session,
    {
      type: 'assistant',
      session_id: 'session',
      uuid: 'native-answer',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Native follow-up.' }] },
    },
    events,
  );
  expectToThrowCode(
    () =>
      receiveClaudeMessage(session, resultFrame('33333333-3333-4333-8333-333333333333'), events),
    'JG_AGENT_HQ_CLAUDE_FAILED',
  );
});

test('replayed steering identities remain bounded and retain the newest exact replay', () => {
  const session = createSession();
  const { events } = createEvents();
  let newest = '';
  for (let index = 0; index < 256; index++) {
    newest = `44444444-4444-4444-8444-${index.toString(16).padStart(12, '0')}`;
    addSteer(session, newest);
    receiveClaudeMessage(session, userFrame(newest, 'Known input.'), events);
  }
  expect(session.replayedSteers?.size).toBe(64);
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  receiveClaudeMessage(
    session,
    {
      type: 'assistant',
      session_id: 'session',
      uuid: 'bounded-follow-up',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Final answer.' }] },
    },
    events,
  );
  receiveClaudeMessage(session, resultFrame(newest), events);
  expect(session.nativeTurn).toBeUndefined();
});

test('a new explicit input retires the preceding steering replay identities', () => {
  const session = createSession();
  const { events } = createEvents();
  addSteer(session);
  receiveClaudeMessage(session, userFrame(STEER, 'Previous steering input.'), events);
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  const next = createSession();
  session.input = {
    ...next.input!,
    id: '55555555-5555-4555-8555-555555555555',
    isAcknowledged: false,
  };
  receiveClaudeMessage(session, userFrame(session.input.id, 'New explicit input.'), events);
  expect(session.replayedSteers?.size).toBe(0);
  receiveClaudeMessage(session, resultFrame(session.input.id), events);
  receiveClaudeMessage(
    session,
    {
      type: 'assistant',
      session_id: 'session',
      uuid: 'later-native-turn',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Later work.' }] },
    },
    events,
  );
  expectToThrowCode(
    () => receiveClaudeMessage(session, resultFrame(STEER), events),
    'JG_AGENT_HQ_CLAUDE_FAILED',
  );
});

test.each([
  [2, 'before', false],
  [2, 'after', false],
  [3, 'before', false],
  [3, 'after', false],
  [2, 'before', true],
  [2, 'after', true],
  [3, 'before', true],
  [3, 'after', true],
] as const)(
  '%d queued steers replay %s results with saved acknowledgement %s across long turns',
  (count, ordering, isSaved) => {
    vi.useFakeTimers();
    const session = createSession();
    const { events } = createEvents();
    const ids = [
      STEER,
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    ].slice(0, count);
    const settled = ids.map((id) => addSteer(session, id));
    if (isSaved) for (const steer of session.steers.values()) steer.isAcknowledged = true;
    receiveClaudeMessage(session, resultFrame(INPUT), events);
    receiveClaudeMessage(session, userFrame(ids[0]!, 'First follow-up'), events);
    for (let index = 1; index < ids.length; index++) {
      vi.advanceTimersByTime(60_000);
      expect(session.steers.has(ids[index]!)).toBe(true);
      expect(settled.every((entry) => entry.error === undefined)).toBe(true);
      if (ordering === 'before')
        receiveClaudeMessage(session, userFrame(ids[index]!, 'Next follow-up'), events);
      receiveClaudeMessage(session, resultFrame(ids[index - 1]!), events);
      if (ordering === 'after')
        receiveClaudeMessage(session, userFrame(ids[index]!, 'Next follow-up'), events);
      receiveClaudeMessage(
        session,
        {
          type: 'assistant',
          uuid: 'following-answer',
          session_id: 'session',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Following answer' }] },
        },
        events,
      );
    }
    receiveClaudeMessage(session, resultFrame(ids.at(-1)!), events);
    expect(session.nativeTurn).toBeUndefined();
    expect(session.steers.size).toBe(0);
    expect(settled).toStrictEqual(ids.map(() => ({ turnId: INPUT })));
  },
);

test('a history-confirmed steer survives idle expiry until live replay and shutdown clears retained identities', () => {
  vi.useFakeTimers();
  const session = createSession();
  const { events } = createEvents();
  addSteer(session);
  session.steers.get(STEER)!.isAcknowledged = true;
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  vi.advanceTimersByTime(60_000);
  expect(session.steers.has(STEER)).toBe(true);
  failSteers(session);
  expect(session.steers.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

test('autonomous work restarts the full idle deadline for steers of earlier turns', () => {
  vi.useFakeTimers();
  const session = createSession();
  const { events } = createEvents();
  const settled = addSteer(session);
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  vi.advanceTimersByTime(29_999);
  receiveClaudeMessage(
    session,
    {
      type: 'assistant',
      uuid: 'native-answer',
      session_id: 'session',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Background continuation' }] },
    },
    events,
  );
  vi.advanceTimersByTime(60_000);
  expect(settled).toStrictEqual({});
  receiveClaudeMessage(session, resultFrame(session.nativeTurn!.id), events);
  vi.advanceTimersByTime(29_999);
  expect(settled).toStrictEqual({});
  vi.advanceTimersByTime(1);
  expect(settled.error).toMatchObject({ code: 'JG_AGENT_HQ_CLAUDE_FAILED' });
});

test('result rejection diagnostics contain bounded UUID metadata without native content', () => {
  const session = createSession();
  const { events } = createEvents();
  const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    for (let index = 0; index < 256; index++)
      addSteer(session, `44444444-4444-4444-8444-${index.toString(16).padStart(12, '0')}`);
    session.nativeTurn = {
      id: '55555555-5555-4555-8555-555555555555',
      interruptRequested: false,
      hasInterruptionMarker: false,
    };
    expectToThrowCode(
      () =>
        receiveClaudeMessage(
          session,
          {
            ...resultFrame(STEER),
            subtype: 'PRIVATE_SUBTYPE_é🔐−短',
            result: 'PRIVATE_NATIVE_BODY',
            num_turns: 12,
            duration_api_ms: 42,
            usage: { extra: 'PRIVATE_USAGE' },
            secret: 'PRIVATE_TOKEN',
          },
          events,
        ),
      'JG_AGENT_HQ_CLAUDE_FAILED',
    );
    const diagnostic = JSON.parse(spy.mock.calls[0]![1] as string) as {
      reason: string;
      userMessageUuid: string;
      pendingSteerIds: string[];
      pendingSteerCount: number;
    };
    expect(diagnostic).toMatchObject({
      reason: 'input-mismatch',
      userMessageUuid: STEER,
      hasUserMessageUuid: true,
      subtype: null,
      subtypeFingerprint: '12cb29403d58ef6980ab0cae793afbdc3660e23a412da15db049be18ae8e481c',
      isError: false,
      numTurns: 12,
      hasDurationApiMs: true,
      hasUsage: true,
    });
    expect(diagnostic.pendingSteerIds).toHaveLength(64);
    expect(diagnostic.pendingSteerCount).toBe(256);
    expect(JSON.stringify(spy.mock.calls)).not.toContain('PRIVATE_');
  } finally {
    spy.mockRestore();
    failSteers(session);
  }
});

test('an empty result preserves the continuous idle deadline and exact steer replays', () => {
  vi.useFakeTimers();
  const session = createSession();
  const { events } = createEvents();
  const settled = addSteer(session);
  const replayed = '55555555-5555-4555-8555-555555555555';
  session.replayedSteers = new Set([replayed]);
  receiveClaudeMessage(session, resultFrame(INPUT), events);
  const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    vi.advanceTimersByTime(29_999);
    receiveClaudeMessage(session, emptyResult, events);
    expect(settled).toStrictEqual({});
    expect(session.replayedSteers).toStrictEqual(new Set([replayed]));
    vi.advanceTimersByTime(1);
    expect(settled.error).toMatchObject({ code: 'JG_AGENT_HQ_CLAUDE_FAILED' });
  } finally {
    diagnostic.mockRestore();
  }
});

test('a steer Claude never replays fails 30 seconds after the turn it named ended', () => {
  vi.useFakeTimers();
  const session = createSession();
  const { events } = createEvents();
  const settled = addSteer(session);

  receiveClaudeMessage(session, resultFrame(INPUT), events);
  vi.advanceTimersByTime(29_999);
  expect(settled).toStrictEqual({});
  vi.advanceTimersByTime(1);

  expect(settled.error).toMatchObject({ code: 'JG_AGENT_HQ_CLAUDE_FAILED' });
  expect(session.steers.size).toBe(0);
});

test("Claude's background command reports set the session's count, and report each change once", () => {
  const session = createSession();
  const { events } = createEvents();
  const counts: [string, number][] = [];
  events.background = (nativeId, count) => counts.push([nativeId, count]);
  const report = (tasks: unknown[]) =>
    receiveClaudeMessage(
      session,
      { type: 'system', session_id: 'session', subtype: 'background_tasks_changed', tasks },
      events,
    );
  const task = { task_id: 'task-1', run_id: 'run-1', description: 'e2e', task_type: 'local_bash' };

  report([task]);
  report([task]);
  report([]);

  expect(counts).toStrictEqual([
    ['session', 1],
    ['session', 0],
  ]);
  expect(session.backgroundTaskCount).toBe(0);
});
