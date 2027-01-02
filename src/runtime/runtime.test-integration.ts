// @vitest-environment node
import { execFile, spawn } from 'node:child_process';
import { connect } from 'node:net';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Worker } from 'node:worker_threads';
import { expectToRejectCode } from 'jg-exception/testing';
import { hasErrorCode } from 'jg-exception';
import { acquireLock, inspectLock } from 'jg-locks';
import { createAgentHq, requestAgentHq, type IAgentHq } from 'jg-agent-hq';
import { HqResponseSchema, type IHqRequestInput } from 'jg-agent-hq/contracts';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';

import {
  installCodexFixture,
  leaveLock,
  waitForWarmUp,
  withClaudeRuntime,
  stateLocks,
  writeFixtureControl,
} from '../../scripts/test-support/index.js';

const execute = promisify(execFile);
const PidsSchema = z.object({ parent: z.number(), child: z.number() });
const CallsSchema = z.array(z.object({ method: z.string(), params: z.unknown().optional() }));

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) return false;
    throw error;
  }
};

/** Each real runtime is closed before its private fixture and native descendants are removed. */
const withRuntime = async (
  run: (fixture: {
    root: string;
    stateRoot: string;
    workspaceRoot: string;
    runtime: IAgentHq;
    control: (settings: Record<string, unknown>) => Promise<void>;
    request: (command: IHqRequestInput) => ReturnType<typeof requestAgentHq>;
  }) => Promise<void>,
  options: { codexDaemonLauncher?: string[] } = {},
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'jg-hq-runtime-'));
  const workspaceRoot = join(root, 'workspace');
  const stateRoot = join(root, 'state');
  let runtime: IAgentHq | undefined;
  try {
    await mkdir(workspaceRoot);
    const bin = await installCodexFixture(root);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    vi.stubEnv('JG_HQ_FIXTURE_DIRECTORY', root);
    vi.stubEnv('JG_HQ_FIXTURE_WORKSPACE', workspaceRoot);
    runtime = await createAgentHq({ stateRoot, allowedRoots: [workspaceRoot], ...options });
    await run({
      root,
      stateRoot,
      workspaceRoot,
      runtime,
      control: (settings) => writeFixtureControl(root, 'control.json', settings),
      request: (command) => requestAgentHq(stateRoot, command),
    });
  } finally {
    await runtime?.close();
    vi.unstubAllEnvs();
    try {
      const pids = PidsSchema.parse(JSON.parse(await readFile(join(root, 'pids.json'), 'utf8')));
      expect(isAlive(pids.parent)).toBe(false);
      expect(isAlive(pids.child)).toBe(false);
    } catch (cause) {
      if (!hasErrorCode(cause, 'ENOENT')) throw cause;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
};

test('owner-only IPC survives abandoned clients; shutdown releases SQLite and the owned process group', async () => {
  await withRuntime(async ({ stateRoot, workspaceRoot, runtime, request }) => {
    const first = HqResponseSchema.parse(await request({ kind: 'status' }));
    expect(first.kind).toBe('status');
    if (first.kind !== 'status') throw new Error('wrong response');
    expect(first.result.store).toBe('ready');
    expect(first.result.runtimeEpoch).toBe(runtime.runtimeEpoch);
    const abandoned = connect(join(stateRoot, 'hq.sock'));
    await new Promise<void>((resolve, reject) => {
      abandoned.once('connect', resolve);
      abandoned.once('error', reject);
    });
    abandoned.write('{"incomplete":');
    abandoned.destroy();
    await expect(createAgentHq({ stateRoot, allowedRoots: [workspaceRoot] })).rejects.toThrow(
      'already owned',
    );
    const reply = await request({
      kind: 'threads',
      providers: ['codex'],
      workspaceRoots: [workspaceRoot],
    });
    if (reply.kind !== 'threads') throw new Error('wrong response');
    expect(reply.result.data).toHaveLength(32);
    expect(reply.result.data[0]).toMatchObject({
      nativeId: 'thread-1023',
      ownership: 'external',
      createdAt: 1_700_000_511_000,
    });
    for (const filename of await readdir(stateRoot)) {
      expect((await stat(join(stateRoot, filename))).mode & 0o077).toBe(0);
    }
    await runtime.close();
    await runtime.closed;
    // the runtime released its lock, leaving the empty locks folder
    expect((await readdir(stateRoot)).sort()).toStrictEqual([
      '.runtime',
      'action.key',
      'hq.sqlite',
    ]);
    expect(await readdir(stateLocks(stateRoot).root)).toStrictEqual([]);
    // native discovery pages are read, never copied into SQLite
    const database = new DatabaseSync(join(stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      expect(
        database
          .prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'agent_hq_native_history%'")
          .all(),
      ).toStrictEqual([]);
    } finally {
      database.close();
    }
    const restarted = await createAgentHq({ stateRoot, allowedRoots: [workspaceRoot] });
    try {
      const status = await restarted.request({ kind: 'status' });
      if (status.kind !== 'status') throw new Error('wrong response');
      expect(status.result.runtimeEpoch).not.toBe(first.result.runtimeEpoch);
    } finally {
      await restarted.close();
    }
  });
});

test('native continuation pages cover 1024 sessions in order with filter-bound continuation', async () => {
  await withRuntime(async ({ workspaceRoot, request }) => {
    const identities: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await request({
        kind: 'threads',
        providers: ['codex'],
        workspaceRoots: [workspaceRoot],
        limit: 128,
        cursor,
      });
      if (page.kind !== 'threads') throw new Error('wrong response');
      expect(page.result.data).toHaveLength(128);
      identities.push(...page.result.data.map((thread) => thread.nativeId));
      if (!cursor) {
        await expectToRejectCode(
          request({
            kind: 'threads',
            providers: ['codex'],
            workspaceRoots: [workspaceRoot],
            limit: 128,
            search: 'Task',
            cursor: page.result.nextCursor!,
          }),
          'JG_AGENT_HQ_CLIENT_INVALID_REQUEST',
          'Request is invalid.',
        );
      }
      cursor = page.result.nextCursor ?? undefined;
    } while (cursor);
    expect(new Set(identities).size).toBe(1024);
    expect(identities).toStrictEqual(
      Array.from({ length: 1024 }, (_, index) => `thread-${String(1023 - index).padStart(4, '0')}`),
    );
    const empty = await request({
      kind: 'threads',
      providers: ['codex'],
      workspaceRoots: [workspaceRoot],
      search: 'No matching task',
    });
    expect(empty).toStrictEqual({
      kind: 'threads',
      result: { data: [], nextCursor: null, unavailable: [] },
    });
    await expectToRejectCode(
      request({
        kind: 'threads',
        providers: ['codex'],
        workspaceRoots: [workspaceRoot],
        limit: 129,
      }),
      'JG_AGENT_HQ_REQUEST_INVALID',
      'The HQ request is invalid',
    );
    await expectToRejectCode(
      request({
        kind: 'threads',
        providers: ['codex'],
        workspaceRoots: [workspaceRoot],
        cursor: 'invalid',
      }),
      'JG_AGENT_HQ_CLIENT_INVALID_REQUEST',
      'Request is invalid.',
    );
  });
});

test.each(['claude', 'codex'] as const)(
  '%s live writing survives reconnect without partial text or extra revisions and flushes once',
  async (provider) => {
    await withClaudeRuntime(async (fixture) => {
      await waitForWarmUp(fixture.runtime);
      const { workspaceRoot, root, runtime, request } = fixture;
      const { runtimeEpoch } = (await request({ kind: 'status' })).result;
      const create = await request({
        kind: 'action',
        action: {
          id: randomUUID(),
          runtimeEpoch,
          command: { kind: 'thread-create', provider, workspaceRoot, name: 'writing' },
        },
      });
      const threadId = create.result.threadId!;
      const waitForAction = async (actionId: string) => {
        const settled = await request({
          kind: 'action-wait',
          actionId,
          until: 'settled',
          timeoutMs: 5000,
        });
        expect(settled.result.receipt?.delivery).toBe('acknowledged');
      };
      await waitForAction(create.result.id);
      if (provider === 'claude') await fixture.control({ holdTurn: true });
      else await writeFixtureControl(root, 'control.json', { holdTurn: true });
      const sent = await request({
        kind: 'action',
        action: {
          id: randomUUID(),
          runtimeEpoch,
          command: {
            kind: 'message',
            threadId,
            input: { kind: 'text', text: 'Check this change' },
          },
        },
      });
      await waitForAction(sent.result.id);
      const thread = async () => (await request({ kind: 'managed-thread', threadId })).result!;
      await expect.poll(async () => (await thread()).activeTurnId).toBeTruthy();
      const current = await thread();
      const nativeId = current.nativeId!,
        turnId = current.activeTurnId!;
      const snapshot = async () => (await runtime.request({ kind: 'live-items', threadId })).result;
      const output = async () =>
        (await snapshot()).data.filter((entry) => entry.kind === 'agent-message');
      const messageId = 'message-1';
      if (provider === 'claude')
        await fixture.control({
          holdTurn: true,
          frameBatch: {
            id: 'start',
            frames: [
              {
                type: 'stream_event',
                event: { type: 'message_start', message: { id: messageId } },
              },
              {
                type: 'stream_event',
                event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
              },
            ],
          },
        });
      await expect
        .poll(output)
        .toMatchObject([{ state: 'active', text: '', isTruncated: false, parts: [] }]);
      const before = await snapshot();
      const marker = before.data.find((entry) => entry.kind === 'agent-message')!;
      expect(marker.turnId).toBe(turnId);
      const chunks = ['private', ' draft', '😀'.repeat(250)];
      if (provider === 'claude') {
        await fixture.control({
          holdTurn: true,
          frameBatch: {
            id: 'append',
            frames: chunks.map((text) => ({
              type: 'stream_event',
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
            })),
          },
        });
        await expect
          .poll(async () => await readFile(join(root, 'claude-calls.jsonl'), 'utf8'))
          .toContain('"batch":"append"');
      } else {
        await writeFixtureControl(root, 'control.json', {
          holdTurn: true,
          emitOnce: true,
          emit: chunks.map((delta) => ({
            method: 'item/agentMessage/delta',
            params: { threadId: nativeId, turnId, itemId: marker.nativeId, delta },
          })),
        });
        await request({ kind: 'models', provider });
      }
      // a fresh IPC connection reconstructs the current status even without an intervening visible event
      expect((await request({ kind: 'live-items', threadId })).result).toStrictEqual(before);
      expect(
        (await request({ kind: 'live-items', threadId, afterRevision: before.revision })).result,
      ).toMatchObject({
        revision: before.revision,
        unchanged: true,
        data: [],
      });
      const text = 'The checks passed.';
      const id = provider === 'claude' ? randomUUID() : marker.nativeId;
      const item = { type: 'agentMessage', id, text };
      if (provider === 'claude') {
        await fixture.control({
          release: true,
          releaseOnce: true,
          holdResult: true,
          frames: [
            {
              type: 'assistant',
              uuid: id,
              message: { id: messageId, role: 'assistant', content: [{ type: 'text', text }] },
            },
          ],
        });
      } else {
        await writeFixtureControl(root, 'control.json', {
          holdTurn: true,
          emitOnce: true,
          emit: [{ method: 'item/completed', params: { threadId: nativeId, turnId, item } }],
        });
        await request({ kind: 'models', provider });
      }
      await expect.poll(output).toMatchObject([{ nativeId: id, text, state: 'awaiting-flush' }]);
      expect((await snapshot()).revision).toBe(before.revision + 1);
      if (provider === 'claude') await fixture.control({ releaseResult: true });
      else {
        await writeFixtureControl(root, 'control.json', {
          items: [{ turnId, item }],
          releaseThreadId: nativeId,
        });
        await request({ kind: 'skills', provider, workspaceRoot });
      }
      await expect.poll(async () => (await thread()).activeTurnId).toBeNull();
      const saved = await request({
        kind: 'items',
        provider,
        workspaceRoot,
        nativeId,
        textLimit: 3,
      });
      expect(saved.result.data.filter((row) => row.kind === 'agent-message')).toMatchObject([
        { nativeId: id, text: 'The', isTruncated: true },
      ]);
      expect(await output()).toStrictEqual([]);
      const full = await request({ kind: 'items', provider, workspaceRoot, nativeId });
      expect(full.result.data.filter((row) => row.kind === 'agent-message')).toMatchObject([
        { nativeId: id, text, isTruncated: false },
      ]);
    });
  },
);

test('authorized native history is re-read after a delayed flush and large frames are bounded for display', async () => {
  await withRuntime(async ({ root, workspaceRoot, control, request }) => {
    const target = { provider: 'codex' as const, workspaceRoot, nativeId: 'thread-1023' };
    await control({ awaitingFlush: true });
    expect(await request({ kind: 'items', ...target })).toMatchObject({
      kind: 'items',
      result: { data: [], history: 'persisted' },
    });
    await control({ largeItem: true });
    const flushed = await request({ kind: 'items', ...target });
    if (flushed.kind !== 'items') throw new Error('wrong response');
    expect(flushed.result.data).toStrictEqual([
      {
        nativeId: 'item-a',
        turnId: 'turn-a',
        nativeType: 'agentMessage',
        kind: 'agent-message',
        text: 'a'.repeat(65_536),
        isTruncated: true,
        phase: null,
        parts: [],
        provenance: {
          origin: 'agent',
          source: 'native-kind',
          nativeInputId: null,
          nativeInputSha256: null,
          actionId: null,
          contentBoundary: 'untrusted',
          grantsAuthority: false,
        },
        // older native entries without item lifecycle timestamps stay unknown
        createdAt: null,
      },
    ]);
    const calls = CallsSchema.parse(
      (await readFile(join(root, 'calls.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );
    expect(
      calls.every((call) =>
        [
          'initialize',
          'initialized',
          // each connection reads the daemon's loaded threads for sessions already running
          'thread/loaded/list',
          'thread/read',
          'thread/turns/list',
          'thread/items/list',
        ].includes(call.method),
      ),
    ).toBe(true);
    expect(
      calls
        .filter((call) => call.method === 'thread/read')
        .every((call) => (call.params as { includeTurns: boolean }).includeTurns === false),
    ).toBe(true);
  });
});

test('Codex items read newest first toward older ones, cut their text, and find one item in an old turn of a long thread', async () => {
  await withRuntime(async ({ root, workspaceRoot, control, request }) => {
    const target = {
      kind: 'items',
      provider: 'codex',
      workspaceRoot,
      nativeId: 'thread-1023',
    } as const;
    // an old turn longer than two listing pages, then a newer short one
    await control({
      items: [
        ...Array.from({ length: 300 }, (_, index) => ({
          turnId: 'turn-a',
          item: { id: `a-${index}`, type: 'agentMessage', text: `older ${index}` },
        })),
        ...Array.from({ length: 3 }, (_, index) => ({
          turnId: 'turn-b',
          item: { id: `b-${index}`, type: 'agentMessage', text: `newer ${index}` },
        })),
      ],
    });
    const first = await request({ ...target, limit: 2 });
    if (first.kind !== 'items') throw new Error('wrong response');
    expect(first.result.data.map((item) => item.nativeId)).toStrictEqual(['b-2', 'b-1']);
    const next = await request({ ...target, limit: 2, cursor: first.result.nextCursor! });
    expect(next.kind === 'items' && next.result.data.map((item) => item.nativeId)).toStrictEqual([
      'b-0',
      'a-299',
    ]);
    const cut = await request({ ...target, limit: 1, textLimit: 5 });
    expect(
      cut.kind === 'items' && cut.result.data.map((item) => [item.text, item.isTruncated]),
    ).toStrictEqual([['newer', true]]);
    const oldest = await request({
      ...target,
      nativeItemId: 'a-0',
      turnId: 'turn-a',
      textLimit: 3,
    });
    expect(oldest.kind === 'items' && oldest.result).toMatchObject({
      data: [{ nativeId: 'a-0', turnId: 'turn-a', text: 'old', isTruncated: true }],
      nextCursor: null,
    });
    expect(oldest.kind === 'items' && oldest.result.data).toHaveLength(1);
    // the lookup listed only that turn, newest first and 128 items at a time
    const ListingSchema = z.object({
      turnId: z.string().optional(),
      limit: z.number(),
      sortDirection: z.string(),
    });
    const lookups = CallsSchema.parse(
      (await readFile(join(root, 'calls.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    )
      .filter((call) => call.method === 'thread/items/list')
      .map((call) => ListingSchema.parse(call.params))
      .filter((params) => params.turnId === 'turn-a');
    expect(lookups).toStrictEqual(
      Array.from({ length: 3 }, () => ({ turnId: 'turn-a', limit: 128, sortDirection: 'desc' })),
    );
    // an unknown item, and one outside the given turn, read as an empty page
    for (const [nativeItemId, turnId] of [
      ['a-missing', 'turn-a'],
      ['b-0', 'turn-a'],
    ] as const) {
      const empty = await request({ ...target, nativeItemId, turnId });
      expect(empty.kind === 'items' && empty.result).toMatchObject({ data: [], nextCursor: null });
    }
  });
});

test('Codex items retain individual millisecond times across pages and detail without reading their turns', async () => {
  await withRuntime(async ({ root, workspaceRoot, control, request }) => {
    const target = {
      kind: 'items',
      provider: 'codex',
      workspaceRoot,
      nativeId: 'thread-1023',
    } as const;
    const message = (id: string, turnId: string, completedAtMs: number | null) => ({
      turnId,
      completedAtMs,
      item: { id, type: 'agentMessage', text: id },
    });
    const prompt = (id: string, turnId: string, startedAtMs: number) => ({
      turnId,
      startedAtMs,
      item: { id, type: 'userMessage', content: [{ type: 'text', text: id }] },
    });
    // 1,100 old turns, then a completed turn and a running one, listed oldest first
    await control({
      turns: [
        ...Array.from({ length: 1100 }, (_, index) => ({
          id: `old-${index}`,
          status: 'completed',
          startedAt: 1_600_000_000 + index * 10,
          completedAt: 1_600_000_005 + index * 10,
        })),
        { id: 'turn-a', status: 'completed', startedAt: 1_700_000_000, completedAt: 1_700_000_060 },
        { id: 'turn-b', status: 'inProgress', startedAt: 1_700_100_000, completedAt: null },
      ],
      items: [
        message('untimed', 'old-0', null),
        message('oldest', 'old-0', 1_600_000_005_456),
        message('older', 'old-900', 1_600_009_005_789),
        prompt('prompt-a', 'turn-a', 1_700_000_010_123),
        message('answer-a', 'turn-a', 1_700_000_020_456),
        prompt('prompt-b', 'turn-b', 1_700_100_010_001),
        message('answer-b', 'turn-b', 1_700_100_099_999),
      ],
    });
    const readTurns = async () =>
      CallsSchema.parse(
        (await readFile(join(root, 'calls.jsonl'), 'utf8'))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      )
        .filter((call) => call.method === 'thread/turns/list')
        .map((call) => call.params);
    const before = (await readTurns()).length;
    const first = await request({ ...target, limit: 4 });
    if (first.kind !== 'items') throw new Error('wrong response');
    expect(first.result.data.map((item) => [item.nativeId, item.createdAt])).toStrictEqual([
      ['answer-b', 1_700_100_099_999],
      ['prompt-b', 1_700_100_010_001],
      ['answer-a', 1_700_000_020_456],
      ['prompt-a', 1_700_000_010_123],
    ]);
    expect((await readTurns()).slice(before)).toStrictEqual([]);
    const next = await request({ ...target, limit: 4, cursor: first.result.nextCursor! });
    if (next.kind !== 'items') throw new Error('wrong response');
    expect(next.result.data.map((item) => [item.nativeId, item.createdAt])).toStrictEqual([
      ['older', 1_600_009_005_789],
      ['oldest', 1_600_000_005_456],
      ['untimed', null],
    ]);
    const detail = await request({
      kind: 'item-detail',
      provider: 'codex',
      workspaceRoot,
      nativeId: 'thread-1023',
      turnId: 'turn-a',
      nativeItemId: 'answer-a',
    });
    if (detail.kind !== 'item-detail') throw new Error('wrong response');
    expect(detail.result?.item.createdAt).toBe(1_700_000_020_456);
    expect((await readTurns()).slice(before)).toStrictEqual([]);
  });
});

test.each([-1, 1.5, '1700000000123', 8_640_000_000_000_001])(
  'Codex rejects invalid native item time %s at the history boundary',
  async (completedAtMs) => {
    await withRuntime(async ({ workspaceRoot, control, request }) => {
      await control({
        items: [
          {
            turnId: 'turn-a',
            completedAtMs,
            item: { id: 'bad-time', type: 'agentMessage', text: 'A reply' },
          },
        ],
      });
      await expectToRejectCode(
        request({ kind: 'items', provider: 'codex', workspaceRoot, nativeId: 'thread-1023' }),
        'JG_AGENT_HQ_CLIENT_AGENT_UNAVAILABLE',
        'Coding agent is unavailable.',
      );
    });
  },
);

test('Codex history leaves reasoning out, presents what the CLI shows and counts files past the text cut, as evidence does', async () => {
  await withRuntime(async ({ workspaceRoot, control, request }) => {
    const target = { provider: 'codex', workspaceRoot, nativeId: 'thread-1023' } as const;
    const updated = Array.from({ length: 300 }, (_, index) => `+added line ${index}`);
    const native = [
      {
        id: 'u-0',
        type: 'userMessage',
        clientId: null,
        content: [{ type: 'text', text: 'Fix it' }],
      },
      { id: 'r-0', type: 'reasoning', summary: [], content: ['private'] },
      { id: 'w-0', type: 'webSearch', query: 'zod strictObject', action: null, results: null },
      { id: 'i-0', type: 'imageView', path: '/workspace/screen.png' },
      {
        id: 'c-0',
        type: 'commandExecution',
        command: 'ls',
        aggregatedOutput: 'a.ts',
        status: 'declined',
      },
      {
        id: 'f-0',
        type: 'fileChange',
        status: 'completed',
        changes: [
          {
            path: '/workspace/a.ts',
            kind: { type: 'update', move_path: null },
            diff: ['@@ -1,2 +1,301 @@', ' kept', '-removed', ...updated].join('\n'),
          },
          { path: '/workspace/b.ts', kind: { type: 'add' }, diff: 'one\ntwo\n' },
        ],
      },
      { id: 'cc-0', type: 'contextCompaction' },
      { id: 'r-1', type: 'reasoning', summary: [], content: ['private'] },
    ];
    await control({ items: native.map((item) => ({ turnId: 'turn-a', item })) });
    const page = await request({ kind: 'items', ...target, textLimit: 2048 });
    if (page.kind !== 'items') throw new Error('wrong response');
    expect(
      page.result.data.map(({ nativeId, kind, text, parts }) => {
        const part = parts.find((p) => p.kind !== 'text');
        const body = part?.preview ?? text;
        if (part) expect(text).toBe('');
        return {
          nativeId,
          kind,
          text: body.length > 64 ? body.length : body,
          outcome: part?.outcome ?? null,
          files: part?.files ?? [],
        };
      }),
    ).toStrictEqual([
      { nativeId: 'cc-0', kind: 'notice', text: '', outcome: null, files: [] },
      {
        nativeId: 'f-0',
        kind: 'file-change',
        text: 256,
        outcome: 'succeeded',
        files: [
          { path: '/workspace/a.ts', added: 300, removed: 1 },
          { path: '/workspace/b.ts', added: 2, removed: 0 },
        ],
      },
      { nativeId: 'c-0', kind: 'command', text: 'a.ts', outcome: 'failed', files: [] },
      { nativeId: 'i-0', kind: 'tool', text: '/workspace/screen.png', outcome: null, files: [] },
      { nativeId: 'w-0', kind: 'tool', text: 'zod strictObject', outcome: null, files: [] },
      { nativeId: 'u-0', kind: 'user-message', text: 'Fix it', outcome: null, files: [] },
    ]);
    // a native page holding reasoning returns fewer items than its limit, and continues past it
    const short = await request({ kind: 'items', ...target, limit: 2 });
    if (short.kind !== 'items') throw new Error('wrong response');
    expect(short.result.data.map((item) => item.nativeId)).toStrictEqual(['cc-0']);
    expect(short.result.nextCursor).not.toBeNull();
    for (const [kinds, ids] of [
      [['notice'], ['cc-0']],
      [
        ['file-change', 'command'],
        ['f-0', 'c-0'],
      ],
    ] as const) {
      const evidence = await request({ kind: 'session-evidence', ...target, kinds: [...kinds] });
      if (evidence.kind !== 'session-evidence') throw new Error('wrong response');
      expect(evidence.result.data.map((item) => item.reference.itemId)).toStrictEqual(ids);
      expect(evidence.result.data.map((item) => item.kind)).toStrictEqual(
        ids.map((id) => page.result.data.find((item) => item.nativeId === id)!.kind),
      );
    }
  });
});

test('Codex command and tool details keep native input and Unicode tails on both transports', async () => {
  await withRuntime(async ({ request, runtime, workspaceRoot, control }) => {
    const command = "printf 'one\\ntwo' && printf 'one\\ntwo'";
    const argumentsText = { message: 'é\n"quoted"\\path'.repeat(2) };
    const exact = 'x'.repeat(65_534) + '😀';
    const cut = '😀' + 'x'.repeat(65_535);
    const native = [
      ...[null, '', exact, cut].map((aggregatedOutput, i) => ({
        id: 'cmd-' + i,
        type: 'commandExecution',
        command,
        status: 'completed',
        aggregatedOutput,
      })),
      {
        id: 'lookup',
        type: 'mcpToolCall',
        tool: 'search',
        server: 'docs',
        arguments: argumentsText,
        status: 'completed',
        result: { text: 'escaped\n"🧪"' },
      },
      {
        id: 'large',
        type: 'dynamicToolCall',
        tool: 'fetch',
        arguments: {},
        status: 'completed',
        contentItems: '😀' + 'z'.repeat(65_534),
      },
    ];
    await control({ items: native.map((item) => ({ turnId: 'turn-a', item })) });
    for (const [nativeItemId, expected] of [
      ['cmd-0', { command: { command, output: null, isOutputStartCut: false } }],
      ['cmd-1', { command: { command, output: '', isOutputStartCut: false } }],
      ['cmd-2', { command: { command, output: exact, isOutputStartCut: false } }],
      ['cmd-3', { command: { command, output: 'x'.repeat(65_535), isOutputStartCut: true } }],
      [
        'lookup',
        {
          tool: {
            input: JSON.stringify(argumentsText),
            result: '{"text":"escaped\\n\\"🧪\\""}',
            isResultStartCut: false,
          },
        },
      ],
      ['large', { tool: { result: 'z'.repeat(65_534) + '"', isResultStartCut: true } }],
    ] as const) {
      const selection = {
        kind: 'item-detail',
        provider: 'codex',
        workspaceRoot,
        nativeId: 'thread-1023',
        turnId: 'turn-a',
        nativeItemId,
        blockIndex: 0,
      } as const;
      for (const response of [await request(selection), await runtime.request(selection)])
        expect(response).toMatchObject({ result: { blockIndex: 0, ...expected } });
    }
  });
});

test('a Codex item detail reads a command, tools, file diffs and the images an item names', async () => {
  await withRuntime(async ({ workspaceRoot, control, request }) => {
    const target = { provider: 'codex', workspaceRoot, nativeId: 'thread-1023' } as const;
    const output = `${'x'.repeat(70_000)}the end`;
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const native = [
      {
        id: 'u-0',
        type: 'userMessage',
        clientId: null,
        content: [
          { type: 'text', text: 'Look', text_elements: [] },
          { type: 'image', url: `data:image/png;base64,${png.toString('base64')}` },
          { type: 'localImage', path: '/workspace/shot.png' },
          { type: 'image', url: 'https://example.com/a.png' },
        ],
      },
      {
        id: 'c-0',
        type: 'commandExecution',
        command: 'pnpm test',
        aggregatedOutput: output,
        exitCode: 1,
        durationMs: 2500,
        status: 'failed',
      },
      {
        id: 'm-0',
        type: 'mcpToolCall',
        server: 'docs',
        tool: 'search',
        status: 'completed',
        arguments: { query: 'zod' },
        result: {
          content: [{ type: 'text', text: 'Found' }],
          structuredContent: null,
          _meta: null,
        },
        error: null,
        durationMs: 40,
      },
      {
        id: 'd-0',
        type: 'dynamicToolCall',
        namespace: null,
        tool: 'lookup_ticket',
        status: 'inProgress',
        arguments: {},
        contentItems: null,
        success: null,
        durationMs: null,
      },
      {
        id: 'f-0',
        type: 'fileChange',
        status: 'completed',
        changes: [
          {
            path: '/workspace/a.ts',
            kind: { type: 'update', move_path: null },
            diff: '@@ -1,1 +1,1 @@\n-old\n+new',
          },
          { path: '/workspace/b.ts', kind: { type: 'add' }, diff: 'one\ntwo\n' },
          { path: '/workspace/c.ts', kind: { type: 'delete' }, diff: 'gone\n' },
        ],
      },
      { id: 'i-0', type: 'imageView', path: '/workspace/screen.png' },
      { id: 'r-0', type: 'reasoning', summary: [], content: ['private'] },
    ];
    await control({ items: native.map((item) => ({ turnId: 'turn-a', item })) });
    const detail = async (nativeItemId: string) => {
      const response = await request({
        kind: 'item-detail',
        ...target,
        turnId: 'turn-a',
        nativeItemId,
        ...(nativeItemId === 'u-0' ? {} : { blockIndex: 0 }),
      });
      if (response.kind !== 'item-detail') throw new Error('wrong response');
      if (!response.result) return null;
      const { item, blockIndex, ...parts } = response.result;
      expect(blockIndex).toBe(nativeItemId === 'u-0' ? undefined : 0);
      return { nativeId: item.nativeId, ...parts };
    };
    const none = { command: null, tool: null, files: [], images: [] };
    expect(await detail('u-0')).toStrictEqual({
      nativeId: 'u-0',
      ...none,
      images: [
        { index: 0, mediaType: 'image/png', byteCount: png.length },
        { index: 1, mediaType: null, byteCount: null },
        { index: 2, mediaType: null, byteCount: null },
      ],
    });
    // output longer than 65,536 code units keeps its end
    expect(await detail('c-0')).toStrictEqual({
      nativeId: 'c-0',
      ...none,
      command: {
        command: 'pnpm test',
        output: output.slice(-65_536),
        isOutputStartCut: true,
        exitCode: 1,
        durationMs: 2500,
      },
    });
    expect(await detail('m-0')).toStrictEqual({
      nativeId: 'm-0',
      ...none,
      tool: {
        server: 'docs',
        name: 'search',
        input: '{"query":"zod"}',
        result:
          '{"content":[{"type":"text","text":"Found"}],"structuredContent":null,"_meta":null}',
        isResultStartCut: false,
      },
    });
    expect(await detail('d-0')).toStrictEqual({
      nativeId: 'd-0',
      ...none,
      tool: {
        server: null,
        name: 'lookup_ticket',
        input: '{}',
        result: null,
        isResultStartCut: false,
      },
    });
    // a created or deleted file without hunks is its whole content, every line added or removed
    expect(await detail('f-0')).toStrictEqual({
      nativeId: 'f-0',
      ...none,
      files: [
        { path: '/workspace/a.ts', added: 1, removed: 1, diff: '@@ -1,1 +1,1 @@\n-old\n+new' },
        { path: '/workspace/b.ts', added: 2, removed: 0, diff: '@@ -0,0 +1,2 @@\n+one\n+two' },
        { path: '/workspace/c.ts', added: 0, removed: 1, diff: '@@ -1,1 +0,0 @@\n-gone' },
      ],
    });
    expect(await detail('i-0')).toStrictEqual({
      nativeId: 'i-0',
      ...none,
      images: [{ index: 0, mediaType: null, byteCount: null }],
    });
    // reasoning, an unknown item and one read in another turn have no detail
    expect(await detail('r-0')).toBeNull();
    expect(await detail('missing')).toBeNull();
    expect(
      await request({
        kind: 'item-detail',
        ...target,
        turnId: 'turn-b',
        nativeItemId: 'c-0',
        blockIndex: 0,
      }),
    ).toStrictEqual({ kind: 'item-detail', result: null });
    // the item is the one an items read of that item returns
    const one = await request({ kind: 'items', ...target, turnId: 'turn-a', nativeItemId: 'c-0' });
    const read = await request({
      kind: 'item-detail',
      ...target,
      turnId: 'turn-a',
      nativeItemId: 'c-0',
      blockIndex: 0,
    });
    for (const selection of [
      { nativeItemId: 'c-0' },
      { nativeItemId: 'c-0', blockIndex: 1 },
      { nativeItemId: 'u-0', blockIndex: 0 },
    ]) {
      expect(
        await request({ kind: 'item-detail', ...target, turnId: 'turn-a', ...selection }),
      ).toStrictEqual({ kind: 'item-detail', result: null });
    }
    expect(read.kind === 'item-detail' && read.result?.item).toStrictEqual(
      one.kind === 'items' && one.result.data[0],
    );
  });
});

test('a Codex item image is a regular image file or data URL of at most 4 MiB, never a link, a pipe or a URL', async () => {
  await withRuntime(async ({ workspaceRoot, control, request, runtime }) => {
    const target = { provider: 'codex', workspaceRoot, nativeId: 'thread-1023' } as const;
    const png = (size: number) => {
      const bytes = Buffer.alloc(size);
      Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
      return bytes;
    };
    const jpeg = Buffer.from('ffd8ffe000104a4649460001', 'hex');
    const file = (name: string) => join(workspaceRoot, name);
    await writeFile(file('screen.png'), png(16));
    await writeFile(file('photo.jpg'), jpeg);
    await writeFile(file('notes.png'), 'not an image');
    await writeFile(file('largest.png'), png(4_194_304));
    await writeFile(file('too-large.png'), png(4_194_305));
    await symlink(file('screen.png'), file('link.png'));
    await execute('mkfifo', [file('pipe.png')]);
    await mkdir(file('folder.png'));
    const attached = [
      file('photo.jpg'),
      file('notes.png'),
      file('largest.png'),
      file('too-large.png'),
      file('link.png'),
      file('pipe.png'),
      file('folder.png'),
      file('missing.png'),
      'relative.png',
    ];
    await control({
      items: [
        {
          turnId: 'turn-a',
          item: {
            id: 'u-0',
            type: 'userMessage',
            clientId: null,
            content: [
              { type: 'text', text: 'Look', text_elements: [] },
              ...attached.map((path) => ({ type: 'localImage', path })),
              { type: 'image', url: `data:image/png;base64,${png(16).toString('base64')}` },
              {
                type: 'image',
                url: `data:image/png;base64,${Buffer.from('text').toString('base64')}`,
              },
              { type: 'image', url: `data:image/png;base64,${png(4_194_305).toString('base64')}` },
              { type: 'image', url: 'https://example.com/a.png' },
            ],
          },
        },
        { turnId: 'turn-a', item: { id: 'i-0', type: 'imageView', path: file('screen.png') } },
      ],
    });
    const image = (nativeItemId: string, index: number) => ({
      kind: 'item-image' as const,
      ...target,
      turnId: 'turn-a',
      nativeItemId,
      index,
    });
    expect(await request(image('i-0', 0))).toStrictEqual({
      kind: 'item-image',
      result: { mediaType: 'image/png', data: png(16).toString('base64') },
    });
    expect(await request(image('u-0', 0))).toStrictEqual({
      kind: 'item-image',
      result: { mediaType: 'image/jpeg', data: jpeg.toString('base64') },
    });
    expect(await request(image('u-0', 9))).toStrictEqual({
      kind: 'item-image',
      result: { mediaType: 'image/png', data: png(16).toString('base64') },
    });
    // a 4 MiB image's base64 fits in one IPC frame
    expect(await request(image('u-0', 2))).toStrictEqual({
      kind: 'item-image',
      result: { mediaType: 'image/png', data: png(4_194_304).toString('base64') },
    });
    // text, an image over 4 MiB, a link, a pipe, a folder, a missing or relative path, a data URL
    // of text or over 4 MiB, a URL, an index past the item's images, and an item without images
    for (const [nativeItemId, index] of [
      ['u-0', 1],
      ['u-0', 3],
      ['u-0', 4],
      ['u-0', 5],
      ['u-0', 6],
      ['u-0', 7],
      ['u-0', 8],
      ['u-0', 10],
      ['u-0', 11],
      ['u-0', 12],
      ['u-0', 13],
      ['i-0', 1],
      ['missing', 0],
    ] as const)
      await expectToRejectCode(
        runtime.request(image(nativeItemId, index)),
        'JG_AGENT_HQ_IMAGE_UNAVAILABLE',
        'The HQ image is unavailable',
      );
    await expectToRejectCode(
      request(image('u-0', 1)),
      'JG_AGENT_HQ_CLIENT_IMAGE_UNAVAILABLE',
      'Image is unavailable.',
    );
  });
});

test('workspace authorization precedes native access and rejects symlink escapes and cross-workspace history', async () => {
  await withRuntime(async ({ root, workspaceRoot, control, request }) => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    const escaped = join(workspaceRoot, 'escape');
    await symlink(outside, escaped);
    await expectToRejectCode(
      request({ kind: 'threads', providers: ['codex'], workspaceRoots: [escaped] }),
      'JG_AGENT_HQ_CLIENT_ACCESS_DENIED',
      'Access is denied.',
    );
    await control({ wrongRoot: outside });
    await expectToRejectCode(
      request({ kind: 'items', provider: 'codex', workspaceRoot, nativeId: 'thread-1023' }),
      'JG_AGENT_HQ_CLIENT_ACCESS_DENIED',
      'Access is denied.',
    );
    await expectToRejectCode(
      request({ kind: 'threads', providers: ['codex'], workspaceRoots: [workspaceRoot] }),
      'JG_AGENT_HQ_CLIENT_ACCESS_DENIED',
      'Access is denied.',
    );
    const calls = await readFile(join(root, 'calls.jsonl'), 'utf8');
    expect(calls).not.toContain('thread/items/list');
    expect(calls).not.toContain('thread/resume');
  });
});

test.each([
  ['omitted', undefined],
  ['null', null],
  ['empty', {}],
])('the single quota remains available when the bucket map is %s', async (_descriptor, map) => {
  await withRuntime(async ({ control, request }) => {
    await control({
      nativeUsage: {
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 2_000_000_000 },
        },
        ...(map === undefined ? {} : { rateLimitsByLimitId: map }),
        ordinaryUsageAllowed: true,
      },
    });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: {
        state: 'available',
        windows: [
          {
            id: 'codex:primary',
            usedPercent: 25,
            durationMinutes: 10080,
            resetsAt: 2_000_000_000_000,
          },
        ],
      },
    });
  });
});

test('quota map selection retains exact per-bucket credits, periods and reset availability', async () => {
  await withRuntime(async ({ control, request }) => {
    const nativeUsage = {
      rateLimits: { limitId: 'ignored', primary: { usedPercent: 99 } },
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 25, windowDurationMins: 300 },
          secondary: { usedPercent: 60, windowDurationMins: 10080 },
          credits: { hasCredits: true, unlimited: false, balance: '0.29000000000000001' },
        },
        model: {
          primary: { usedPercent: 8, windowDurationMins: 60 },
          credits: { hasCredits: true, unlimited: true, balance: null },
        },
      },
      rateLimitResetCredits: { availableCount: 7, credits: [] },
    };
    await control({ nativeUsage });
    const observed = await request({ kind: 'usage', provider: 'codex' });
    if (observed.kind !== 'usage') throw new Error('wrong response');
    expect(observed.result.state).toBe('available');
    expect(
      observed.result.windows.map(({ id, period, durationMinutes }) => ({
        id,
        period,
        durationMinutes,
      })),
    ).toStrictEqual([
      { id: 'codex:primary', period: 'five-hour', durationMinutes: 300 },
      { id: 'codex:secondary', period: 'seven-day', durationMinutes: 10080 },
      { id: 'model:primary', period: 'other', durationMinutes: 60 },
    ]);
    expect(observed.result.credits).toStrictEqual([
      {
        bucket: 'codex',
        hasCredits: true,
        isUnlimited: false,
        balance: '0.29000000000000001',
      },
      { bucket: 'model', hasCredits: true, isUnlimited: true, balance: null },
    ]);
    expect(observed.result.resetCredits).toStrictEqual({ availableCount: 7 });
    await control({ quotaFailure: true });
    expect(await request({ kind: 'usage', provider: 'codex' })).toStrictEqual({
      kind: 'usage',
      result: { ...observed.result, state: 'stale' },
    });
    await control({
      nativeUsage: {
        ...nativeUsage,
        rateLimitsByLimitId: { malformed: { primary: { usedPercent: 'invalid' } } },
      },
    });
    expect(await request({ kind: 'usage', provider: 'codex' })).toStrictEqual({
      kind: 'usage',
      result: { ...observed.result, state: 'stale' },
    });
    await control({ nativeUsage, accountChangedDuringRead: true });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: {
        state: 'unavailable',
        observedAt: null,
        windows: [],
        credits: null,
        resetCredits: null,
      },
    });
  });
});

