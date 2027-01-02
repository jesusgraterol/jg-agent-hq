import { expect, test } from 'vitest';

import { LiveItemsSchema } from '../../contracts/index.js';
import { limitItemText, toActivity } from '../../sessions/index.js';
import { LiveItems } from './index.js';
import { nativeProvenance } from '../../sessions/evidence/index.js';

const item = {
  nativeId: 'item',
  turnId: 'turn',
  kind: 'agent-message' as const,
  nativeType: 'agentMessage',
  text: 'hello',
  isTruncated: false,
  phase: null,
  parts: [],
  provenance: nativeProvenance('agent-message'),
  createdAt: null,
};

test('saved text cannot flush complete async choices until the structured metadata matches', () => {
  const live = new LiveItems();
  const question = {
    ...item,
    asyncInput: {
      delivery: 'async' as const,
      state: 'available' as const,
      questions: [{ title: 'Choose', options: ['A', 'B'] }],
    },
  };
  live.put('thread', question, false);
  const active = live.read('thread').data[0]!;
  expect(limitItemText(active, 1)).toStrictEqual({ ...question, text: '', state: 'active' });
  live.put('thread', question, true);
  live.reconcile('codex', 'thread', [item]);
  expect(live.read('thread').data).toHaveLength(1);
  live.reconcile('codex', 'thread', [
    {
      ...question,
      asyncInput: { ...question.asyncInput, questions: [{ title: 'Choose', options: ['A', 'C'] }] },
    },
  ]);
  expect(live.read('thread').data).toHaveLength(1);
  live.reconcile('codex', 'thread', [structuredClone(question)]);
  expect(live.read('thread').data).toStrictEqual([]);
});

test.each([
  ['claude', 'agent-message', 'assistant', null],
  ['claude', 'tool', 'assistant', null],
  ['claude', 'tool', 'tool-result', 'succeeded'],
  ['claude', 'file-change', 'tool-result', 'succeeded'],
  ['codex', 'agent-message', 'agentMessage', null],
] as const)(
  '%s %s (%s) reconciles output UUIDs across saved turn groupings only for Claude',
  (provider, kind, nativeType, outcome) => {
    const live = new LiveItems();
    const output = {
      ...item,
      kind,
      nativeType,
      text: kind === 'agent-message' ? item.text : '',
      parts:
        kind === 'agent-message'
          ? []
          : [
              toActivity({
                kind: 'tool',
                label: 'Read',
                blockIndex: 0,
                callId: 'tool',
                role: outcome ? 'result' : 'call',
                status: outcome ? 'completed' : 'running',
                outcome,
              }),
            ],
    };
    live.put('thread', output, true);
    live.put('other-thread', output, true);
    const before = live.read('thread');
    live.reconcile(provider, 'thread', [{ ...output, turnId: 'saved-input-turn' }]);
    expect(live.read('thread').data).toStrictEqual(
      provider === 'claude' ? [] : [{ ...output, state: 'awaiting-flush' }],
    );
    expect(live.read('thread', before.revision).unchanged).toBe(provider !== 'claude');
    expect(live.read('other-thread').data).toStrictEqual([{ ...output, state: 'awaiting-flush' }]);
  },
);

test.each(['active', 'uuid', 'body', 'kind', 'type', 'input-turn'])(
  'Claude does not flush different or unfinished saved output: %s',
  (scenario) => {
    const live = new LiveItems();
    const output = {
      ...item,
      kind: scenario === 'input-turn' ? ('user-message' as const) : item.kind,
      nativeType: 'assistant',
    };
    live.put('thread', output, scenario !== 'active');
    const before = live.read('thread');
    live.reconcile('claude', 'thread', [
      {
        ...output,
        turnId: 'saved-input-turn',
        nativeId: scenario === 'uuid' ? 'different-message' : output.nativeId,
        text: scenario === 'body' ? 'different text' : output.text,
        kind: scenario === 'kind' ? 'notice' : output.kind,
        nativeType: scenario === 'type' ? 'tool-result' : output.nativeType,
      },
    ]);
    expect(live.read('thread', before.revision)).toMatchObject({
      unchanged: true,
    });
    expect(live.read('thread').data).toStrictEqual([
      scenario === 'active'
        ? { ...output, text: '', state: 'active' }
        : { ...output, state: 'awaiting-flush' },
    ]);
  },
);

