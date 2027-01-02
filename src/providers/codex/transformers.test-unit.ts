import { expect, test } from 'vitest';

import { toHistoryItem, toSessionState } from './index.js';
import { toItemDetail } from './transformers.js';

test('explicit asynchronous questions retain their ordered native contract', () => {
  expect(
    toHistoryItem({
      turnId: 'turn',
      item: {
        id: 'question',
        type: 'agentMessage',
        delivery: 'async',
        text: 'Which environment?',
        questions: [
          { title: 'Which environment?', options: ['Staging', 'Production'], future: true },
          { title: 'Any constraints?', options: null },
          { title: 'Any details?' },
          { title: 'Anything else?', options: [] },
        ],
      },
    }),
  ).toMatchObject({
    nativeId: 'question',
    turnId: 'turn',
    asyncInput: {
      delivery: 'async',
      state: 'available',
      questions: [
        { title: 'Which environment?', options: ['Staging', 'Production'] },
        { title: 'Any constraints?' },
        { title: 'Any details?' },
        { title: 'Anything else?', options: [] },
      ],
    },
  });
});

test.each([{}, { questions: null }])(
  'asynchronous notices with question fields %o retain their text without question metadata',
  (questionFields) => {
    const item = toHistoryItem({
      turnId: 'turn',
      item: {
        id: 'notice',
        type: 'agentMessage',
        delivery: 'async',
        text: 'The checks are running.',
        ...questionFields,
      },
    });
    expect(item).toMatchObject({ kind: 'agent-message', text: 'The checks are running.' });
    expect(item).not.toHaveProperty('asyncInput');
  },
);

test.each([
  [[], 'invalid'],
  [[{ title: '' }], 'invalid'],
  [[{ title: 'x'.repeat(8193) }], 'invalid'],
  [[{ title: 'Pick one', options: [1] }], 'invalid'],
  [[{ title: 'Pick one', options: 'Staging' }], 'invalid'],
  [Array.from({ length: 33 }, () => ({ title: 'Question' })), 'invalid'],
  [[{ title: 'Pick one', options: Array.from({ length: 33 }, () => 'Choice') }], 'invalid'],
  [[{ title: '🐈'.repeat(4096), options: ['🐈'.repeat(4096)] }], 'too-large'],
  [[{ title: '\u0000'.repeat(8192) }], 'too-large'],
])(
  'explicit async metadata %o is unavailable (%s) without losing its text',
  (questions, reason) => {
    expect(
      toHistoryItem({
        turnId: 'turn',
        item: {
          id: 'question',
          type: 'agentMessage',
          delivery: 'async',
          text: 'Question preview',
          questions,
        },
      }),
    ).toMatchObject({
      text: 'Question preview',
      asyncInput: { state: 'unavailable', delivery: 'async', reason },
    });
  },
);

test('ordinary prose and a questions field without explicit async delivery acquire no async semantics', () => {
  const item = toHistoryItem({
    turnId: 'turn',
    item: {
      id: 'message',
      type: 'agentMessage',
      text: 'Which environment?',
      questions: [{ title: 'Which environment?' }],
    },
  });
  expect(item).not.toHaveProperty('asyncInput');
});

test.each(['commentary', 'final_answer'] as const)(
  'message phase %s survives projection',
  (phase) => {
    expect(
      toHistoryItem({
        turnId: 'turn',
        item: { id: 'item', type: 'agentMessage', text: 'Ready', phase },
      }),
    ).toMatchObject({ phase, text: 'Ready', parts: [] });
  },
);

test.each([
  ['/bin/bash -lc \'cd /workspace && cat "my file"\'', 'cat "my file"'],
  ["bash -c 'cd /workspace && one && two'", 'cd /workspace && one && two'],
  ['cd "my dir" && ls', 'ls'],
  ['cd "$ROOT" && ls', 'cd "$ROOT" && ls'],
  ["sh -c 'printf hi' extra", "sh -c 'printf hi' extra"],
  ["bash -lc 'echo '\\''hello'\\'''", "echo 'hello'"],
  ['cd music || exit', 'cd music || exit'],
  ['echo x; cd next', 'echo x; cd next'],
])('display command %s preserves exact detail', (command, display) => {
  const entry = {
    turnId: 'turn',
    item: {
      type: 'commandExecution',
      id: 'one',
      command,
      status: 'inProgress',
      commandActions: [{ type: 'unknown' }],
    },
  };
  expect(toHistoryItem(entry)?.parts).toMatchObject([
    { kind: 'command', command: display, status: 'running', startedAt: null, durationMs: null },
  ]);
  expect(toItemDetail(entry, 0).command).toMatchObject({ command, output: null });
});