test.each([
  ['missing', undefined, undefined],
  ['null', null, null],
  ['incomplete', {}, {}],
  ['invalid types', { hasCredits: true, unlimited: 'yes', balance: '1' }, { availableCount: -1 }],
  [
    'unsafe count',
    { hasCredits: true, unlimited: false, balance: 1 },
    { availableCount: Number.MAX_SAFE_INTEGER + 1 },
  ],
  [
    'overlong balance',
    { hasCredits: true, unlimited: false, balance: '1'.repeat(257) },
    { availableCount: 0.5 },
  ],
])(
  'optional quota metadata %s does not erase measured windows',
  async (_descriptor, credits, resets) => {
    await withRuntime(async ({ control, request }) => {
      await control({
        nativeUsage: {
          rateLimits: { primary: { usedPercent: 25 }, credits },
          rateLimitResetCredits: resets,
        },
      });
      expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
        kind: 'usage',
        result: {
          state: 'available',
          windows: [{ id: 'single:primary', period: 'other', durationMinutes: null }],
          credits: null,
          resetCredits: null,
        },
      });
    });
  },
);

test.each([
  { hasCredits: false, unlimited: false, balance: '0' },
  { hasCredits: true, unlimited: true, balance: null },
])('credits without quota windows remain observable (%o)', async (credits) => {
  await withRuntime(async ({ control, request }) => {
    await control({
      nativeUsage: {
        rateLimits: { credits },
        rateLimitResetCredits: { availableCount: 0, credits: null },
      },
    });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: {
        state: 'unavailable',
        observedAt: expect.any(Number),
        windows: [],
        credits: [
          {
            bucket: 'single',
            hasCredits: credits.hasCredits,
            isUnlimited: credits.unlimited,
            balance: credits.balance,
          },
        ],
        resetCredits: { availableCount: 0 },
      },
    });
  });
});