test('one writing transition hides appends from snapshots and notifications until completion', () => {
  let changes = 0;
  const live = new LiveItems(() => changes++);
  live.open('thread');
  live.put('thread', item, false);
  const first = live.read('thread');
  expect(first.data).toStrictEqual([{ ...item, text: '', state: 'active' }]);
  for (const chunk of [' world', '😀'.repeat(40_000), 'tail'])
    live.append('thread', 'turn', 'item', chunk);
  expect(changes).toBe(2);
  expect(live.read('thread')).toStrictEqual(first);
  expect(live.read('thread', first.revision)).toStrictEqual({
    revision: first.revision,
    unchanged: true,
    data: [],
    hasGap: false,
    backgroundCommands: 0,
  });
  expect(LiveItemsSchema.safeParse(first).success).toBe(true);
  expect(
    LiveItemsSchema.safeParse({ ...first, data: [{ ...item, state: 'active' }] }).success,
  ).toBe(false);
  const answer = { ...item, text: 'hello world' };
  live.put('thread', answer, true);
  live.completeTurn('thread', 'turn');
  expect(changes).toBe(3);
  const completed = live.read('thread', first.revision);
  expect(completed.data).toStrictEqual([{ ...answer, state: 'awaiting-flush' }]);
  live.reconcile('codex', 'thread', [answer]);
  const flushed = live.read('thread', completed.revision);
  expect(flushed.unchanged).toBe(false);
  expect(flushed.data).toStrictEqual([]);
});

test.each(['gap', 'turn change', 'eviction', 'clear'])(
  '%s retires the writing marker without reviving it on a late delta',
  (reason) => {
    const live = new LiveItems();
    live.open('thread');
    live.put('thread', item, false);
    const before = live.read('thread');
    if (reason === 'gap') live.markGap('thread');
    if (reason === 'turn change') live.startTurn('thread', 'new-turn');
    if (reason === 'eviction') for (let index = 0; index < 32; index++) live.open('other-' + index);
    if (reason === 'clear') live.clear();
    const after = live.read('thread', before.revision);
    expect(after.unchanged).toBe(false);
    expect(after.data).toStrictEqual([]);
    expect(after.hasGap).toBe(reason !== 'turn change');
    live.append('thread', 'turn', 'item', 'late');
    expect(live.read('thread')).toStrictEqual(after);
  },
);

test('keeps each provisional tool start through reordered Claude wrappers and reconnect', () => {
  const live = new LiveItems();
  const call = (callId: string, startedAt: number, blockIndex: number) =>
    toActivity({
      kind: 'tool',
      label: 'Read',
      role: 'call',
      callId,
      startedAt,
      blockIndex,
      status: 'running',
    });
  const record = { ...item, kind: 'tool' as const, nativeType: 'assistant', text: '' };
  live.open('thread');
  live.put('thread', { ...record, nativeId: 'a', parts: [call('one', 10, 2)] }, false);
  live.put('thread', { ...record, nativeId: 'b', parts: [call('two', 20, 4)] }, false);
  live.put('thread', { ...record, parts: [call('two', 30, 0), call('one', 30, 1)] }, true, [
    'a',
    'b',
  ]);
  expect(live.read('thread').data).toMatchObject([
    { nativeId: 'item', parts: [call('two', 20, 0), call('one', 10, 1)] },
  ]);
});

test('a mixed Claude record keeps real steps and shares one Unicode prose budget only on completion', () => {
  const live = new LiveItems();
  const step = toActivity({
    kind: 'command',
    label: 'Test',
    role: 'call',
    blockIndex: 1,
    status: 'running',
    preview: 'a'.repeat(300),
  });
  const mixed = {
    ...item,
    kind: 'tool' as const,
    nativeType: 'assistant',
    text: '',
    parts: [
      { kind: 'text' as const, text: 'abc', blockIndex: 0 },
      step,
      { kind: 'text' as const, text: '😀xyz', blockIndex: 2 },
    ],
  };
  live.open('thread');
  live.put('thread', mixed, false);
  expect(live.read('thread').data).toStrictEqual([{ ...mixed, parts: [step], state: 'active' }]);
  live.put('thread', mixed, true);
  const snapshot = live.read('thread');
  expect(limitItemText(snapshot.data[0]!, 4)).toStrictEqual({
    ...mixed,
    isTruncated: true,
    state: 'awaiting-flush',
    parts: [
      mixed.parts[0],
      { ...step, preview: 'aaaa', isPreviewCut: true },
      { kind: 'text', blockIndex: 2, text: '' },
    ],
  });
  expect(snapshot.data[0]?.parts).toStrictEqual(mixed.parts);
  live.reconcile('claude', 'thread', [mixed]);
  expect(live.read('thread').data).toStrictEqual([]);
});