test('native command actions and tool titles label work without other arguments', () => {
  const item = {
    type: 'commandExecution',
    id: 'one',
    status: 'completed',
    command: 'cat file',
    commandActions: [{ type: 'read', name: 'file', path: '/dir/file' }],
  };
  expect(
    toHistoryItem({ turnId: 't', item, startedAtMs: 10, completedAtMs: 30 })?.parts,
  ).toMatchObject([
    {
      kind: 'read',
      label: 'Read file',
      path: '/dir/file',
      startedAt: 10,
      durationMs: 20,
      status: 'completed',
      outcome: 'succeeded',
    },
  ]);
  const tool = {
    ...item,
    type: 'dynamicToolCall',
    tool: 'download',
    arguments: { title: 'Read the logs', password: 'private input' },
  };
  const row = toHistoryItem({ turnId: 't', item: tool });
  expect(row?.parts).toMatchObject([{ label: 'Read the logs', kind: 'tool' }]);
  expect(JSON.stringify(row)).not.toContain('private input');
});

test('opening a web search preserves the query beyond the row preview', () => {
  const query = 'term '.repeat(60) + '"quoted"\n😀';
  const entry = { turnId: 'turn', item: { id: 'search', type: 'webSearch', query } };
  expect(toHistoryItem(entry)?.parts).toMatchObject([{ kind: 'search', isPreviewCut: true }]);
  expect(toItemDetail(entry, 0).tool).toMatchObject({
    name: 'webSearch',
    input: JSON.stringify({ query }),
    result: null,
  });
});