test('an overlong optional credit bucket does not discard its single quota identity', async () => {
  await withRuntime(async ({ control, request }) => {
    const bucket = 'x'.repeat(257);
    await control({
      nativeUsage: {
        rateLimitsByLimitId: {
          [bucket]: {
            primary: { usedPercent: 25 },
            credits: { hasCredits: true, unlimited: false, balance: '1' },
          },
        },
      },
    });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: { state: 'available', windows: [{ bucket }], credits: null },
    });
  });
});

test('quota uses actual windows; failed refresh retains stale measurements and missing windows stay unavailable', async () => {
  await withRuntime(async ({ control, request }) => {
    const usage = await request({ kind: 'usage', provider: 'codex' });
    if (usage.kind !== 'usage') throw new Error('wrong response');
    expect(usage.result.state).toBe('available');
    expect(usage.result.windows[0]).toMatchObject({
      id: 'codex:primary',
      usedPercent: 25,
      remainingPercent: 75,
      durationMinutes: 300,
    });
    expect(usage.result.windows[0].resetsAt).toBeGreaterThan(Date.now());
    await control({ quotaFailure: true });
    const stale = await request({ kind: 'usage', provider: 'codex' });
    expect(stale).toStrictEqual({ kind: 'usage', result: { ...usage.result, state: 'stale' } });
    await control({ noWindows: true });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: { state: 'unavailable', windows: [] },
    });
    await control({ usedPercent: 105 });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: { windows: [{ usedPercent: 105, remainingPercent: 0 }] },
    });
    await control({ exhausted: true });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: { state: 'exhausted', ordinaryUsageAllowed: false },
    });
    await control({ expired: true });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: { state: 'stale' },
    });
  });
});