test.each(['command', 'read', 'search'] as const)(
  '%s command deltas update the preview until the cut and keep the writing marker',
  (kind) => {
    const live = new LiveItems();
    const command = toActivity({
      kind,
      label: 'Run tests',
      role: 'step',
      status: 'running',
      blockIndex: 0,
    });
    live.open('thread');
    live.put(
      'thread',
      {
        ...item,
        kind: 'command',
        nativeType: 'commandExecution',
        nativeId: 'tool',
        text: '',
        parts: [command],
      },
      false,
    );
    live.put('thread', item, false);
    const first = live.read('thread');
    live.append('thread', 'turn', 'tool', 'abc'.repeat(100));
    const cut = live.read('thread', first.revision);
    expect(cut.data).toMatchObject([
      { parts: [{ preview: 'abc'.repeat(85) + 'a', isPreviewCut: true }] },
      { text: '', state: 'active' },
    ]);
    live.append('thread', 'turn', 'tool', 'more');
    expect(live.read('thread')).toStrictEqual(cut);
    live.startTurn('thread', 'turn');
    expect(live.read('thread')).toStrictEqual(cut);
  },
);

test('provenance invalidation revises only a retained window with an identifiable user input', () => {
  const live = new LiveItems();
  live.open('thread');
  const empty = live.read('thread');
  live.invalidateProvenance('thread');
  expect(live.read('thread', empty.revision).unchanged).toBe(true);
  live.put('thread', item, true);
  const assistant = live.read('thread');
  live.invalidateProvenance('thread');
  expect(live.read('thread', assistant.revision).unchanged).toBe(true);
  live.put(
    'thread',
    {
      ...item,
      nativeId: 'input',
      kind: 'user-message',
      provenance: nativeProvenance('user-message', 'native-input', 'hello'),
    },
    true,
  );
  live.open('other-thread');
  const other = live.read('other-thread');
  const before = live.read('thread');
  live.invalidateProvenance('thread');
  const after = live.read('thread', before.revision);
  expect(after.revision).toBeGreaterThan(before.revision);
  expect(after.data).toStrictEqual(before.data);
  expect(live.read('other-thread', other.revision).unchanged).toBe(true);
});

const commandStep = toActivity({
  kind: 'command',
  role: 'step',
  status: 'completed',
  blockIndex: 0,
  command: 'pnpm test',
  label: 'Run command',
  preview: 'passed',
  outcome: 'succeeded',
});

test('a different Claude call, block position or result cannot flush a parallel sibling', () => {
  const live = new LiveItems();
  const first = { ...commandStep, role: 'result' as const, callId: 'first' };
  const second = { ...first, blockIndex: 1, callId: 'second', outcome: 'failed' as const };
  const output = {
    ...item,
    kind: 'tool' as const,
    nativeType: 'tool-result',
    text: '',
    parts: [first, second],
  };
  live.put('thread', output, true);
  const saved = { ...output, turnId: 'saved' };
  for (const changed of [{ callId: 'first' }, { blockIndex: 3 }, { outcome: first.outcome }]) {
    live.reconcile('claude', 'thread', [{ ...saved, parts: [first, { ...second, ...changed }] }]);
    expect(live.read('thread').data).toStrictEqual([{ ...output, state: 'awaiting-flush' }]);
  }
  live.reconcile('claude', 'thread', [saved]);
  expect(live.read('thread').data).toStrictEqual([]);
});