test('native MCP tool activity retains its identity, input and bounded output', () => {
  const item = toHistoryItem({
    turnId: 'turn',
    item: {
      id: 'call',
      type: 'mcpToolCall',
      server: 'docs',
      tool: 'lookup',
      status: 'completed',
      arguments: { query: 'protocol' },
      result: { content: '🧪'.repeat(40_000) },
    },
  })!;
  expect(item.kind).toBe('tool');
  expect(item.text).toBe('');
  expect(item.parts).toMatchObject([{ label: 'docs/lookup', isPreviewCut: true, role: 'step' }]);
  const [part] = item.parts;
  if (!part || part.kind === 'text') throw new Error('missing tool');
  expect(part.preview).toMatch(/^\{"content":"/);
  expect(part.preview).not.toMatch(/[\uD800-\uDBFF]$/);
  expect(
    toItemDetail(
      {
        turnId: 'turn',
        item: {
          id: 'call',
          type: 'mcpToolCall',
          server: 'docs',
          tool: 'lookup',
          status: 'completed',
          arguments: { query: 'protocol' },
          result: { content: '🧪'.repeat(40_000) },
        },
      },
      0,
    ).tool,
  ).toMatchObject({ input: '{"query":"protocol"}', isResultStartCut: true });
});

const present = (item: { type: string } & Record<string, unknown>) => {
  const presented = toHistoryItem({ turnId: 'turn', item: { id: 'item', ...item } });
  const step = presented?.parts.find((part) => part.kind !== 'text');
  return (
    presented && {
      kind: presented.kind,
      text: step?.preview ?? presented.text,
      callId: step?.callId ?? null,
      outcome: step?.outcome ?? null,
      files: step?.files ?? [],
    }
  );
};

test.each([
  ['userMessage', 1_700_000_001_123, 1_700_000_002_456, 1_700_000_001_123],
  ['agentMessage', 1_700_000_001_123, 1_700_000_002_456, 1_700_000_002_456],
  ['commandExecution', 1_700_000_001_123, 1_700_000_002_456, 1_700_000_002_456],
  ['userMessage', null, 1_700_000_002_456, 1_700_000_002_456],
  ['agentMessage', 1_700_000_001_123, null, 1_700_000_001_123],
  ['agentMessage', null, null, null],
  ['agentMessage', undefined, undefined, null],
  ['userMessage', 0, 1, 0],
])(
  'toHistoryItem(%s, started %s, completed %s) -> item time %s',
  { tags: ['full'] },
  (type, startedAtMs, completedAtMs, createdAt) => {
    const item =
      type === 'userMessage'
        ? { id: 'item', type, content: [{ type: 'text', text: 'Fix it' }] }
        : type === 'agentMessage'
          ? { id: 'item', type, text: 'Done' }
          : { id: 'item', type, command: 'ls', aggregatedOutput: '', status: 'completed' };
    expect(toHistoryItem({ turnId: 'turn', item, startedAtMs, completedAtMs })?.createdAt).toBe(
      createdAt,
    );
  },
);

test('item-embedded lifecycle times work without an entry timestamp', () => {
  expect(
    toHistoryItem({
      turnId: 'turn',
      item: {
        id: 'message',
        type: 'agentMessage',
        text: 'Done',
        startedAtMs: 1_700_000_001_123,
        completedAtMs: 1_700_000_002_456,
      },
    })?.createdAt,
  ).toBe(1_700_000_002_456);
});

test('entry times take precedence over embedded times of the same lifecycle phase', () => {
  expect(
    toHistoryItem({
      turnId: 'turn',
      startedAtMs: 100,
      completedAtMs: 200,
      item: {
        id: 'message',
        type: 'agentMessage',
        text: 'Done',
        startedAtMs: 10,
        completedAtMs: 20,
      },
    })?.createdAt,
  ).toBe(200);
});

test('reasoning is left out as it is read', () => {
  expect(present({ type: 'reasoning', summary: ['plan'], content: ['private'] })).toBeNull();
});

test.each([
  [{ type: 'contextCompaction' }, 'notice', ''],
  [
    { type: 'webSearch', query: 'zod strictObject', action: null, results: null },
    'tool',
    'zod strictObject',
  ],
  [{ type: 'imageView', path: '/workspace/screen.png' }, 'tool', '/workspace/screen.png'],
  [{ type: 'hookPrompt', fragments: [] }, 'unsupported', ''],
])('toHistoryItem(%o) -> %s', { tags: ['full'] }, (item, kind, text) => {
  expect(present(item)).toStrictEqual({ kind, text, callId: null, outcome: null, files: [] });
});

test.each([
  ['completed', 'succeeded'],
  ['failed', 'failed'],
  ['declined', 'failed'],
  ['inProgress', null],
  ['futureStatus', null],
])('a command with status %s -> %s', (status, outcome) => {
  expect(
    present({ type: 'commandExecution', command: 'ls', aggregatedOutput: 'a.ts', status })?.outcome,
  ).toBe(outcome);
});

test.each([
  ['mcpToolCall', 'completed', 'succeeded'],
  ['mcpToolCall', 'failed', 'failed'],
  ['dynamicToolCall', 'inProgress', null],
  ['fileChange', 'declined', 'failed'],
])('a %s with status %s -> %s', (type, status, outcome) => {
  expect(present({ type, status, tool: 'lookup', arguments: {}, changes: [] })?.outcome).toBe(
    outcome,
  );
});

test('a change of several files counts each file from its full diff', () => {
  const updated = Array.from({ length: 200 }, (_, index) => `+added line ${index}`);
  const item = present({
    type: 'fileChange',
    status: 'completed',
    changes: [
      {
        path: '/workspace/a.ts',
        kind: { type: 'update', move_path: null },
        diff: [
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1,2 +1,201 @@',
          ' kept',
          '-removed',
          ...updated,
        ].join('\n'),
      },
      { path: '/workspace/b.ts', kind: { type: 'add' }, diff: 'one\ntwo\nthree\n' },
      { path: '/workspace/c.ts', kind: { type: 'delete' }, diff: 'gone\n' },
    ],
  });
  expect(item?.files).toStrictEqual([
    { path: '/workspace/a.ts', added: 200, removed: 1 },
    { path: '/workspace/b.ts', added: 3, removed: 0 },
    { path: '/workspace/c.ts', added: 0, removed: 1 },
  ]);
  expect(item?.outcome).toBe('succeeded');
});

test.each([
  [{ type: 'active', activeFlags: [] }, 'running'],
  [{ type: 'active', activeFlags: ['waitingOnApproval'] }, 'waiting'],
  [{ type: 'active', activeFlags: ['waitingOnUserInput'] }, 'waiting'],
  [{ type: 'idle' }, 'idle'],
  [{ type: 'notLoaded' }, 'closed'],
  [{ type: 'systemError' }, 'failed'],
] as const)('toSessionState(%o) -> %s', (status, state) => {
  expect(
    toSessionState({
      ...status,
      activeFlags: 'activeFlags' in status ? [...status.activeFlags] : undefined,
    }),
  ).toBe(state);
});