test('native quota events coalesce refreshes and an account change discards the prior account measurement', async () => {
  await withRuntime(async ({ root, workspaceRoot, control, request }) => {
    await request({ kind: 'usage', provider: 'codex' });
    await control({
      notifyUsage: true,
      usedPercent: 75,
      credits: { hasCredits: true, unlimited: false, balance: '1.25000000000000001' },
      resetCredits: { availableCount: 2 },
    });
    await request({
      kind: 'threads',
      providers: ['codex'],
      workspaceRoots: [workspaceRoot],
      limit: 1,
    });
    const deadline = Date.now() + 2000;
    let count = 0;
    do {
      const calls = (await readFile(join(root, 'calls.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      count = CallsSchema.parse(calls).filter(
        (call) => call.method === 'account/rateLimits/read',
      ).length;
      if (count >= 2) break;
      await wait(10);
    } while (Date.now() < deadline);
    expect(count).toBe(2);
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: {
        windows: [{ usedPercent: 75 }],
        credits: [
          {
            bucket: 'codex',
            hasCredits: true,
            isUnlimited: false,
            balance: '1.25000000000000001',
          },
        ],
        resetCredits: { availableCount: 2 },
      },
    });
    await control({ accountChanged: true, quotaFailure: true });
    await request({
      kind: 'threads',
      providers: ['codex'],
      workspaceRoots: [workspaceRoot],
      limit: 1,
    });
    expect(await request({ kind: 'usage', provider: 'codex' })).toStrictEqual({
      kind: 'usage',
      result: {
        provider: 'codex',
        state: 'unavailable',
        source: 'native',
        observedAt: null,
        ordinaryUsageAllowed: null,
        windows: [],
        credits: null,
        resetCredits: null,
      },
    });
  });
});