test('a finished command whose saved output the provider shortened is no longer awaiting flush', () => {
  const live = new LiveItems();
  const command = {
    ...item,
    kind: 'command' as const,
    nativeType: 'commandExecution',
    text: '',
    parts: [
      {
        ...commandStep,
        command: 'cat README.md',
        preview: 'line\n'.repeat(50),
        isPreviewCut: true,
      },
    ],
  };
  live.open('thread');
  live.put('thread', command, true);
  live.reconcile('codex', 'thread', [
    {
      ...command,
      parts: [
        {
          ...command.parts[0]!,
          preview: 'line\n... command output truncated for persistence ...\nline\n',
          isPreviewCut: false,
        },
      ],
    },
  ]);
  expect(live.read('thread').data).toStrictEqual([]);
});

test.each([
  ['still running', null],
  ['ended otherwise', 'failed'],
] as const)('a finished command stays awaiting flush when its saved copy is %s', (_, outcome) => {
  const live = new LiveItems();
  const command = {
    ...item,
    kind: 'command' as const,
    nativeType: 'commandExecution',
    text: '',
    parts: [commandStep],
  };
  live.open('thread');
  live.put('thread', command, true);
  live.reconcile('codex', 'thread', [
    { ...command, parts: [{ ...commandStep, preview: '', outcome }] },
  ]);
  expect(live.read('thread').data).toStrictEqual([{ ...command, state: 'awaiting-flush' }]);
});

test('host provenance enrichment does not keep an already persisted native body awaiting flush', () => {
  const live = new LiveItems();
  const input = {
    ...item,
    kind: 'user-message' as const,
    nativeType: 'userMessage',
    provenance: nativeProvenance('user-message', 'native-input'),
  };
  live.open('thread');
  live.put('thread', input, true);
  live.reconcile('codex', 'thread', [
    {
      ...input,
      provenance: {
        ...input.provenance,
        source: 'host-action',
        actionId: '00000000-0000-4000-8000-000000000001',
      },
    },
  ]);
  expect(live.read('thread').data).toStrictEqual([]);
});

test.each(['matching', 'source', 'hash', 'turn', 'body', 'kind'])(
  'Claude queued history reconciles its live replay only with matching identity: %s',
  (scenario) => {
    const live = new LiveItems();
    const input = {
      ...item,
      nativeId: 'source-uuid',
      nativeType: 'user',
      kind: 'user-message' as const,
      provenance: nativeProvenance('user-message', 'source-uuid', item.text),
    };
    live.put('thread', input, true);
    live.reconcile('claude', 'thread', [
      {
        ...input,
        nativeId: 'saved-graph-uuid',
        nativeType: 'user',
        turnId: scenario === 'turn' ? 'another-turn' : input.turnId,
        text: scenario === 'body' ? 'another body' : input.text,
        kind: scenario === 'kind' ? 'notice' : input.kind,
        provenance: {
          ...input.provenance,
          nativeInputId: scenario === 'source' ? 'another-source' : input.provenance.nativeInputId,
          nativeInputSha256:
            scenario === 'hash' ? 'another-hash' : input.provenance.nativeInputSha256,
        },
      },
    ]);
    expect(live.read('thread').data).toStrictEqual(
      scenario === 'matching' ? [] : [{ ...input, state: 'awaiting-flush' }],
    );
  },
);

test('a message its turn ended before the provider finished goes once history holds that turn', () => {
  const live = new LiveItems();
  const answer = { ...item, nativeId: 'answer', text: 'The answer, after the steer' };
  live.open('thread');
  live.put('thread', item, false);
  live.put('thread', answer, true);
  live.completeTurn('thread', 'turn');
  // a page of another turn says nothing about this one
  live.reconcile('claude', 'thread', [{ ...item, nativeId: 'earlier', turnId: 'earlier-turn' }]);
  expect(live.read('thread').data).toStrictEqual([{ ...answer, state: 'awaiting-flush' }]);
  // the prompt saved before the answer leaves the finished answer waiting for its own copy
  live.reconcile('claude', 'thread', [{ ...item, nativeId: 'prompt', kind: 'user-message' }]);
  expect(live.read('thread').data).toStrictEqual([{ ...answer, state: 'awaiting-flush' }]);
  live.reconcile('claude', 'thread', [answer]);
  expect(live.read('thread').data).toStrictEqual([]);
});