test('malformed native items and cursors return a safe integration failure without poisoning the runtime', async () => {
  await withRuntime(async ({ workspaceRoot, control, request, runtime }) => {
    const target = { provider: 'codex' as const, workspaceRoot, nativeId: 'thread-1023' };
    await control({
      items: [
        {
          turnId: 'turn-a',
          item: { id: 'item-a', type: 'userMessage', content: [{ type: 'text' }] },
        },
      ],
    });
    await expectToRejectCode(
      request({ kind: 'items', ...target }),
      'JG_AGENT_HQ_CLIENT_AGENT_UNAVAILABLE',
      'Coding agent is unavailable.',
    );
    // a native list whose continuation is malformed leaves Codex out of the page
    await control({ invalidCursor: true });
    expect(
      await request({ kind: 'threads', providers: ['codex'], workspaceRoots: [workspaceRoot] }),
    ).toStrictEqual({
      kind: 'threads',
      result: { data: [], nextCursor: null, unavailable: [{ provider: 'codex', workspaceRoot }] },
    });
    await control({
      items: [
        {
          turnId: 'turn-a',
          item: {
            id: 'item-a',
            type: 'futureNativeType',
            privatePayload: 'must not cross the adapter',
          },
        },
      ],
    });
    expect(await runtime.request({ kind: 'items', ...target })).toMatchObject({
      kind: 'items',
      result: {
        data: [
          { kind: 'unsupported', nativeType: 'futureNativeType', text: '', isTruncated: false },
        ],
      },
    });
    expect(await request({ kind: 'status' })).toMatchObject({
      kind: 'status',
      result: {
        providers: expect.arrayContaining([
          { provider: 'codex', state: 'ready', version: 'codex-cli/fixture' },
        ]),
      },
    });
  });
});

test('a quota response from before an account change cannot restore that account measurement', async () => {
  await withRuntime(async ({ control, request }) => {
    await control({ accountChangedDuringRead: true, usedPercent: 25 });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: { state: 'unavailable', observedAt: null, windows: [] },
    });
    await control({ usedPercent: 75 });
    expect(await request({ kind: 'usage', provider: 'codex' })).toMatchObject({
      kind: 'usage',
      result: { state: 'available', windows: [{ usedPercent: 75 }] },
    });
  });
});

// starts Codex with a bad first frame and proves initialization fails, the host stays usable and cleanup runs
const expectFailedInitialization = async (
  mode: string,
  failure = /The (HQ transport|Codex integration) failed/,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'jg-hq-bad-frame-'));
  const stateRoot = join(root, 'state');
  let runtime: IAgentHq | undefined;
  try {
    const bin = await installCodexFixture(root);
    await writeFile(join(root, 'control.json'), JSON.stringify({ mode }));
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    vi.stubEnv('JG_HQ_FIXTURE_DIRECTORY', root);
    vi.stubEnv('JG_HQ_FIXTURE_WORKSPACE', root);
    runtime = await createAgentHq({ stateRoot, allowedRoots: [root] });
    await expect(
      runtime.request({
        kind: 'items',
        provider: 'codex',
        workspaceRoot: root,
        nativeId: 'thread-1023',
      }),
    ).rejects.toThrow(failure);
    const pids = PidsSchema.parse(JSON.parse(await readFile(join(root, 'pids.json'), 'utf8')));
    // the native connection's own deadline, just after the provider's, closes a held initialization
    await expect.poll(() => isAlive(pids.parent), { timeout: 5_000 }).toBe(false);
    await expect.poll(() => isAlive(pids.child), { timeout: 5_000 }).toBe(false);
    expect(await runtime.request({ kind: 'status' })).toMatchObject({
      kind: 'status',
      result: { store: 'ready' },
    });
    await runtime.close();
    // the runtime released its lock, leaving the empty locks folder
    expect((await readdir(stateRoot)).sort()).toStrictEqual([
      '.runtime',
      'action.key',
      'hq.sqlite',
    ]);
    expect(await readdir(stateLocks(stateRoot).root)).toStrictEqual([]);
  } finally {
    await runtime?.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
};

test.each(['malformed', 'partial', 'empty'])(
  'a %s native frame fails lazy initialization while the host remains usable and cleanup is confirmed',
  { timeout: 15_000 },
  (mode) => expectFailedInitialization(mode),
);

test(
  'an oversized answer to initialization is discarded, so initialization fails at its deadline while the host remains usable and cleanup is confirmed',
  // the discarded answer leaves initialization to wait out its 30-second deadline
  { timeout: 45_000 },
  () =>
    expectFailedInitialization(
      'oversized',
      /The HQ provider integration failed: The deadline passed/,
    ),
);

test('unverifiable owners and linked database files are never reclaimed or followed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jg-hq-state-'));
  const stateRoot = join(root, 'state');
  const ownerFile = join(stateLocks(stateRoot).root, 'runtime', 'owner.json');
  try {
    await mkdir(join(stateLocks(stateRoot).root, 'runtime'), { recursive: true, mode: 0o700 });
    await writeFile(ownerFile, 'partial', { mode: 0o600 });
    await expectToRejectCode(
      createAgentHq({
        stateRoot,
        allowedRoots: [root],
        isPreviousRuntimeStopped: async () => true,
      }),
      'JG_AGENT_HQ_RUNTIME_ALREADY_OWNED',
      'The HQ runtime is already owned',
    );
    expect(await readFile(ownerFile, 'utf8')).toBe('partial');
    await rm(join(stateLocks(stateRoot).root, 'runtime'), { recursive: true });
    const external = join(root, 'external.sqlite');
    await writeFile(external, 'untouched');
    await symlink(external, join(stateRoot, 'hq.sqlite'));
    await expect(createAgentHq({ stateRoot, allowedRoots: [root] })).rejects.toThrow(
      'state file is unsafe',
    );
    expect(await readFile(external, 'utf8')).toBe('untouched');
    expect((await readdir(stateRoot)).sort()).toStrictEqual(['.runtime', 'hq.sqlite']);
    expect((await inspectLock('runtime', stateLocks(stateRoot))).state).toBe('free');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(['startup', 'error then exit', 'exit'])(
  'SQLite worker loss during %s shuts down the runtime and preserves unconfirmed ownership',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'jg-hq-worker-'));
    const stateRoot = join(root, 'state');
    let runtime: IAgentHq | undefined;
    let worker: Worker | undefined;
    const capture = (started: Worker) => {
      worker = started;
    };
    try {
      vi.stubEnv('PATH', root);
      process.once('worker', capture);
      const start = createAgentHq({
        stateRoot,
        allowedRoots: [root],
        initializeHostStorage: async () => {
          if (!worker) throw new Error('Missing SQLite worker');
          if (mode === 'startup') await worker.terminate();
        },
      });
      if (mode === 'startup') {
        await expectToRejectCode(start, 'JG_AGENT_HQ_STORE_FAILED', 'The HQ store failed');
        expect(await readdir(stateLocks(stateRoot).root)).toStrictEqual([]);
      } else {
        runtime = await start;
        if (!worker) throw new Error('Missing SQLite worker');
        const cause = new Error('injected worker failure');
        if (mode === 'error then exit') {
          const pending = runtime.request({ kind: 'suggest-thread-name', topic: 'Worker loss' });
          worker.emit('error', cause);
          await expectToRejectCode(pending, 'JG_AGENT_HQ_STORE_FAILED', cause.message);
        }
        await worker.terminate();
        await expectToRejectCode(
          runtime.request({ kind: 'status' }),
          'JG_AGENT_HQ_RUNTIME_NOT_RUNNING',
        );
        await expectToRejectCode(runtime.closed, 'JG_AGENT_HQ_STORE_FAILED', 'The HQ store failed');
        if (mode === 'error then exit')
          await expect(runtime.closed).rejects.toMatchObject({ cause });
        await expectToRejectCode(runtime.close(), 'JG_AGENT_HQ_STORE_FAILED');
        // the worker cannot confirm releaseControls after admission has opened
        expect(await inspectLock('runtime', stateLocks(stateRoot))).toMatchObject({
          state: 'held',
          owner: { pid: process.pid, nonce: runtime.runtimeEpoch },
        });
      }
      expect(await readdir(stateRoot)).not.toContain('hq.sock');
    } finally {
      process.off('worker', capture);
      await runtime?.close().catch(() => undefined);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('a corrupt SQLite file fails worker startup without deleting stored content or retaining a live owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jg-hq-database-'));
  const stateRoot = join(root, 'state');
  try {
    await mkdir(stateRoot, { mode: 0o700 });
    await writeFile(join(stateRoot, 'action.key'), Buffer.alloc(32, 1), { mode: 0o600 });
    await writeFile(join(stateRoot, 'hq.sqlite'), 'corrupt SQLite content', { mode: 0o600 });
    await expectToRejectCode(
      createAgentHq({ stateRoot, allowedRoots: [root] }),
      'JG_AGENT_HQ_STORAGE_INVALID',
      'The HQ storage is invalid',
    );
    // the runtime released its lock, leaving the empty locks folder
    expect((await readdir(stateRoot)).sort()).toStrictEqual([
      '.runtime',
      'action.key',
      'hq.sqlite',
    ]);
    expect(await readdir(stateLocks(stateRoot).root)).toStrictEqual([]);
    expect(await readFile(join(stateRoot, 'hq.sqlite'), 'utf8')).toBe('corrupt SQLite content');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(['missing', 'truncated', 'oversized', 'linked'])(
  'an existing store with a %s action key cannot silently replace its receipt identity',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'jg-hq-action-key-'));
    const stateRoot = join(root, 'state');
    try {
      await mkdir(stateRoot, { mode: 0o700 });
      await writeFile(join(stateRoot, 'hq.sqlite'), 'preserved database bytes', { mode: 0o600 });
      if (mode === 'linked') {
        const keyPath = join(root, 'external.key');
        await writeFile(keyPath, Buffer.alloc(32, 1), { mode: 0o600 });
        await symlink(keyPath, join(stateRoot, 'action.key'));
      } else if (mode !== 'missing')
        await writeFile(
          join(stateRoot, 'action.key'),
          Buffer.alloc(mode === 'truncated' ? 16 : 64, 1),
          { mode: 0o600 },
        );
      await expectToRejectCode(
        createAgentHq({ stateRoot, allowedRoots: [root] }),
        'JG_AGENT_HQ_ACTION_KEY_UNAVAILABLE',
        'The HQ action key is unavailable',
      );
      expect(await readFile(join(stateRoot, 'hq.sqlite'), 'utf8')).toBe('preserved database bytes');
      expect((await inspectLock('runtime', stateLocks(stateRoot))).state).toBe('free');
      if (mode === 'missing') expect(await readdir(stateRoot)).not.toContain('action.key');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('lost native output makes the provider unavailable while the independent host and store remain usable', async () => {
  await withRuntime(async ({ workspaceRoot, control, request }) => {
    await control({ mode: 'exit-on-list' });
    expect(
      await request({ kind: 'threads', providers: ['codex'], workspaceRoots: [workspaceRoot] }),
    ).toStrictEqual({
      kind: 'threads',
      result: { data: [], nextCursor: null, unavailable: [{ provider: 'codex', workspaceRoot }] },
    });
    expect(await request({ kind: 'status' })).toMatchObject({
      kind: 'status',
      result: {
        store: 'ready',
        providers: expect.arrayContaining([
          { provider: 'codex', state: 'unavailable', version: 'codex-cli/fixture' },
        ]),
      },
    });
  });
});

test('Codex connects through the shared daemon proxy, and a failed daemon start never connects', async () => {
  const readCommands = async (root: string): Promise<unknown[]> =>
    (await readFile(join(root, 'commands.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  await withRuntime(async ({ root, workspaceRoot, control, request }) => {
    await control({ ping: true, fragmentFrames: true });
    const reply = await request({
      kind: 'threads',
      providers: ['codex'],
      workspaceRoots: [workspaceRoot],
    });
    if (reply.kind !== 'threads') throw new Error('wrong response');
    expect(reply.result.data[0]).toMatchObject({ nativeId: 'thread-1023' });
    expect(await readCommands(root)).toStrictEqual([
      ['app-server', 'daemon', 'start'],
      ['app-server', 'proxy'],
    ]);
    expect(await readFile(join(root, 'pongs.jsonl'), 'utf8')).toBe('keepalive\n');
  });
  await withRuntime(async ({ workspaceRoot, control, request }) => {
    await control({ wrongAccept: true });
    expect(
      await request({ kind: 'threads', providers: ['codex'], workspaceRoots: [workspaceRoot] }),
    ).toMatchObject({ result: { data: [], unavailable: [{ provider: 'codex', workspaceRoot }] } });
  });
  await withRuntime(async ({ root, workspaceRoot, control, request }) => {
    await control({ daemonFailure: true });
    expect(
      await request({ kind: 'threads', providers: ['codex'], workspaceRoots: [workspaceRoot] }),
    ).toMatchObject({ result: { data: [], unavailable: [{ provider: 'codex', workspaceRoot }] } });
    const commands = await readCommands(root);
    expect(commands).toContainEqual(['app-server', 'daemon', 'start']);
    expect(commands).not.toContainEqual(['app-server', 'proxy']);
  });
});

test("a host's daemon launcher runs the shared daemon's start, and the proxy still runs directly", async () => {
  const readLines = async (path: string): Promise<unknown[]> =>
    (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const launcherRoot = await mkdtemp(join(tmpdir(), 'jg-hq-launcher-'));
  try {
    // stands in for a launcher such as systemd-run: it records its arguments, then runs the rest
    const launcher = join(launcherRoot, 'launcher');
    await writeFile(
      launcher,
      String.raw`#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const [option, command, ...args] = process.argv.slice(2);
appendFileSync(join(process.env.JG_HQ_FIXTURE_DIRECTORY,'launcher.jsonl'),JSON.stringify([option,command,...args])+'\n');
process.exitCode = spawnSync(command,args,{ stdio: 'inherit' }).status ?? 1;
`,
      { mode: 0o755 },
    );
    for (const codexDaemonLauncher of [[], ['']])
      await expectToRejectCode(
        createAgentHq({
          stateRoot: join(launcherRoot, 'state'),
          allowedRoots: [launcherRoot],
          codexDaemonLauncher,
        }),
        'JG_AGENT_HQ_REQUEST_INVALID',
      );
    await withRuntime(
      async ({ root, workspaceRoot, request }) => {
        const reply = await request({
          kind: 'threads',
          providers: ['codex'],
          workspaceRoots: [workspaceRoot],
        });
        if (reply.kind !== 'threads') throw new Error('wrong response');
        expect(reply.result.data[0]).toMatchObject({ nativeId: 'thread-1023' });
        expect(await readLines(join(root, 'launcher.jsonl'))).toStrictEqual([
          ['--fixture-scope', 'codex', 'app-server', 'daemon', 'start'],
        ]);
        expect(await readLines(join(root, 'commands.jsonl'))).toStrictEqual([
          ['app-server', 'daemon', 'start'],
          ['app-server', 'proxy'],
        ]);
      },
      { codexDaemonLauncher: [launcher, '--fixture-scope'] },
    );
  } finally {
    await rm(launcherRoot, { recursive: true, force: true });
  }
});

test(
  'a missed daemon keepalive records connection loss and rejoins a matching Codex session',
  // the keepalive interval is fixed at 10 seconds, so detection takes up to two intervals
  { timeout: 45_000 },
  async () => {
    await withRuntime(async ({ workspaceRoot, control, request }) => {
      const status = HqResponseSchema.parse(await request({ kind: 'status' }));
      if (status.kind !== 'status') throw new Error('wrong response');
      const actionId = randomUUID();
      await request({
        kind: 'action',
        action: {
          id: actionId,
          runtimeEpoch: status.result.runtimeEpoch,
          command: { kind: 'thread-create', provider: 'codex', workspaceRoot, name: 'keepalive' },
        },
      });
      await expect
        .poll(async () => {
          const receipt = await request({ kind: 'receipt', actionId });
          return receipt.kind === 'receipt' ? receipt.result?.delivery : null;
        })
        .toBe('acknowledged');
      const receipt = await request({ kind: 'receipt', actionId });
      if (receipt.kind !== 'receipt' || !receipt.result?.threadId) throw new Error('no thread');
      const threadId = receipt.result.threadId;
      const nativeId = receipt.result.nativeThreadId!;
      await control({
        ignorePings: true,
        threadStatuses: { [nativeId]: { type: 'idle' } },
        threadTurns: { [nativeId]: [] },
      });
      await expect
        .poll(
          async () => {
            const transitions = await request({ kind: 'session-states', limit: 128 });
            return (
              transitions.kind === 'session-states' &&
              transitions.result.data.some(
                (entry) =>
                  entry.threadId === threadId &&
                  entry.ownership === 'uncertain' &&
                  entry.state === 'unknown',
              )
            );
          },
          { timeout: 30_000, interval: 250 },
        )
        .toBe(true);
      await expect
        .poll(() => request({ kind: 'managed-thread', threadId }))
        .toMatchObject({
          kind: 'managed-thread',
          result: { ownership: 'managed', state: 'idle' },
        });
    });
  },
);

test(
  'unconfirmed native startup cleanup preserves runtime ownership evidence',
  { timeout: 15_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'jg-hq-cleanup-'));
    const stateRoot = join(root, 'state');
    const realKill = process.kill.bind(process);
    let runtime: IAgentHq | undefined;
    try {
      const bin = await installCodexFixture(root);
      await writeFile(join(root, 'control.json'), JSON.stringify({ mode: 'malformed' }));
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      vi.stubEnv('JG_HQ_FIXTURE_DIRECTORY', root);
      vi.stubEnv('JG_HQ_FIXTURE_WORKSPACE', root);
      runtime = await createAgentHq({ stateRoot, allowedRoots: [root] });
      // only the OS termination-observation boundary is uncertain; actual signals still run
      const probe = vi
        .spyOn(process, 'kill')
        .mockImplementation((pid, signal) =>
          pid < 0 && signal === 0 ? true : realKill(pid, signal),
        );
      try {
        await expectToRejectCode(
          runtime.request({
            kind: 'items',
            provider: 'codex',
            workspaceRoot: root,
            nativeId: 'thread-1023',
          }),
          'JG_AGENT_HQ_CODEX_FAILED',
          'The Codex integration failed',
        );
        await expectToRejectCode(runtime.close(), 'JG_AGENT_HQ_TRANSPORT_FAILED');
        // the unconfirmed cleanup keeps the runtime lock held
        expect(await inspectLock('runtime', stateLocks(stateRoot))).toMatchObject({
          state: 'held',
          owner: { pid: process.pid },
        });
      } finally {
        probe.mockRestore();
      }
      const pids = PidsSchema.parse(JSON.parse(await readFile(join(root, 'pids.json'), 'utf8')));
      expect(isAlive(pids.parent)).toBe(false);
      expect(isAlive(pids.child)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'the installed CLI serves, browses, and confirms an actual shutdown',
  { timeout: 20_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'jg-hq-cli-'));
    const stateRoot = join(root, 'state');
    const cli = new URL('../../dist/cli/cli.js', import.meta.url).pathname;
    let host: ReturnType<typeof execFile> | undefined;
    let hostClosed: Promise<void> | undefined;
    try {
      const bin = await installCodexFixture(root);
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        JG_HQ_FIXTURE_DIRECTORY: root,
        JG_HQ_FIXTURE_WORKSPACE: root,
      };
      host = execFile(
        process.execPath,
        [cli, 'serve', '--state-root', stateRoot, '--workspace-root', root],
        { env },
      );
      hostClosed = new Promise<void>((resolve, reject) =>
        host!.once('close', (code) =>
          code === 0 ? resolve() : reject(new Error(`CLI exited ${code}`)),
        ),
      );
      void hostClosed.catch(() => undefined);
      let output = '';
      await new Promise<void>((resolve, reject) => {
        host!.once('error', reject);
        host!.stdout!.on('data', (chunk: Buffer) => {
          output += chunk;
          if (output.includes('\n')) resolve();
        });
        host!.once('close', () => reject(new Error('CLI stopped before readiness')));
      });
      const listing = await execute(
        process.execPath,
        [
          cli,
          'threads',
          '--state-root',
          stateRoot,
          '--workspace-root',
          root,
          '--provider',
          'codex',
          '--limit',
          '2',
        ],
        { env },
      );
      expect(HqResponseSchema.parse(JSON.parse(listing.stdout))).toMatchObject({
        kind: 'threads',
        result: { data: [{ nativeId: 'thread-1023' }, { nativeId: 'thread-1022' }] },
      });
      const stopped = await execute(process.execPath, [cli, 'stop', '--state-root', stateRoot], {
        env,
      });
      expect(JSON.parse(stopped.stdout)).toMatchObject({
        kind: 'stop',
        result: { state: 'stopped' },
      });
      await hostClosed;
      // the runtime released its lock, leaving the empty locks folder
      expect((await readdir(stateRoot)).sort()).toStrictEqual([
        '.runtime',
        'action.key',
        'hq.sqlite',
      ]);
      expect(await readdir(stateLocks(stateRoot).root)).toStrictEqual([]);
    } finally {
      if (host?.exitCode === null) {
        host.kill('SIGTERM');
        await hostClosed?.catch(() => undefined);
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'a crashed host retains ownership evidence, and a Codex session it cannot rejoin needs explicit recovery before queued work continues',
  { timeout: 20_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'jg-hq-crash-'));
    const stateRoot = join(root, 'state');
    let host: ReturnType<typeof execFile> | undefined;
    let hostClosed: Promise<void> | undefined;
    let recovered: IAgentHq | undefined;
    const until = async <T>(read: () => Promise<T>, ready: (result: T) => boolean): Promise<T> => {
      const deadline = Date.now() + 3000;
      let result = await read();
      while (!ready(result) && Date.now() < deadline) {
        await wait(10);
        result = await read();
      }
      expect(ready(result)).toBe(true);
      return result;
    };
    try {
      const bin = await installCodexFixture(root);
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        JG_HQ_FIXTURE_DIRECTORY: root,
        JG_HQ_FIXTURE_WORKSPACE: root,
      };
      host = execFile(
        process.execPath,
        [
          new URL('../../dist/cli/cli.js', import.meta.url).pathname,
          'serve',
          '--state-root',
          stateRoot,
          '--workspace-root',
          root,
        ],
        { env },
      );
      hostClosed = new Promise<void>((resolve) => host!.once('close', () => resolve()));
      await new Promise<void>((resolve, reject) => {
        let output = '';
        host!.once('error', reject);
        host!.once('close', () => reject(new Error('host exited before readiness')));
        host!.stdout!.on('data', (chunk: Buffer) => {
          output += chunk;
          if (output.includes('\n')) resolve();
        });
      });
      const status = await requestAgentHq(stateRoot, { kind: 'status' });
      if (status.kind !== 'status') throw new Error('wrong response');
      const epoch = status.result.runtimeEpoch;
      const created = await requestAgentHq(stateRoot, {
        kind: 'action',
        action: {
          id: randomUUID(),
          runtimeEpoch: epoch,
          command: {
            kind: 'thread-create',
            provider: 'codex',
            workspaceRoot: root,
            name: 'recover-work',
          },
        },
      });
      if (created.kind !== 'action') throw new Error('wrong response');
      const threadId = created.result.threadId!;
      await until(
        () => requestAgentHq(stateRoot, { kind: 'managed-thread', threadId }),
        (response) => response.kind === 'managed-thread' && response.result?.state === 'idle',
      );
      await writeFixtureControl(root, 'control.json', { holdTurn: true });
      const actionId = randomUUID();
      await requestAgentHq(stateRoot, {
        kind: 'action',
        action: {
          id: actionId,
          runtimeEpoch: epoch,
          command: {
            kind: 'message',
            threadId,
            input: { kind: 'text', text: 'Work interrupted by the host crash' },
          },
        },
      });
      const active = await until(
        () => requestAgentHq(stateRoot, { kind: 'managed-thread', threadId }),
        (response) => response.kind === 'managed-thread' && response.result?.state === 'running',
      );
      if (active.kind !== 'managed-thread') throw new Error('wrong response');
      const queuedId = randomUUID();
      await requestAgentHq(stateRoot, {
        kind: 'action',
        action: {
          id: queuedId,
          runtimeEpoch: epoch,
          command: {
            kind: 'queue',
            threadId,
            expectedTurnId: active.result!.activeTurnId!,
            input: { kind: 'text', text: 'Only continue after explicit recovery' },
          },
        },
      });
      host.kill('SIGKILL');
      await hostClosed;
      const pids = PidsSchema.parse(JSON.parse(await readFile(join(root, 'pids.json'), 'utf8')));
      await until(async () => !isAlive(pids.parent) && !isAlive(pids.child), Boolean);
      await expect(createAgentHq({ stateRoot, allowedRoots: [root] })).rejects.toThrow(
        'already owned',
      );
      const left = await inspectLock('runtime', stateLocks(stateRoot));
      expect(left).toMatchObject({
        state: 'owner-gone',
        owner: { nonce: epoch, pid: host.pid },
      });
      // Explicit operator recovery in this disposable fixture follows proof that the exact owner and children stopped.
      expect((await lstat(join(stateRoot, 'hq.sock'))).isSocket()).toBe(true);
      await rm(join(stateRoot, 'hq.sock'));
      if (!left.owner) throw new Error('Missing runtime owner');
      await (
        await acquireLock('runtime', { ...stateLocks(stateRoot), recoverFrom: left.owner })
      ).release();
      vi.stubEnv('PATH', env.PATH);
      vi.stubEnv('JG_HQ_FIXTURE_DIRECTORY', root);
      vi.stubEnv('JG_HQ_FIXTURE_WORKSPACE', root);
      // the daemon reports the session failed, so the new runtime can't rejoin it
      const nativeId = active.result!.nativeId!;
      await writeFixtureControl(root, 'control.json', {
        threadStatuses: { [nativeId]: { type: 'systemError' } },
      });
      recovered = await createAgentHq({ stateRoot, allowedRoots: [root] });
      const quarantined = await until(
        () => recovered!.request({ kind: 'managed-thread', threadId }),
        (response) =>
          response.kind === 'managed-thread' && response.result?.ownership === 'uncertain',
      );
      expect(quarantined).toMatchObject({
        result: { id: threadId, name: 'recover-work', ownership: 'uncertain', state: 'unknown' },
      });
      expect(await readFile(join(root, 'calls.jsonl'), 'utf8')).not.toContain(
        '"method":"thread/resume"',
      );
      await writeFixtureControl(root, 'control.json', {});
      expect(await recovered.request({ kind: 'receipt', actionId: queuedId })).toMatchObject({
        result: { delivery: 'queued' },
      });
      const newStatus = await recovered.request({ kind: 'status' });
      if (newStatus.kind !== 'status') throw new Error('wrong response');
      const recoveryId = randomUUID();
      await recovered.request({
        kind: 'action',
        action: {
          id: recoveryId,
          runtimeEpoch: newStatus.result.runtimeEpoch,
          command: {
            kind: 'thread-recover',
            threadId,
            recovery: { kind: 'resume' },
            operatorConfirmation: 'The exact crashed owner and native children have stopped',
          },
        },
      });
      await until(
        () => recovered!.request({ kind: 'managed-thread', threadId }),
        (response) => response.kind === 'managed-thread' && response.result?.state === 'idle',
      );
      expect(await recovered.request({ kind: 'receipt', actionId: queuedId })).toMatchObject({
        result: { delivery: 'queued' },
      });
      const calls = await readFile(join(root, 'calls.jsonl'), 'utf8');
      expect(
        calls.split('\n').filter((line) => line.includes('"method":"turn/start"')),
      ).toHaveLength(1);
    } finally {
      try {
        if (host?.exitCode === null && host.signalCode === null) {
          host.kill('SIGTERM');
          await hostClosed;
        }
        await recovered?.close();
        await rm(root, { recursive: true, force: true });
      } finally {
        vi.unstubAllEnvs();
      }
    }
  },
);

test('locks lists the machine locks with their holders, alive or gone, without taking or creating any', async () => {
  await withRuntime(async ({ root, stateRoot, workspaceRoot, runtime }) => {
    // the runtime and the holder read this folder, never the machine's own locks folder
    const locksRoot = join(root, 'locks');
    vi.stubEnv('JG_LOCKS_ROOT', locksRoot);
    const read = async () => {
      const response = await runtime.request({ kind: 'locks' });
      if (response.kind !== 'locks') throw new Error('wrong response');
      return response.result;
    };
    expect(await read()).toStrictEqual({ data: [], isTruncated: false });
    await expect(lstat(locksRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    const name = 'jesusgraterol.jg-agent-hq.locks-read';
    // jg-locks run holds the lock while its command runs, in the holder's own process group
    const holder = spawn(
      process.execPath,
      [
        new URL('../../node_modules/jg-locks/dist/cli/cli.js', import.meta.url).pathname,
        'run',
        name,
        '--',
        process.execPath,
        '-e',
        "process.stdout.write(process.pid+'\\n');setInterval(()=>{},1<<30)",
      ],
      { cwd: workspaceRoot, detached: true, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const holderExited = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
    try {
      const commandPid = await new Promise<number>((resolve, reject) => {
        holder.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
        holder.once('exit', (code) => reject(new Error(`The lock holder exited with ${code}`)));
      });
      const held = await read();
      expect(held).toMatchObject({
        data: [
          {
            name,
            state: 'held',
            owner: {
              pid: holder.pid,
              hostname: hostname(),
              program: basename(process.execPath),
              cwd: await realpath(workspaceRoot),
              metadata: {},
            },
            isOwnerAlive: true,
          },
        ],
        isTruncated: false,
      });
      const cli = new URL('../../dist/cli/cli.js', import.meta.url).pathname;
      expect(
        JSON.parse(
          (await execute(process.execPath, [cli, 'locks', '--state-root', stateRoot])).stdout,
        ),
      ).toStrictEqual({ schemaVersion: 1, kind: 'locks', result: held });
      await expect(
        execute(process.execPath, [cli, 'locks', '--state-root', stateRoot, '--provider', 'codex']),
      ).rejects.toThrow();
      // a holder killed before it released leaves the lock to its dead owner
      process.kill(-holder.pid!, 'SIGKILL');
      await holderExited;
      await expect.poll(() => isAlive(commandPid)).toBe(false);
      expect(await read()).toStrictEqual({
        data: [{ ...held.data[0], state: 'owner-gone', isOwnerAlive: false }],
        isTruncated: false,
      });
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) {
        process.kill(-holder.pid!, 'SIGKILL');
        await holderExited;
      }
    }
  });
});

// a runtime that held the state root and is gone: its lock and its socket stay behind
const killRuntimeHolder = async (stateRoot: string): Promise<number> => {
  const holder = spawn(
    process.execPath,
    [
      '-e',
      "require('node:net').createServer().listen(process.argv[1], () => console.log('listening'))",
      join(stateRoot, 'hq.sock'),
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()));
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  holder.kill('SIGKILL');
  await exited;
  return (await leaveLock(stateLocks(stateRoot).root, 'runtime')).pid;
};

test('a runtime that stopped without releasing its state root is replaced once the host proves it stopped, clearing its leftover socket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jg-hq-reclaim-'));
  const stateRoot = join(root, 'state');
  let runtime: IAgentHq | undefined;
  try {
    await mkdir(stateRoot, { mode: 0o700 });
    const pid = await killRuntimeHolder(stateRoot);
    expect((await lstat(join(stateRoot, 'hq.sock'))).isSocket()).toBe(true);
    const check = vi.fn(async () => true);
    runtime = await createAgentHq({
      stateRoot,
      allowedRoots: [root],
      isPreviousRuntimeStopped: check,
    });
    expect(check).toHaveBeenCalledWith({ pid, createdAt: expect.any(String) });
    expect(await requestAgentHq(stateRoot, { kind: 'status' })).toMatchObject({
      kind: 'status',
      result: { store: 'ready' },
    });
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a symbolic link at the control socket path is never removed, even when the previous runtime is proven stopped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jg-hq-reclaim-link-'));
  const stateRoot = join(root, 'state');
  try {
    await mkdir(stateRoot, { mode: 0o700 });
    await killRuntimeHolder(stateRoot);
    await rm(join(stateRoot, 'hq.sock'));
    const target = join(root, 'elsewhere');
    await writeFile(target, 'untouched');
    await symlink(target, join(stateRoot, 'hq.sock'));
    await expectToRejectCode(
      createAgentHq({
        stateRoot,
        allowedRoots: [root],
        isPreviousRuntimeStopped: async () => true,
      }),
      'JG_AGENT_HQ_TRANSPORT_FAILED',
    );
    expect((await lstat(join(stateRoot, 'hq.sock'))).isSymbolicLink()).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('untouched');
    // the failed start released the lock it took over
    expect((await inspectLock('runtime', stateLocks(stateRoot))).state).toBe('free');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a starter without a check fails while a reclaimer waits in its check, and the reclaimer then owns the runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jg-hq-reclaim-race-'));
  const stateRoot = join(root, 'state');
  let runtime: IAgentHq | undefined;
  try {
    await mkdir(stateRoot, { mode: 0o700 });
    await killRuntimeHolder(stateRoot);
    let proceed = (): void => undefined;
    let checking = (): void => undefined;
    const isChecking = new Promise<void>((resolve) => {
      checking = resolve;
    });
    const reclaimer = createAgentHq({
      stateRoot,
      allowedRoots: [root],
      isPreviousRuntimeStopped: () => {
        checking();
        return new Promise((resolve) => {
          proceed = () => resolve(true);
        });
      },
    });
    await isChecking;
    await expectToRejectCode(
      createAgentHq({ stateRoot, allowedRoots: [root] }),
      'JG_AGENT_HQ_RUNTIME_ALREADY_OWNED',
      'The HQ runtime is already owned',
    );
    proceed();
    runtime = await reclaimer;
    expect(await requestAgentHq(stateRoot, { kind: 'status' })).toMatchObject({
      kind: 'status',
      result: { store: 'ready' },
    });
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});