test('an interrupt ends writing immediately and keeps private capture until that turn is saved', () => {
  const live = new LiveItems();
  live.open('thread');
  live.put('thread', item, false);
  live.completeTurn('thread', 'turn');
  const cut = live.read('thread');
  expect(cut.data).toStrictEqual([]);
  live.reconcile('codex', 'thread', [{ ...item, turnId: 'other' }]);
  expect(live.awaitsFlush('thread', 'turn')).toBe(true);
  live.reconcile('codex', 'thread', [{ ...item, nativeId: 'prompt', kind: 'user-message' }]);
  expect(live.awaitsFlush('thread', 'turn')).toBe(false);
  expect(live.read('thread')).toStrictEqual(cut);
});

test("a turn awaits flush while its window holds a finished item no history page held, and not another turn's", () => {
  const live = new LiveItems();
  live.open('thread');
  expect(live.awaitsFlush('thread', 'turn')).toBe(false);
  // an item still streaming isn't saved yet
  live.put('thread', item, false);
  expect(live.awaitsFlush('thread', 'turn')).toBe(false);
  live.put('thread', { ...item, nativeId: 'other', turnId: 'other-turn' }, true);
  expect(live.awaitsFlush('thread', 'turn')).toBe(false);
  live.put('thread', item, true);
  expect(live.awaitsFlush('thread', 'turn')).toBe(true);
  live.reconcile('codex', 'thread', [item]);
  expect(live.awaitsFlush('thread', 'turn')).toBe(false);
  expect(live.awaitsFlush('missing', 'turn')).toBe(false);
});

test('an unfinished message the provider finishes after its turn ended waits for its saved copy', () => {
  const live = new LiveItems();
  live.open('thread');
  live.put('thread', item, false);
  live.completeTurn('thread', 'turn');
  live.put('thread', { ...item, text: 'hello world' }, true);
  live.reconcile('codex', 'thread', [{ ...item, nativeId: 'prompt', kind: 'user-message' }]);
  expect(live.read('thread').data).toStrictEqual([
    { ...item, text: 'hello world', state: 'awaiting-flush' },
  ]);
});

test('the background command count is part of the window: a change invalidates the revision', () => {
  const live = new LiveItems();
  expect(live.read('thread').backgroundCommands).toBe(0);
  live.setBackgroundCommands('thread', 2);
  const started = live.read('thread');
  expect(started.backgroundCommands).toBe(2);
  // the same count changes nothing
  live.setBackgroundCommands('thread', 2);
  expect(live.read('thread', started.revision).unchanged).toBe(true);
  live.setBackgroundCommands('thread', 0);
  expect(live.read('thread', started.revision)).toMatchObject({
    unchanged: false,
    backgroundCommands: 0,
  });
});

test('background counts read without copying a window, and only sessions that run commands are listed', () => {
  const live = new LiveItems();
  expect(live.backgroundCommandsOf('thread')).toBe(0);
  live.setBackgroundCommands('thread', 2);
  live.setBackgroundCommands('other', 0);
  expect(live.backgroundCommandsOf('thread')).toBe(2);
  expect(live.backgroundKeys()).toStrictEqual(['thread']);
  live.setBackgroundCommands('thread', 0);
  expect(live.backgroundKeys()).toStrictEqual([]);
});

test('a message sent while a turn ran leaves once history holds the queued record that names it, and only with its text', () => {
  const steer = {
    ...item,
    nativeId: 'steer-input',
    kind: 'user-message' as const,
    nativeType: 'user',
    text: 'also check the docs',
    provenance: nativeProvenance('user-message', 'steer-input', 'also check the docs'),
  };
  // Claude Code saves the message as a queued command attachment under its own record ID
  const saved = {
    ...steer,
    nativeId: 'queued-attachment',
    provenance: nativeProvenance('user-message', 'steer-input', 'also check the docs'),
  };
  const live = new LiveItems();
  live.put('thread', steer, true);
  const before = live.read('thread');
  live.reconcile('claude', 'thread', [{ ...saved, text: 'another message' }]);
  expect(live.read('thread', before.revision).unchanged).toBe(true);
  live.reconcile('claude', 'thread', [
    { ...saved, provenance: nativeProvenance('user-message', 'other') },
  ]);
  expect(live.read('thread', before.revision).unchanged).toBe(true);
  live.reconcile('claude', 'thread', [saved]);
  expect(live.read('thread', before.revision)).toMatchObject({ unchanged: false, data: [] });
});
