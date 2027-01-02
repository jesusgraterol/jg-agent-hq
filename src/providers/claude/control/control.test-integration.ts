// @vitest-environment node
import { randomUUID } from 'node:crypto';
import fs, { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { signHmac } from 'jg-crypto';
import { expectToRejectCode } from 'jg-exception/testing';
import { hasErrorCode } from 'jg-exception';
import { createAgentHq } from 'jg-agent-hq';
import type {
  IActionCommand,
  IActionEnvelope,
  IManagedThread,
  IHistoryItem,
} from 'jg-agent-hq/contracts';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';

import { writeFixtureControl } from '../../../../scripts/test-support/index.js';

import {
  claudeRecord,
  waitForWarmUp,
  withClaudeRuntime,
  type IClaudeFixture,
} from '../../../../scripts/test-support/claude-runtime.js';
import {
  countHeldDelays,
  releaseHeldDelays,
  startHoldingDelays,
  stopHoldingDelays,
} from '../../../../scripts/test-support/delays.js';

import { createClaudeControl } from './control.js';

// the 60-minute idle period is released by the tests instead of waited out
vi.mock('jg-utilities', async (original) => {
  const actual = await original<typeof import('jg-utilities')>();
  const { holdDelays } = await import('../../../../scripts/test-support/delays.js');
  return { ...actual, delay: holdDelays(actual.delay) };
});
startHoldingDelays(3_600);

test.each(['missing', `${randomUUID()}:turn`, `${randomUUID()}:steer:steer`, 'not-a-uuid:steer'])(
  'Claude rejects an invalid internal steer request identity before opening a native session: %s',
  async (requestId) => {
    const control = createClaudeControl();
    await expectToRejectCode(
      control.steer(requestId, randomUUID(), randomUUID(), 'Exact input'),
      'JG_AGENT_HQ_ACTION_CONFLICT',
      'The HQ action conflicts with its recorded state',
    );
  },
);

const readStarts = async (fixture: IClaudeFixture) =>
  (await readFile(join(fixture.root, 'claude-starts.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => z.object({ id: z.string(), args: z.array(z.string()) }).parse(JSON.parse(line)));
const readPids = async (fixture: IClaudeFixture) =>
  (await readFile(join(fixture.root, 'claude-pids.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => z.object({ pid: z.number().int() }).parse(JSON.parse(line)).pid);
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// ends the idle period of every waiting session and waits until their processes are gone
const parkIdleSessions = async (fixture: IClaudeFixture, count = 1) => {
  await expect.poll(() => countHeldDelays(3_600)).toBe(count);
  const running = (await readPids(fixture)).filter(isRunning).length;
  expect(releaseHeldDelays(3_600)).toBe(count);
  await expect
    .poll(async () => (await readPids(fixture)).filter(isRunning).length)
    .toBe(running - count);
};

const actions = async (fixture: IClaudeFixture) => {
  const status = await fixture.request({ kind: 'status' });
  if (status.kind !== 'status') throw new Error('Missing status');
  const envelope = (command: IActionCommand): IActionEnvelope => ({
    id: randomUUID(),
    runtimeEpoch: status.result.runtimeEpoch,
    command,
  });
  const submit = async (action: IActionEnvelope) => {
    const response = await fixture.request({ kind: 'action', action });
    if (response.kind !== 'action') throw new Error('Missing admission');
    return response.result;
  };
  const receipt = async (id: string) => {
    const response = await fixture.request({ kind: 'receipt', actionId: id });
    if (response.kind !== 'receipt' || !response.result) throw new Error('Missing receipt');
    return response.result;
  };
  const thread = async (id: string): Promise<IManagedThread> => {
    const response = await fixture.request({ kind: 'managed-thread', threadId: id });
    if (response.kind !== 'managed-thread' || !response.result) throw new Error('Missing thread');
    return response.result;
  };
  const until = async <T>(
    read: () => Promise<T>,
    ready: (result: T) => boolean,
    timeout = 5000,
  ): Promise<T> => {
    const deadline = performance.now() + timeout;
    let result = await read();
    while (!ready(result) && performance.now() < deadline) {
      await wait(10);
      result = await read();
    }
    expect(ready(result), JSON.stringify(result)).toBe(true);
    return result;
  };
  const settled = (id: string) =>
    until(
      () => receipt(id),
      (result) => result.delivery === 'acknowledged',
    );
  const create = async (name = 'fix-login', provider: 'codex' | 'claude' = 'claude') => {
    const action = envelope({
      kind: 'thread-create',
      provider,
      workspaceRoot: fixture.workspaceRoot,
      name,
    });
    const admitted = await submit(action);
    await settled(action.id);
    return { action, thread: await thread(admitted.threadId!) };
  };
  const calls = async () =>
    (await readFile(join(fixture.root, 'claude-calls.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            type: string;
            uuid?: string;
            batch?: string;
            request?: { subtype: string };
            response?: { request_id: string; response: unknown };
          },
      );
  const approvals = async (threadId: string) => {
    const response = await fixture.request({ kind: 'approvals', threadId, state: 'pending' });
    if (response.kind !== 'approvals') throw new Error('Missing approvals');
    return response.result.data;
  };
  const message = async (threadId: string, text = 'Please inspect this example') => {
    const action = envelope({ kind: 'message', threadId, input: { kind: 'text', text: text } });
    await submit(action);
    return action;
  };
  return {
    status,
    envelope,
    submit,
    receipt,
    thread,
    until,
    settled,
    create,
    calls,
    approvals,
    message,
  };
};

type IQuarantinedInventory = {
  fixture: IClaudeFixture;
  api: Awaited<ReturnType<typeof actions>>;
  left: IManagedThread;
  right: IManagedThread;
  leftPid: number;
  rightPid: number;
  agent: {
    sessionId: string;
    cwd: string;
    pid: number;
    kind: string;
    status: string;
    startedAt: number;
  };
  poll(): Promise<void>;
  background(): Promise<number>;
};

/** Owns controlled observer intervals alongside the existing complete runtime fixture teardown. */
const withControlledObserver = async (
  run: (fixture: IClaudeFixture) => Promise<void>,
): Promise<void> => {
  startHoldingDelays(5, 30);
  try {
    await withClaudeRuntime(run);
  } finally {
    stopHoldingDelays();
    startHoldingDelays(3_600);
  }
  expect(countHeldDelays(5)).toBe(0);
  expect(countHeldDelays(30)).toBe(0);
};

/** Runs the complete runtime/registry/store path with one controlled native inventory poll. */
const withQuarantinedInventory = async (
  run: (context: IQuarantinedInventory) => Promise<void>,
  hasBackgroundTask = true,
): Promise<void> => {
  await withControlledObserver(async (fixture) => {
    const api = await actions(fixture);
    const { thread: left } = await api.create('quarantined-native-inventory');
    const { thread: right } = await api.create('native-inventory-peer');
    const [leftPid, rightPid] = await readPids(fixture);
    await fixture.control({
      backgroundTask: hasBackgroundTask,
      frames: [
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'No preceding block' },
          },
        },
      ],
    });
    await api.message(left.id);
    await expect
      .poll(() => api.thread(left.id))
      .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
    const background = async () =>
      (await fixture.request({ kind: 'live-items', threadId: left.id })).result.backgroundCommands;
    await expect.poll(background).toBe(hasBackgroundTask ? 1 : 0);
    const agent = {
      sessionId: left.nativeId!,
      cwd: fixture.workspaceRoot,
      pid: leftPid!,
      kind: 'interactive',
      status: 'idle',
      startedAt: 1_700_000_000_000,
    };
    const runs = async () =>
      (await readFile(join(fixture.root, 'claude-agents-runs.jsonl'), 'utf8')).trim().split('\n')
        .length;
    const poll = async () => {
      await expect.poll(() => countHeldDelays(5)).toBe(1);
      const before = await runs();
      expect(releaseHeldDelays(5)).toBe(1);
      await expect.poll(() => countHeldDelays(5)).toBe(1);
      expect(await runs()).toBe(before + 1);
    };
    await writeFixtureControl(fixture.root, 'claude-agents.json', { agents: [agent] });
    await fixture.request({ kind: 'observation-pace', pace: 'live' });
    await poll();
    expect(isRunning(-leftPid!)).toBe(true);
    await run({
      fixture,
      api,
      left,
      right,
      leftPid: leftPid!,
      rightPid: rightPid!,
      agent,
      poll,
      background,
    });
  });
};

test('Claude creates and names an idle native session, deduplicates input and reconciles live items with native history', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const capabilities = await fixture.runtime.request({
      kind: 'capabilities',
      provider: 'claude',
    });
    expect(capabilities).toMatchObject({
      kind: 'capabilities',
      result: { operations: { steer: { state: 'supported' } } },
    });
    const created = await api.create();
    expect(created.thread).toMatchObject({ provider: 'claude', name: 'fix-login', state: 'idle' });
    expect((await api.submit(created.action)).threadId).toBe(created.thread.id);
    const starts = (await readFile(join(fixture.root, 'claude-starts.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; cwd: string });
    expect(starts).toHaveLength(1);
    expect(starts[0]!.cwd).toBe(fixture.workspaceRoot);
    expect(starts[0]!.args).toContain('--permission-prompt-tool=stdio');
    expect(
      starts[0]!.args.some((arg) =>
        /bare|dangerously|permission-mode|settings|system-prompt|no-session-persistence|mcp-config/.test(
          arg,
        ),
      ),
    ).toBe(false);
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(0);
    // the answer streams and is saved while its result waits, so the window holds the final items
    await fixture.control({ holdResult: true });
    const input = await api.message(created.thread.id);
    const live = await api.until(
      () => fixture.request({ kind: 'live-items', threadId: created.thread.id }),
      (response) =>
        response.kind === 'live-items' &&
        response.result.data.filter((item) => item.state === 'awaiting-flush').length === 2,
    );
    if (live.kind !== 'live-items') throw new Error('Missing live items');
    expect(live.result.data).toHaveLength(2);
    expect(live.result.data.every((item) => !item.nativeId.startsWith('live:'))).toBe(true);
    await fixture.control({ holdResult: true, releaseResult: true });
    const done = await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    expect(done.delivery).toBe('acknowledged');
    await api.submit(input);
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(1);
    // once the turn ends, its history holds both, and they leave the window without a client read
    await api.until(
      () => fixture.request({ kind: 'live-items', threadId: created.thread.id }),
      (response) => response.kind === 'live-items' && response.result.data.length === 0,
    );
    const thread = await fixture.request({
      kind: 'thread',
      provider: 'claude',
      workspaceRoot: fixture.workspaceRoot,
      nativeId: created.thread.nativeId!,
    });
    expect(thread).toMatchObject({
      result: { managedId: created.thread.id, ownership: 'managed' },
    });
  });
});

test.each(['text', 'skill'] as const)(
  'Claude settings notices preserve exact acknowledgement and one live/saved input for %s messages',
  async (kind) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture);
      const { thread } = await api.create();
      const text = kind === 'text' ? 'Inspect the selected session' : '/explicit-skill inspect';
      const catalog = await fixture.request({
        kind: 'skills',
        provider: 'claude',
        workspaceRoot: fixture.workspaceRoot,
        threadId: thread.id,
      });
      const skill = catalog.result.data.find((entry) => entry.name === 'explicit-skill')!;
      for (let index = 0; index < 2; index += 1) {
        await fixture.control({ modelNotice: true, holdResult: true });
        const action = api.envelope({
          kind: 'message',
          threadId: thread.id,
          input:
            kind === 'text'
              ? { kind: 'text', text }
              : { kind: 'skill', skillId: skill.id, arguments: 'inspect' },
          settings: { model: 'model-0001' },
        });
        await api.submit(action);
        const accepted = await api.settled(action.id);
        expect(accepted.nativeTurnId).not.toBeNull();
        const live = await fixture.request({ kind: 'live-items', threadId: thread.id });
        const inputs = live.result.data.filter(
          (item) => item.kind === 'user-message' && item.turnId === accepted.nativeTurnId,
        );
        expect(inputs).toHaveLength(1);
        expect(inputs[0]).toMatchObject({
          text,
          provenance: { actionId: action.id, nativeInputId: accepted.nativeTurnId },
        });
        await fixture.control({ modelNotice: true, holdResult: true, releaseResult: true });
        await api.until(
          () => api.receipt(action.id),
          (receipt) => receipt.completion === 'completed',
        );
        const saved = await fixture.request({
          kind: 'items',
          provider: 'claude',
          workspaceRoot: fixture.workspaceRoot,
          nativeId: thread.nativeId!,
          turnId: accepted.nativeTurnId!,
        });
        const savedInputs = saved.result.data.filter((item) => item.kind === 'user-message');
        expect(savedInputs).toHaveLength(1);
        expect(savedInputs[0]).toMatchObject({
          text,
          provenance: { actionId: action.id, nativeInputId: accepted.nativeTurnId },
        });
        expect(await api.thread(thread.id)).toMatchObject({
          ownership: 'managed',
          state: 'completed',
        });
      }
      expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(2);
    });
  },
);

test('Claude live items present what history will: thinking and notifications left out, a live edit as a file change', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create();
    const [thinking, call, result, notification, answer] = Array.from({ length: 5 }, () =>
      randomUUID(),
    );
    const path = join(fixture.workspaceRoot, 'a.ts');
    const event = (body: unknown) => ({ type: 'stream_event', event: body });
    const script = {
      frames: [
        event({ type: 'message_start', message: { id: 'api-thinking' } }),
        event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
        {
          type: 'assistant',
          uuid: thinking,
          message: {
            id: 'api-thinking',
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 'private', signature: 'sig' }],
          },
        },
        event({ type: 'message_start', message: { id: 'api-edit' } }),
        event({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: {} },
        }),
        {
          type: 'assistant',
          uuid: call,
          message: {
            id: 'api-edit',
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: { file_path: path } },
            ],
          },
        },
        {
          type: 'user',
          uuid: result,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_edit', content: 'updated' }],
          },
          tool_use_result: {
            filePath: path,
            structuredPatch: [
              { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] },
            ],
          },
        },
        {
          type: 'user',
          uuid: notification,
          message: { role: 'user', content: '<task-notification>\n</task-notification>' },
        },
        {
          type: 'assistant',
          uuid: answer,
          message: {
            id: 'api-answer',
            role: 'assistant',
            content: [{ type: 'text', text: 'Edited.' }],
          },
        },
      ],
    };
    /*
     * the runtime clears a finished turn's live items once its saved history holds them, so
     * Claude's result waits until the live window has been read
     */
    await fixture.control({ ...script, holdResult: true });
    const input = await api.message(thread.id, 'Edit the file');
    await expect
      .poll(async () => {
        const live = await fixture.request({ kind: 'live-items', threadId: thread.id });
        return live.result.data.map((item) => item.nativeId);
      })
      .toContain(answer);
    const live = await fixture.request({ kind: 'live-items', threadId: thread.id });
    await fixture.control({ ...script, holdResult: true, releaseResult: true });
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    const shown = (item: IHistoryItem) => {
      const part = item.parts.find((p) => p.kind !== 'text');
      return {
        nativeId: item.nativeId,
        kind: item.kind,
        text: part?.preview ?? item.text,
        callId: part?.callId ?? null,
        outcome: part?.outcome ?? null,
        files: part?.files ?? [],
      };
    };
    const liveItems = live.result.data.map(shown);
    expect(liveItems.map((item) => item.nativeId)).toStrictEqual([
      expect.any(String),
      call,
      result,
      answer,
    ]);
    expect(liveItems[2]).toStrictEqual({
      nativeId: result,
      kind: 'file-change',
      text: `${path}\n@@ -1,1 +1,1 @@\n-old\n+new`,
      callId: 'toolu_edit',
      outcome: 'succeeded',
      files: [{ path, added: 1, removed: 1 }],
    });
    const history = await fixture.request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot: fixture.workspaceRoot,
      nativeId: thread.nativeId!,
    });
    if (history.kind !== 'items') throw new Error('Missing history');
    expect(history.result.data.map(shown).reverse()).toStrictEqual(liveItems);
  });
});

test('Claude queues one follow-up at a verified result boundary and never sends a duplicate', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ holdTurn: true });
    const first = await api.message(thread.id, 'First request');
    const accepted = await api.settled(first.id);
    const followUp = api.envelope({
      kind: 'queue',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      input: { kind: 'text', text: 'Next request' },
    });
    expect((await api.submit(followUp)).delivery).toBe('queued');
    await api.submit(followUp);
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(1);
    await fixture.control({ release: true });
    await api.until(
      () => api.receipt(followUp.id),
      (entry) => entry.completion === 'completed',
    );
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(2);
  });
});

test('Claude interrupt acknowledgement does not complete the turn or dispatch queued input', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ holdTurn: true, interruptDelay: 256 });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const queued = api.envelope({
      kind: 'queue',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      input: { kind: 'text', text: 'Follow up' },
    });
    await api.submit(queued);
    const stop = api.envelope({
      kind: 'interrupt',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
    });
    await api.submit(stop);
    await api.settled(stop.id);
    expect((await api.thread(thread.id)).state).toBe('stopping');
    expect((await api.receipt(input.id)).completion).toBeNull();
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'interrupted',
    );
    expect((await api.receipt(queued.id)).delivery).toBe('queued');
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(1);
  });
});

test('Claude steers the running turn, which takes the text in and ends once, and refuses a stale steer or interrupt', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    // Claude takes the text in at the turn's next tool boundary, as it does for a tool-using turn
    await fixture.control({ holdTurn: true, steer: 'join' });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const steer = api.envelope({
      kind: 'steer',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      text: 'Also check the logout path',
    });
    steer.id = steer.id.toUpperCase();
    await api.submit(steer);
    expect(await api.settled(steer.id)).toMatchObject({ nativeTurnId: accepted.nativeTurnId });
    // the turn runs on, uninterrupted, with the text among its live items
    expect((await api.thread(thread.id)).activeTurnId).toBe(accepted.nativeTurnId);
    const live = await fixture.request({ kind: 'live-items', threadId: thread.id });
    if (live.kind !== 'live-items') throw new Error('Missing live items');
    expect(
      live.result.data
        .filter((item) => item.kind === 'user-message')
        .map(({ text, turnId }) => [text, turnId]),
    ).toContainEqual(['Also check the logout path', accepted.nativeTurnId]);
    const users = (await api.calls()).filter((call) => call.type === 'user');
    expect(users).toHaveLength(2);
    expect(users[1]!.uuid).toBe(steer.id);
    expect((await api.calls()).some((call) => call.request?.subtype === 'interrupt')).toBe(false);

    const stale = await api.submit(
      api.envelope({
        kind: 'steer',
        threadId: thread.id,
        expectedTurnId: 'different-turn',
        text: 'Too late',
      }),
    );
    expect(stale).toMatchObject({ delivery: 'failed', failure: 'state-conflict' });
    const staleStop = await api.submit(
      api.envelope({ kind: 'interrupt', threadId: thread.id, expectedTurnId: 'different-turn' }),
    );
    expect(staleStop).toMatchObject({ delivery: 'failed', failure: 'state-conflict' });
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(2);

    await fixture.control({ release: true, steer: 'join' });
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    expect((await api.thread(thread.id)).activeTurnId).toBeNull();
  });
});

test.each([
  [2, false],
  [3, true],
] as const)(
  'serial Claude queue of %d steers retains control with before-result replay %s',
  async (count, serialBeforeResult) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        { thread } = await api.create();
      const settings = {
        holdTurn: true,
        steer: 'next',
        serialSteers: true,
        serialBeforeResult,
        release: true,
      };
      await fixture.control({ ...settings, release: false });
      const input = await api.message(thread.id),
        accepted = await api.settled(input.id);
      const steers = Array.from({ length: count }, (_, index) =>
        api.envelope({
          kind: 'steer',
          threadId: thread.id,
          expectedTurnId: accepted.nativeTurnId!,
          text: `Serial follow-up ${index + 1}`,
        }),
      );
      for (const steer of steers) await api.submit(steer);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await fixture.control(settings);
        await api.settled(steers[0]!.id);
        for (let index = 0; index < count; index++) {
          vi.advanceTimersByTime(60_000);
          expect(await api.thread(thread.id)).toMatchObject({
            ownership: 'managed',
            state: 'running',
          });
          await fixture.control({ ...settings, releaseSteer: index + 1 });
          if (index + 1 < count) await api.settled(steers[index + 1]!.id);
        }
        await api.until(
          () => api.thread(thread.id),
          (entry) => entry.activeTurnId === null && entry.state === 'completed',
        );
        for (const steer of steers)
          expect(await api.receipt(steer.id)).toMatchObject({
            delivery: 'acknowledged',
            failure: null,
          });
        expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(count + 1);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

test.each(['next', 'before-result'])(
  'a Claude steer runs as the next turn with replay ordering %s',
  async (steerMode) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        { thread } = await api.create();
      // Claude replays the steer on either side of the old result, then answers it as a new turn
      await fixture.control({ holdTurn: true, steer: steerMode });
      const input = await api.message(thread.id),
        accepted = await api.settled(input.id);
      const steer = api.envelope({
        kind: 'steer',
        threadId: thread.id,
        expectedTurnId: accepted.nativeTurnId!,
        text: 'Add a summary at the end',
      });
      await api.submit(steer);
      expect((await api.receipt(steer.id)).delivery).not.toBe('acknowledged');

      await fixture.control({ release: true, steer: steerMode });
      // the steer is acknowledged against the turn it named, which completed as it was
      expect(await api.settled(steer.id)).toMatchObject({ nativeTurnId: accepted.nativeTurnId });
      await api.until(
        () => api.receipt(input.id),
        (entry) => entry.completion === 'completed',
      );
      // the next turn answers the steer, and the session has no turn running once it ends
      const readHistory = async () => {
        const history = await fixture.request({
          kind: 'items',
          provider: 'claude',
          workspaceRoot: fixture.workspaceRoot,
          nativeId: thread.nativeId!,
        });
        if (history.kind !== 'items') throw new Error('Missing history');
        return history.result.data.map(({ kind, text, turnId }) => ({ kind, text, turnId }));
      };
      const [answer, asked] = await api.until(
        readHistory,
        ([newest]) => newest?.text.startsWith('Native response to Add a summary') ?? false,
      );
      expect([answer, asked]).toStrictEqual([
        {
          kind: 'agent-message',
          text: 'Native response to Add a summary at the end',
          turnId: asked!.turnId,
        },
        { kind: 'user-message', text: 'Add a summary at the end', turnId: asked!.turnId },
      ]);
      // a turn of its own, after the turn the steer named
      expect(asked!.turnId).not.toBe(accepted.nativeTurnId);
      const persisted = (
        await fixture.request({
          kind: 'items',
          provider: 'claude',
          workspaceRoot: fixture.workspaceRoot,
          nativeId: thread.nativeId!,
        })
      ).result.data.find((item) => item.nativeId === steer.id)!;
      expect(persisted.provenance).toMatchObject({
        actionId: steer.id,
        nativeInputId: steer.id,
        source: 'host-action',
        origin: 'unknown',
        grantsAuthority: false,
      });
      await api.until(
        () => api.thread(thread.id),
        (entry) => entry.activeTurnId === null && entry.state === 'completed',
      );
    });
  },
);

test('Claude question replies are scope-checked, acknowledged by matching tool results and excluded from SQLite', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ prompt: 'question' });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const [prompt] = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 1,
    );
    expect((await api.thread(thread.id)).state).toBe('waiting-input');
    const wrong = api.envelope({
      kind: 'native-reply',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      approvalId: prompt!.id,
      response: { kind: 'answers', answers: { Unknown: ['Red'] } },
    });
    await expectToRejectCode(
      api.submit(wrong),
      'JG_AGENT_HQ_CLIENT_INVALID_REQUEST',
      'Request is invalid.',
    );
    const answerText = 'private-answer-example-7ac49';
    const answer = api.envelope({
      kind: 'native-reply',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      approvalId: prompt!.id,
      response: { kind: 'answers', answers: { 'Which color?': [answerText] } },
    });
    await api.submit(answer);
    await api.settled(answer.id);
    await api.submit(answer);
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    const replies = (await api.calls()).filter((call) => call.type === 'control_response');
    expect(replies).toHaveLength(1);
    expect(replies[0]!.response?.response).toMatchObject({
      behavior: 'allow',
      updatedInput: { answers: { 'Which color?': answerText } },
    });
    const bytes = Buffer.concat(
      await Promise.all(
        ['hq.sqlite', 'hq.sqlite-wal'].map(async (filename) => {
          try {
            return await readFile(join(fixture.stateRoot, filename));
          } catch (cause) {
            if (filename.endsWith('-wal') && hasErrorCode(cause, 'ENOENT')) return Buffer.alloc(0);
            throw cause;
          }
        }),
      ),
    );
    expect(bytes.includes(Buffer.from('Which color?'))).toBe(false);
    expect(bytes.includes(Buffer.from(answerText))).toBe(false);
  });
});

test('direct Claude recovery inherits the host permission mode and respects explicit startup settings', async () => {
  await withClaudeRuntime(async (fixture) => {
    const original = await actions(fixture);
    const { thread } = await original.create();
    const input = await original.message(thread.id);
    await original.until(
      () => original.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    await fixture.runtime.close();
    // reproduce the retained identity of a controller that did not shut down cleanly
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'));
    try {
      database
        .prepare(
          "UPDATE agent_hq_thread SET runtime_epoch = ?, ownership = 'uncertain', state = 'unknown' WHERE id = ?",
        )
        .run(original.status.result.runtimeEpoch, thread.id);
    } finally {
      database.close();
    }
    const runtime = await createAgentHq({
      stateRoot: fixture.stateRoot,
      allowedRoots: [fixture.workspaceRoot],
      claudePermissionMode: 'auto',
    });
    try {
      const api = await actions(fixture);
      const recover = api.envelope({
        kind: 'thread-recover',
        threadId: thread.id,
        recovery: { kind: 'resume' },
        operatorConfirmation: 'The previous controller has exited',
      });
      await api.submit(recover);
      await api.settled(recover.id);
      expect(await writtenInputs(api)).toHaveLength(1);
      expect(await api.thread(thread.id)).toMatchObject({
        nativeId: thread.nativeId,
        state: 'idle',
      });
      const planned = api.envelope({
        kind: 'thread-create',
        provider: 'claude',
        workspaceRoot: fixture.workspaceRoot,
        name: 'planned-session',
        settings: { permissionMode: 'plan' },
      });
      await api.submit(planned);
      await api.settled(planned.id);
      const starts = await readStarts(fixture);
      expect(starts).toHaveLength(3);
      expect(starts[1]!.args).toContain('--resume');
      expect(
        starts.map(({ args }) =>
          args.filter((_, index) => args[index - 1] === '--permission-mode'),
        ),
      ).toStrictEqual([[], ['auto'], ['plan']]);
    } finally {
      await runtime.close();
    }
  });
});

test('Claude permissions preserve native input and cannot grant a session-wide approval', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    // Claude's result waits until the live window has been read, before its turn's flush clears it
    await fixture.control({ prompt: 'permission', toolFailure: true, holdResult: true });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const [prompt] = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 1,
    );
    expect(prompt).toMatchObject({
      kind: 'permission',
      presentation: { decisions: ['accept', 'decline'] },
    });
    await expectToRejectCode(
      api.submit(
        api.envelope({
          kind: 'native-reply',
          threadId: thread.id,
          expectedTurnId: accepted.nativeTurnId!,
          approvalId: prompt!.id,
          response: { kind: 'decision', decision: 'acceptForSession' },
        }),
      ),
      'JG_AGENT_HQ_CLIENT_INVALID_REQUEST',
      'Request is invalid.',
    );
    const reply = api.envelope({
      kind: 'native-reply',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      approvalId: prompt!.id,
      response: { kind: 'decision', decision: 'decline' },
    });
    await api.submit(reply);
    await api.settled(reply.id);
    expect(
      (await api.calls()).find((call) => call.type === 'control_response')!.response?.response,
    ).toMatchObject({ behavior: 'deny' });
    await expect
      .poll(async () => (await fixture.request({ kind: 'live-items', threadId: thread.id })).result)
      .toMatchObject({
        data: expect.arrayContaining([
          expect.objectContaining({
            kind: 'tool',
            text: '',
            parts: [
              expect.objectContaining({
                role: 'result',
                callId: 'tool-request',
                outcome: 'failed',
                preview: 'Tool failed',
              }),
            ],
          }),
        ]),
      });
    await fixture.control({
      prompt: 'permission',
      toolFailure: true,
      holdResult: true,
      releaseResult: true,
    });
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion !== null,
    );
  });
});

test('Claude asks before running an MCP tool', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ prompt: 'permission', toolName: 'mcp__fixture-server__inspect' });
    await api.message(thread.id);
    const [prompt] = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 1,
    );
    expect(prompt).toMatchObject({
      kind: 'permission',
      presentation: { decisions: ['accept', 'decline'] },
    });
    expect((await api.calls()).some((call) => call.type === 'control_response')).toBe(false);
  });
});

test('Claude cancellation never acknowledges a written reply', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ prompt: 'question', cancelReply: true });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const [prompt] = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 1,
    );
    const reply = api.envelope({
      kind: 'native-reply',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      approvalId: prompt!.id,
      response: { kind: 'answers', answers: { 'Which color?': ['Blue'] } },
    });
    await api.submit(reply);
    await api.until(
      () => api.receipt(reply.id),
      (entry) => entry.delivery === 'uncertain',
    );
    expect(await api.approvals(thread.id)).toStrictEqual([]);
    await api.submit(reply);
    expect((await api.calls()).filter((call) => call.type === 'control_response')).toHaveLength(1);
  });
});

test('identical native request IDs in different Claude processes cannot cross-answer sessions', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      left = await api.create('left-task'),
      right = await api.create('right-task');
    await fixture.control({ prompt: 'question', holdAfterReply: true });
    const inputs = await Promise.all([api.message(left.thread.id), api.message(right.thread.id)]);
    const accepted = await Promise.all(inputs.map((input) => api.settled(input.id)));
    const [leftPrompt] = await api.until(
      () => api.approvals(left.thread.id),
      (rows) => rows.length === 1,
    );
    const [rightPrompt] = await api.until(
      () => api.approvals(right.thread.id),
      (rows) => rows.length === 1,
    );
    const reply = api.envelope({
      kind: 'native-reply',
      threadId: left.thread.id,
      expectedTurnId: accepted[0]!.nativeTurnId!,
      approvalId: leftPrompt!.id,
      response: { kind: 'answers', answers: { 'Which color?': ['Red'] } },
    });
    await api.submit(reply);
    await api.settled(reply.id);
    expect(await api.approvals(right.thread.id)).toHaveLength(1);
    await expect(
      api.submit(
        api.envelope({
          ...reply.command,
          kind: 'native-reply',
          threadId: left.thread.id,
          expectedTurnId: accepted[0]!.nativeTurnId!,
          approvalId: rightPrompt!.id,
          response: { kind: 'answers', answers: { 'Which color?': ['Red'] } },
        }),
      ),
    ).rejects.toThrow('State changed');
  });
});

test('a constructed Claude stream interpretation mismatch preserves its process and its peer controls', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const left = await api.create('semantic-mismatch');
    const right = await api.create('semantic-peer');
    const [leftPid, rightPid] = await readPids(fixture);
    await fixture.control({
      frames: [
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'No preceding block' },
          },
        },
      ],
    });
    const input = await api.message(left.thread.id);
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ delivery: 'acknowledged' });
    // drain owned/event work, whether maintenance admits or refuses the resulting checkpoint
    try {
      await fixture.runtime.withStorageMaintenance(async () => undefined);
    } catch (error) {
      if (!hasErrorCode(error, 'JG_AGENT_HQ_ACTION_CONFLICT')) throw error;
    }
    expect(isRunning(-leftPid!)).toBe(true);
    expect(isRunning(-rightPid!)).toBe(true);
    expect(await api.thread(left.thread.id)).toMatchObject({
      ownership: 'uncertain',
      state: 'unknown',
    });
    await fixture.control({});
    const next = await api.message(right.thread.id);
    await expect.poll(() => api.receipt(next.id)).toMatchObject({ completion: 'completed' });
  });
});

test('repeated Claude empty cycles keep managed control and leave the live window quiet', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('empty-cycle');
    const [pid] = await readPids(fixture);
    const liveItems = async () => {
      const response = await fixture.request({ kind: 'live-items', threadId: thread.id });
      if (response.kind !== 'live-items') throw new Error('Missing live window');
      return response.result;
    };
    const states = async (afterSequence?: number) => {
      const response = await fixture.request({ kind: 'session-states', afterSequence });
      if (response.kind !== 'session-states') throw new Error('Missing transitions');
      return response.result;
    };
    const before = await liveItems();
    const { latestSequence } = await states();
    const notice = {
      type: 'user',
      queueTranscriptOnly: true,
      promptSource: 'system',
      message: {
        role: 'user',
        content: '<task-notification>Waiting on background work</task-notification>',
      },
    };
    const empty = { type: 'result', subtype: 'success', is_error: false, num_turns: 0 };
    await fixture.control({
      frameBatch: {
        id: randomUUID(),
        nativeId: thread.nativeId!,
        frames: [
          { ...notice, uuid: randomUUID() },
          empty,
          { ...notice, uuid: randomUUID() },
          empty,
          // a background revision proves that both results have passed through the controller
          { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'barrier' }] },
        ],
      },
    });
    await expect.poll(async () => (await liveItems()).backgroundCommands).toBe(1);
    expect(await api.thread(thread.id)).toMatchObject({
      ownership: 'managed',
      state: 'idle',
      activeTurnId: null,
    });
    expect(await liveItems()).toMatchObject({
      data: before.data,
      hasGap: before.hasGap,
      revision: before.revision + 1,
    });
    expect((await states(latestSequence)).data).toStrictEqual([]);
    const active = await fixture.request({ kind: 'active-sessions' });
    if (active.kind !== 'active-sessions') throw new Error('Missing active sessions');
    expect(active.result.data.find((session) => session.managedId === thread.id)).toMatchObject({
      state: 'idle',
      backgroundCommands: 1,
    });
    expect(isRunning(-pid!)).toBe(true);
    await fixture.control({});
    const input = await api.message(thread.id);
    await expect
      .poll(() => api.receipt(input.id))
      .toMatchObject({
        delivery: 'acknowledged',
        completion: 'completed',
      });
    expect(await api.thread(thread.id)).toMatchObject({
      nativeId: thread.nativeId,
      ownership: 'managed',
    });
  });
});

test.each([
  'input-mismatch',
  'invalid-result',
  'missing-input-uuid',
  'native-turn-replay',
] as const)('Claude still quarantines conflicting turn evidence: %s', async (conflict) => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('result-conflict');
    const [pid] = await readPids(fixture);
    const result = { type: 'result', subtype: 'success', is_error: false };
    let frames: object[];
    switch (conflict) {
      case 'input-mismatch':
        frames = [{ ...result, user_message_uuid: randomUUID() }];
        break;
      case 'invalid-result':
        frames = [{ ...result, is_error: 'invalid' }];
        break;
      case 'missing-input-uuid': {
        await fixture.control({ holdTurn: true });
        const input = await api.message(thread.id);
        await api.settled(input.id);
        frames = [result];
        break;
      }
      case 'native-turn-replay': {
        await fixture.control({ holdReplay: true });
        await api.message(thread.id);
        const uuid = await api.until(
          async () => (await api.calls()).find((call) => call.type === 'user')?.uuid,
          (id) => id !== undefined,
        );
        frames = [
          { type: 'stream_event', event: { type: 'message_start', message: { id: 'native' } } },
          { type: 'user', uuid, message: { role: 'user', content: 'Please inspect this example' } },
        ];
        break;
      }
    }
    await fixture.control({
      holdTurn: true,
      holdReplay: true,
      frameBatch: { id: randomUUID(), nativeId: thread.nativeId!, frames },
    });
    await expect
      .poll(() => api.thread(thread.id))
      .toMatchObject({
        state: 'unknown',
        ownership: 'uncertain',
      });
    expect(isRunning(-pid!)).toBe(true);
  });
});

test('a constructed conflicting Claude observation quarantines only its controller and keeps both processes alive', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const left = await api.create('conflicting-observation');
    const right = await api.create('observation-peer');
    const [leftPid, rightPid] = await readPids(fixture);
    await fixture.control({ holdReplay: true, holdTurn: true });
    await api.message(left.thread.id);
    await expect
      .poll(async () => (await api.calls()).find((call) => call.type === 'user')?.uuid)
      .toBeDefined();
    const nativeTurnId = (await api.calls()).find((call) => call.type === 'user')!.uuid!;
    const actionKey = await readFile(join(fixture.stateRoot, 'action.key'));
    // the fixture previously recorded the same valid observation with a different serialized digest
    const prior = {
      provider: 'claude',
      kind: 'turn-started',
      nativeThreadId: left.thread.nativeId!,
      nativeTurnId,
    };
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'));
    try {
      database
        .prepare('INSERT INTO agent_hq_event (runtime_epoch, event_key, digest) VALUES (?, ?, ?)')
        .run(
          api.status.result.runtimeEpoch,
          signHmac(
            JSON.stringify(['claude', 'turn-started', left.thread.nativeId, nativeTurnId, null]),
            actionKey,
          ),
          signHmac(JSON.stringify(prior), actionKey),
        );
    } finally {
      database.close();
    }
    await fixture.control({ releaseReplay: true, holdTurn: true });
    await expect
      .poll(() => api.thread(left.thread.id))
      .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
    try {
      await fixture.runtime.withStorageMaintenance(async () => undefined);
    } catch (error) {
      if (!hasErrorCode(error, 'JG_AGENT_HQ_ACTION_CONFLICT')) throw error;
    }
    expect(isRunning(-leftPid!)).toBe(true);
    expect(isRunning(-rightPid!)).toBe(true);
    expect(await api.thread(right.thread.id)).toMatchObject({
      ownership: 'managed',
      state: 'idle',
    });
    await fixture.control({});
    const next = await api.message(right.thread.id);
    await expect.poll(() => api.receipt(next.id)).toMatchObject({ completion: 'completed' });
  });
});

test.each(['digest', 'global-capacity', 'native-capacity'])(
  'Claude approval %s failure contains only the attributed controller and preserves peer approval',
  async (mode) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture);
      const { thread: left } = await api.create('approval-conflict');
      const { thread: right } = await api.create('approval-conflict-peer');
      const [leftPid, rightPid] = await readPids(fixture);
      await fixture.control({ holdTurn: true });
      const leftInput = await api.message(left.id);
      const rightInput = await api.message(right.id);
      await api.settled(leftInput.id);
      const rightReceipt = await api.settled(rightInput.id);
      const permission = (id: string, command = 'echo permission') => ({
        type: 'control_request',
        request_id: id,
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          tool_use_id: id,
          input: { command },
        },
      });
      const emit = async (nativeId: string, frames: object[]) => {
        const batch = randomUUID();
        await fixture.control({ holdTurn: true, frameBatch: { id: batch, nativeId, frames } });
        await expect
          .poll(async () =>
            (await api.calls()).some(
              (call) => call.type === 'fixture_frames_sent' && call.batch === batch,
            ),
          )
          .toBe(true);
      };
      await emit(right.nativeId!, [permission('peer-request')]);
      await expect.poll(() => api.approvals(right.id)).toHaveLength(1);
      let originalDigest: unknown;
      if (mode === 'digest') {
        await emit(left.nativeId!, [permission('conflicting-request')]);
        await expect.poll(() => api.approvals(left.id)).toHaveLength(1);
        const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
        try {
          originalDigest = database
            .prepare('SELECT digest FROM agent_hq_native_approval WHERE thread_id = ?')
            .get(left.id)?.digest;
        } finally {
          database.close();
        }
        await emit(left.nativeId!, [
          { type: 'control_cancel_request', request_id: 'conflicting-request' },
        ]);
        await expect.poll(() => api.approvals(left.id)).toHaveLength(0);
        // the interpreter released this identity; the ledger must still reject its changed fingerprint
        await emit(left.nativeId!, [permission('conflicting-request', 'echo different')]);
      } else {
        const count = mode === 'global-capacity' ? 32 : 33;
        await emit(
          left.nativeId!,
          Array.from({ length: count }, (_, index) => permission(`request-${index}`)),
        );
      }
      await expect
        .poll(() => api.thread(left.id))
        .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
      expect(isRunning(-leftPid!)).toBe(true);
      expect(isRunning(-rightPid!)).toBe(true);
      expect(await api.approvals(left.id)).toStrictEqual([]);
      const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
      try {
        expect(
          database
            .prepare(
              "SELECT count(*) AS count FROM agent_hq_native_approval WHERE state = 'pending'",
            )
            .get()?.count,
        ).toBe(1);
        if (mode === 'digest')
          expect(
            database
              .prepare('SELECT digest FROM agent_hq_native_approval WHERE thread_id = ?')
              .get(left.id)?.digest,
          ).toBe(originalDigest);
      } finally {
        database.close();
      }
      const [prompt] = await api.approvals(right.id);
      const reply = api.envelope({
        kind: 'native-reply',
        threadId: right.id,
        expectedTurnId: rightReceipt.nativeTurnId!,
        approvalId: prompt!.id,
        response: { kind: 'decision', decision: 'decline' },
      });
      await api.submit(reply);
      await expect
        .poll(async () => (await api.calls()).filter((call) => call.type === 'control_response'))
        .toHaveLength(1);
      expect(
        (await api.calls()).find((call) => call.type === 'control_response')?.response?.request_id,
      ).toBe('peer-request');
      expect((await api.thread(right.id)).ownership).toBe('managed');
      expect(isRunning(-leftPid!)).toBe(true);
    });
  },
);

test('Claude quarantine immediately after a result cancels the idle period and cannot rearm it', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('quarantine-idle-timer');
    const [pid] = await readPids(fixture);
    await fixture.control({
      afterResultFrames: [
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'No preceding block' },
          },
        },
      ],
    });
    await api.message(thread.id);
    await expect
      .poll(() => api.thread(thread.id))
      .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
    // releasing the controlled 3,600-second period finds no quarantined idle wait to fire
    expect(releaseHeldDelays(3_600)).toBe(0);
    expect(countHeldDelays(3_600)).toBe(0);
    expect(isRunning(-pid!)).toBe(true);
  });
});

test('Claude quarantine fences a park whose settings acknowledgement already resolved in the same frame batch', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('quarantine-awaiting-settings');
    const [pid] = await readPids(fixture);
    const input = await api.message(thread.id);
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ completion: 'completed' });
    await expect.poll(() => countHeldDelays(3_600)).toBe(1);
    await fixture.control({ holdSettings: true });
    try {
      expect(releaseHeldDelays(3_600)).toBe(1);
      await expect
        .poll(() => api.calls())
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'fixture_settings_held', uuid: thread.nativeId }),
          ]),
        );
      // one write resolves get_settings then triggers quarantine before park's await continues
      await fixture.control({ releaseSettings: true, mismatchAfterSettings: true });
      await expect
        .poll(() => api.thread(thread.id))
        .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
      try {
        await fixture.runtime.withStorageMaintenance(async () => undefined);
      } catch (error) {
        if (!hasErrorCode(error, 'JG_AGENT_HQ_ACTION_CONFLICT')) throw error;
      }
      expect(isRunning(-pid!)).toBe(true);
      expect(countHeldDelays(3_600)).toBe(0);
    } finally {
      await fixture.control({});
    }
  });
});

test('Claude quarantine leaves a held settings response unanswered and a later response cannot rearm parking', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('quarantine-late-settings');
    const [pid] = await readPids(fixture);
    const input = await api.message(thread.id);
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ completion: 'completed' });
    await expect.poll(() => countHeldDelays(3_600)).toBe(1);
    await fixture.control({ holdSettings: true });
    try {
      releaseHeldDelays(3_600);
      await expect
        .poll(() => api.calls())
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'fixture_settings_held', uuid: thread.nativeId }),
          ]),
        );
      await fixture.control({
        holdSettings: true,
        frameBatch: {
          id: randomUUID(),
          nativeId: thread.nativeId,
          frames: [
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              user_message_uuid: randomUUID(),
            },
          ],
        },
      });
      await expect
        .poll(() => api.thread(thread.id))
        .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
      await fixture.control({ releaseSettings: true });
      try {
        await fixture.runtime.withStorageMaintenance(async () => undefined);
      } catch (error) {
        if (!hasErrorCode(error, 'JG_AGENT_HQ_ACTION_CONFLICT')) throw error;
      }
      expect(countHeldDelays(3_600)).toBe(0);
      expect(isRunning(-pid!)).toBe(true);
    } finally {
      await fixture.control({});
    }
  });
});

test('fresh owned Claude idle inventory waits for known empty tasks, then settles only its original conversation', async () => {
  await withQuarantinedInventory(
    async ({ fixture, api, left, right, leftPid, rightPid, agent, poll, background }) => {
      expect(await background()).toBe(1);
      await poll();
      expect(isRunning(-leftPid)).toBe(true);
      await fixture.control({ finishBackgroundTask: true });
      await expect.poll(background).toBe(0);
      await poll();
      await expect
        .poll(() => api.thread(left.id))
        .toMatchObject({
          ownership: 'managed',
          state: 'inactive',
          runtimeEpoch: null,
          nativeId: agent.sessionId,
        });
      expect(isRunning(-leftPid)).toBe(false);
      expect(isRunning(-rightPid)).toBe(true);
      const next = await api.message(right.id);
      await expect.poll(() => api.receipt(next.id)).toMatchObject({ completion: 'completed' });
    },
  );
});

test.each([
  'missing',
  'busy',
  'unknown',
  'wrong-pid',
  'wrong-native',
  'wrong-workspace',
  'changed-start',
  'missing-start',
  'duplicate',
  'malformed',
  'oversized',
])('owned Claude inventory %s provides no automatic shutdown authority', async (mode) => {
  await withQuarantinedInventory(
    async ({ fixture, api, left, leftPid, rightPid, agent, poll, background }) => {
      await fixture.control({ finishBackgroundTask: true });
      await expect.poll(background).toBe(0);
      let report: object = { agents: [agent] };
      if (mode === 'missing') report = { agents: [] };
      else if (mode === 'busy' || mode === 'unknown')
        report = { agents: [{ ...agent, status: mode }] };
      else if (mode === 'wrong-pid') report = { agents: [{ ...agent, pid: rightPid }] };
      else if (mode === 'wrong-native')
        report = { agents: [{ ...agent, sessionId: randomUUID() }] };
      else if (mode === 'wrong-workspace') {
        const other = join(fixture.workspaceRoot, 'other');
        await mkdir(other);
        report = { agents: [{ ...agent, cwd: other }] };
      } else if (mode === 'changed-start')
        report = { agents: [{ ...agent, startedAt: agent.startedAt + 1 }] };
      else if (mode === 'missing-start') {
        const { startedAt: _startedAt, ...withoutStart } = agent;
        report = { agents: [withoutStart] };
      } else if (mode === 'duplicate') report = { agents: [agent, agent] };
      else report = { [mode]: true };
      await writeFixtureControl(fixture.root, 'claude-agents.json', report);
      await poll();
      expect(isRunning(-leftPid)).toBe(true);
      expect(isRunning(-rightPid)).toBe(true);
      expect(await api.thread(left.id)).toMatchObject({ ownership: 'uncertain', state: 'unknown' });
      // a new complete matching inventory is required even when native activity did not change
      await writeFixtureControl(fixture.root, 'claude-agents.json', { agents: [agent] });
      await poll();
      await expect
        .poll(() => api.thread(left.id))
        .toMatchObject({ ownership: 'managed', state: 'inactive' });
    },
  );
});

test('owned Claude idle inventory cannot replace a missing full task snapshot with default zero', async () => {
  await withQuarantinedInventory(async ({ fixture, api, left, leftPid, poll, background }) => {
    await poll();
    expect(await background()).toBe(0);
    expect(isRunning(-leftPid)).toBe(true);
    await fixture.control({
      frameBatch: {
        id: randomUUID(),
        nativeId: left.nativeId,
        frames: [
          { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task' }] },
        ],
      },
    });
    await expect.poll(background).toBe(1);
    await fixture.control({
      frameBatch: {
        id: randomUUID(),
        nativeId: left.nativeId,
        frames: [{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }],
      },
    });
    await expect.poll(background).toBe(0);
    await poll();
    await expect
      .poll(() => api.thread(left.id))
      .toMatchObject({ ownership: 'managed', state: 'inactive' });
  }, false);
});

test.each(['cancel', 'stop'])(
  'an unanswered quarantined Claude request prevents idle cleanup until explicit %s',
  async (resolution) => {
    await withQuarantinedInventory(
      async ({ fixture, api, left, leftPid, rightPid, poll, background }) => {
        await fixture.control({ finishBackgroundTask: true });
        await expect.poll(background).toBe(0);
        await fixture.control({
          frameBatch: {
            id: randomUUID(),
            nativeId: left.nativeId,
            frames: [
              {
                type: 'control_request',
                request_id: 'waiting-native-request',
                request: {
                  subtype: 'can_use_tool',
                  tool_name: 'Bash',
                  tool_use_id: 'waiting-tool',
                  input: { command: 'echo waiting' },
                },
              },
              {
                type: 'system',
                subtype: 'background_tasks_changed',
                tasks: [{ task_id: 'barrier' }],
              },
            ],
          },
        });
        await expect.poll(background).toBe(1);
        await fixture.control({
          frameBatch: {
            id: randomUUID(),
            nativeId: left.nativeId,
            frames: [{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }],
          },
        });
        await expect.poll(background).toBe(0);
        await poll();
        expect(isRunning(-leftPid)).toBe(true);
        expect(await api.approvals(left.id)).toStrictEqual([]);
        expect(
          (await api.calls()).filter((call) => call.type === 'control_response'),
        ).toStrictEqual([]);
        if (resolution === 'cancel') {
          await fixture.control({
            frameBatch: {
              id: randomUUID(),
              nativeId: left.nativeId,
              frames: [
                { type: 'control_cancel_request', request_id: 'waiting-native-request' },
                {
                  type: 'system',
                  subtype: 'background_tasks_changed',
                  tasks: [{ task_id: 'barrier' }],
                },
              ],
            },
          });
          await expect.poll(background).toBe(1);
          await fixture.control({
            frameBatch: {
              id: randomUUID(),
              nativeId: left.nativeId,
              frames: [{ type: 'system', subtype: 'background_tasks_changed', tasks: [] }],
            },
          });
          await expect.poll(background).toBe(0);
          await poll();
        } else {
          const close = api.envelope({ kind: 'thread-close', threadId: left.id, interrupt: true });
          await api.submit(close);
          await expect
            .poll(() => api.receipt(close.id))
            .toMatchObject({ delivery: 'acknowledged' });
        }
        await expect
          .poll(() => api.thread(left.id))
          .toMatchObject({ ownership: 'managed', state: 'inactive' });
        expect(isRunning(-leftPid)).toBe(false);
        expect(isRunning(-rightPid)).toBe(true);
      },
    );
  },
);

test('a quarantined Claude lifecycle flood leaves native work and peer live controls available', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread: left } = await api.create('lifecycle-overflow');
    const { thread: right } = await api.create('lifecycle-overflow-peer');
    const [leftPid, rightPid] = await readPids(fixture);
    await fixture.control({
      frameBatch: {
        id: randomUUID(),
        nativeId: left.nativeId,
        frames: Array.from({ length: 256 }, () => [
          {
            type: 'assistant',
            uuid: randomUUID(),
            message: { role: 'assistant', content: [{ type: 'text', text: 'Native follow-up' }] },
          },
          { type: 'result', subtype: 'success', is_error: false },
        ]).flat(),
      },
    });
    await expect
      .poll(() => api.thread(left.id))
      .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
    expect(isRunning(-leftPid!)).toBe(true);
    expect(isRunning(-rightPid!)).toBe(true);
    await fixture.control({ holdResult: true });
    const input = await api.message(right.id);
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ delivery: 'acknowledged' });
    await expect
      .poll(
        async () =>
          (await fixture.request({ kind: 'live-items', threadId: right.id })).result.data.length,
      )
      .toBeGreaterThan(0);
    await fixture.control({ releaseResult: true });
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ completion: 'completed' });
    expect(isRunning(-leftPid!)).toBe(true);
  });
});

test('a late quarantined Claude control response removes only the monitor wait and never acknowledges its uncertain action', async () => {
  await withControlledObserver(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('quarantined-late-control');
    const [pid] = await readPids(fixture);
    await fixture.control({ badNameResponse: true });
    const rename = api.envelope({
      kind: 'thread-rename',
      threadId: thread.id,
      name: 'unconfirmed-late-name',
    });
    await api.submit(rename);
    await expect.poll(() => api.receipt(rename.id)).toMatchObject({ delivery: 'uncertain' });
    await expect
      .poll(() => api.thread(thread.id))
      .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
    const background = async () =>
      (await fixture.request({ kind: 'live-items', threadId: thread.id })).result
        .backgroundCommands;
    const snapshot = async (tasks: { task_id: string }[], extra: object = {}) => {
      await fixture.control({
        ...extra,
        frameBatch: {
          id: randomUUID(),
          nativeId: thread.nativeId,
          frames: [{ type: 'system', subtype: 'background_tasks_changed', tasks }],
        },
      });
      await expect.poll(background).toBe(tasks.length);
    };
    await snapshot([{ task_id: 'barrier' }]);
    await snapshot([]);
    await writeFixtureControl(fixture.root, 'claude-agents.json', {
      agents: [
        {
          sessionId: thread.nativeId,
          cwd: fixture.workspaceRoot,
          pid,
          kind: 'interactive',
          status: 'idle',
        },
      ],
    });
    const poll = async () => {
      await expect.poll(() => countHeldDelays(5)).toBe(1);
      expect(releaseHeldDelays(5)).toBe(1);
      await expect.poll(() => countHeldDelays(5)).toBe(1);
    };
    await fixture.request({ kind: 'observation-pace', pace: 'live' });
    await poll();
    expect(isRunning(-pid!)).toBe(true);
    expect(await api.receipt(rename.id)).toMatchObject({ delivery: 'uncertain' });
    // the actual late response precedes this observable task snapshot in the native byte stream
    await snapshot([{ task_id: 'barrier' }], { releaseNameResponse: true });
    await snapshot([]);
    await poll();
    await expect
      .poll(() => api.thread(thread.id))
      .toMatchObject({ ownership: 'managed', state: 'inactive' });
    expect(await api.receipt(rename.id)).toMatchObject({ delivery: 'uncertain' });
    expect((await api.thread(thread.id)).name).toBe('quarantined-late-control');
  });
});

test('Claude automatic close rechecks activity and exact inventory ownership immediately before group shutdown', async () => {
  await withClaudeRuntime(async (fixture) => {
    const control = createClaudeControl();
    const counts = new Map<string, number>();
    let quiescent = 0;
    control.setEvents({
      observe: () => undefined,
      item: () => undefined,
      gap: () => undefined,
      background: (nativeId, count) => {
        counts.set(nativeId, count);
      },
      delta: () => undefined,
      prompt: () => undefined,
      outcome: () => undefined,
      unavailable: () => undefined,
      quiescent: () => {
        quiescent += 1;
      },
    });
    try {
      const created = await control.startThread(randomUUID(), fixture.workspaceRoot);
      const source = control.getControlSource(created.id)!;
      expect(control.quarantineControl(source)).toBe(true);
      const tasks = async (items: { task_id: string }[]) => {
        const revision = control.snapshotControls()[0]!.revision;
        await fixture.control({
          frameBatch: {
            id: randomUUID(),
            nativeId: created.id,
            frames: [{ type: 'system', subtype: 'background_tasks_changed', tasks: items }],
          },
        });
        await expect.poll(() => control.snapshotControls()[0]?.revision).toBeGreaterThan(revision);
        await expect.poll(() => counts.get(created.id)).toBe(items.length);
      };
      await tasks([{ task_id: 'barrier' }]);
      await tasks([]);
      const snapshot = control.snapshotControls()[0]!;
      const observation = {
        nativeId: created.id,
        workspaceRoot: fixture.workspaceRoot,
        pid: snapshot.pid,
        state: 'idle' as const,
        startedAt: null,
      };
      for (const invalid of [
        { ...snapshot, scope: randomUUID() },
        { ...snapshot, nativeId: randomUUID() },
        { ...snapshot, workspaceRoot: join(fixture.workspaceRoot, 'other') },
        { ...snapshot, pid: process.pid },
      ]) {
        control.observeControls([invalid], [observation]);
        await expectToRejectCode(
          control.stopSession(randomUUID(), created.id, source.scope, true),
          'JG_AGENT_HQ_ACTION_CONFLICT',
        );
      }
      expect(quiescent).toBe(0);
      control.observeControls([snapshot], [observation]);
      expect(quiescent).toBe(1);
      await tasks([{ task_id: 'new-work' }]);
      await expectToRejectCode(
        control.stopSession(randomUUID(), created.id, source.scope, true),
        'JG_AGENT_HQ_ACTION_CONFLICT',
      );
      expect(isRunning(-snapshot.pid)).toBe(true);
      await tasks([]);
      // the old inventory revision remains unusable even after tasks become empty again
      control.observeControls([snapshot], [observation]);
      expect(quiescent).toBe(1);
      await expectToRejectCode(
        control.stopSession(randomUUID(), created.id, source.scope, true),
        'JG_AGENT_HQ_ACTION_CONFLICT',
      );
      const beforePartialTask = control.snapshotControls()[0]!.revision;
      await fixture.control({
        frameBatch: {
          id: randomUUID(),
          nativeId: created.id,
          frames: [{ type: 'system', subtype: 'task_started', task_id: 'new-native-work' }],
        },
      });
      await expect
        .poll(() => control.snapshotControls()[0]?.revision)
        .toBeGreaterThan(beforePartialTask);
      control.observeControls(control.snapshotControls(), [observation]);
      expect(quiescent).toBe(1);
      await expectToRejectCode(
        control.stopSession(randomUUID(), created.id, source.scope, true),
        'JG_AGENT_HQ_ACTION_CONFLICT',
      );
      expect(isRunning(-snapshot.pid)).toBe(true);
      await tasks([]);
      control.observeControls(control.snapshotControls(), [observation]);
      expect(quiescent).toBe(2);
      await control.stopSession(randomUUID(), created.id, source.scope, true);
      await control.releaseSession(randomUUID(), created.id, source.scope);
      expect(isRunning(-snapshot.pid)).toBe(false);
    } finally {
      await control.close();
    }
  });
});

test.each(['close', 'message', 'steer', 'rename', 'interrupt'])(
  'quarantined Claude control refuses %s mutations without writing to native stdin',
  async (kind) => {
    await withQuarantinedInventory(async ({ api, left, leftPid, rightPid }) => {
      const before = await api.calls();
      const turnId = (await api.thread(left.id)).activeTurnId!;
      const command: IActionCommand =
        kind === 'close'
          ? { kind: 'thread-close', threadId: left.id }
          : kind === 'message'
            ? {
                kind: 'message',
                threadId: left.id,
                input: { kind: 'text', text: 'Do not send this' },
              }
            : kind === 'steer'
              ? {
                  kind: 'steer',
                  threadId: left.id,
                  expectedTurnId: turnId,
                  text: 'Do not steer this',
                }
              : kind === 'rename'
                ? { kind: 'thread-rename', threadId: left.id, name: 'do-not-rename' }
                : { kind: 'interrupt', threadId: left.id, expectedTurnId: turnId };
      const action = api.envelope(command);
      await api.submit(action);
      await expect
        .poll(() => api.receipt(action.id))
        .toMatchObject({ delivery: 'failed', failure: 'state-conflict' });
      expect(await api.calls()).toStrictEqual(before);
      expect(await api.thread(left.id)).toMatchObject({ ownership: 'uncertain', state: 'unknown' });
      expect(isRunning(-leftPid)).toBe(true);
      expect(isRunning(-rightPid)).toBe(true);
    });
  },
);

test('explicit Stop closes only its quarantined Claude group without a guessed turn or queue replay', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread: left } = await api.create('explicit-quarantine-stop');
    const { thread: right } = await api.create('quarantine-stop-peer');
    const [leftPid, rightPid] = await readPids(fixture);
    await fixture.control({ holdTurn: true });
    const input = await api.message(left.id);
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ delivery: 'acknowledged' });
    const queued = api.envelope({
      kind: 'queue',
      threadId: left.id,
      expectedTurnId: (await api.thread(left.id)).activeTurnId!,
      input: { kind: 'text', text: 'Keep queued input paused' },
    });
    await api.submit(queued);
    await fixture.control({
      frameBatch: {
        id: randomUUID(),
        nativeId: left.nativeId,
        frames: [
          {
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: [{ task_id: 'still-running' }],
          },
          {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'No preceding block' },
            },
          },
        ],
      },
    });
    await expect
      .poll(() => api.thread(left.id))
      .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
    const close = api.envelope({ kind: 'thread-close', threadId: left.id, interrupt: true });
    await api.submit(close);
    await expect.poll(() => api.receipt(close.id)).toMatchObject({ delivery: 'acknowledged' });
    await expect
      .poll(() => api.thread(left.id))
      .toMatchObject({
        ownership: 'managed',
        state: 'inactive',
        runtimeEpoch: null,
        activeTurnId: null,
        nativeId: left.nativeId,
      });
    expect(isRunning(-leftPid!)).toBe(false);
    expect(isRunning(-rightPid!)).toBe(true);
    expect(
      (await api.calls()).filter((call) => call.request?.subtype === 'interrupt'),
    ).toStrictEqual([]);
    expect(await api.receipt(input.id)).toMatchObject({
      delivery: 'acknowledged',
      completion: null,
    });
    expect(await api.receipt(queued.id)).toMatchObject({ delivery: 'queued' });
    await fixture.control({});
    const peer = await api.message(right.id);
    await expect.poll(() => api.receipt(peer.id)).toMatchObject({ completion: 'completed' });
    const resume = api.envelope({
      kind: 'thread-resume',
      threadId: left.id,
      operatorConfirmation: 'Other native controllers are closed',
    });
    await api.submit(resume);
    await expect
      .poll(() => api.receipt(resume.id))
      .toMatchObject({ delivery: 'acknowledged', nativeThreadId: left.nativeId });
    const next = await api.message(left.id);
    await expect.poll(() => api.receipt(next.id)).toMatchObject({ completion: 'completed' });
    expect(await api.receipt(queued.id)).toMatchObject({ delivery: 'queued' });
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(3);
  });
});

test.each(['previous-epoch', 'no-handle', 'competing-terminal'])(
  'Claude Stop refuses %s ownership without writing native input',
  async (mode) => {
    await withQuarantinedInventory(
      async ({ fixture, api, left, leftPid, rightPid, agent, poll }) => {
        if (mode === 'no-handle') {
          const stop = api.envelope({ kind: 'thread-close', threadId: left.id, interrupt: true });
          await api.submit(stop);
          await expect.poll(() => api.receipt(stop.id)).toMatchObject({ delivery: 'acknowledged' });
        }
        if (mode === 'competing-terminal') {
          await writeFixtureControl(fixture.root, 'claude-agents.json', {
            agents: [{ ...agent, pid: process.pid }],
          });
          await poll();
        } else {
          const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'));
          try {
            database
              .prepare(
                "UPDATE agent_hq_thread SET runtime_epoch = ?, ownership = 'uncertain', state = 'unknown' WHERE id = ?",
              )
              .run(
                mode === 'previous-epoch' ? randomUUID() : api.status.result.runtimeEpoch,
                left.id,
              );
          } finally {
            database.close();
          }
        }
        const before = await api.calls();
        const stop = api.envelope({ kind: 'thread-close', threadId: left.id, interrupt: true });
        if (mode === 'no-handle')
          expect(await api.submit(stop)).toMatchObject({
            delivery: 'failed',
            failure: 'state-conflict',
          });
        else await expectToRejectCode(api.submit(stop), 'JG_AGENT_HQ_CLIENT_STATE_CONFLICT');
        expect(await api.calls()).toStrictEqual(before);
        expect(isRunning(-leftPid)).toBe(mode !== 'no-handle');
        expect(isRunning(-rightPid)).toBe(true);
        await writeFixtureControl(fixture.root, 'claude-agents.json', { agents: [agent] });
      },
    );
  },
);

test('a quarantined Claude Stop deduplicates admission and rejects a competing close until group proof', async () => {
  await withQuarantinedInventory(async ({ fixture, api, left, leftPid, rightPid }) => {
    await fixture.control({ holdShutdown: true });
    try {
      const stop = api.envelope({ kind: 'thread-close', threadId: left.id, interrupt: true });
      await api.submit(stop);
      await expect
        .poll(async () => (await api.calls()).some((call) => call.type === 'fixture_shutdown_held'))
        .toBe(true);
      expect((await api.submit(stop)).id).toBe(stop.id);
      const competing = api.envelope({ kind: 'thread-close', threadId: left.id, interrupt: true });
      expect(await api.submit(competing)).toMatchObject({
        delivery: 'failed',
        failure: 'state-conflict',
      });
      expect((await api.receipt(stop.id)).delivery).toBe('submitted');
      expect((await api.thread(left.id)).ownership).toBe('uncertain');
      expect(isRunning(-leftPid)).toBe(true);
      expect(isRunning(-rightPid)).toBe(true);
      await fixture.control({ releaseShutdown: true });
      await expect.poll(() => api.receipt(stop.id)).toMatchObject({ delivery: 'acknowledged' });
      expect((await api.submit(stop)).delivery).toBe('acknowledged');
      expect((await api.thread(left.id)).state).toBe('inactive');
      expect(isRunning(-leftPid)).toBe(false);
      expect(isRunning(-rightPid)).toBe(true);
    } finally {
      await fixture.control({});
    }
  });
});

test('automatic Claude quarantine cleanup defers release to a close admitted while shutdown proof waits', async () => {
  await withQuarantinedInventory(
    async ({ fixture, api, left, leftPid, rightPid, poll, background }) => {
      await fixture.control({ finishBackgroundTask: true, holdShutdown: true });
      try {
        await expect.poll(background).toBe(0);
        await poll();
        await expect
          .poll(async () =>
            (await api.calls()).some((call) => call.type === 'fixture_shutdown_held'),
          )
          .toBe(true);
        const stop = api.envelope({ kind: 'thread-close', threadId: left.id, interrupt: true });
        expect(await api.submit(stop)).toMatchObject({ delivery: 'submitted' });
        await expect.poll(() => api.thread(left.id)).toMatchObject({ state: 'stopping' });
        expect(isRunning(-leftPid)).toBe(true);
        await fixture.control({ releaseShutdown: true });
        await expect.poll(() => api.receipt(stop.id)).toMatchObject({ delivery: 'acknowledged' });
        expect(await api.thread(left.id)).toMatchObject({
          ownership: 'managed',
          state: 'inactive',
          runtimeEpoch: null,
        });
        expect(isRunning(-leftPid)).toBe(false);
        expect(isRunning(-rightPid)).toBe(true);
      } finally {
        await fixture.control({});
      }
    },
  );
});

test('late Claude interpretation loss during an admitted healthy close cannot strand its receipt or disable a peer', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread: left } = await api.create('late-close-evidence');
    const { thread: right } = await api.create('late-close-peer');
    const [leftPid, rightPid] = await readPids(fixture);
    await fixture.control({ holdShutdown: true });
    try {
      const close = api.envelope({ kind: 'thread-close', threadId: left.id });
      await api.submit(close);
      await expect
        .poll(async () => (await api.calls()).some((call) => call.type === 'fixture_shutdown_held'))
        .toBe(true);
      const batch = randomUUID();
      await fixture.control({
        holdShutdown: true,
        frameBatch: {
          id: batch,
          nativeId: left.nativeId,
          frames: [
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              user_message_uuid: randomUUID(),
            },
          ],
        },
      });
      await expect
        .poll(async () => (await api.calls()).some((call) => call.batch === batch))
        .toBe(true);
      await expect.poll(() => api.thread(left.id)).toMatchObject({ state: 'stopping' });
      expect(isRunning(-rightPid!)).toBe(true);
      await fixture.control({ releaseShutdown: true });
      await expect.poll(() => api.receipt(close.id)).toMatchObject({ delivery: 'acknowledged' });
      expect(await api.thread(left.id)).toMatchObject({ ownership: 'managed', state: 'inactive' });
      expect(isRunning(-leftPid!)).toBe(false);
      const next = await api.message(right.id);
      await expect.poll(() => api.receipt(next.id)).toMatchObject({ completion: 'completed' });
    } finally {
      await fixture.control({});
    }
  });
});

test('an exact Claude source still contains evidence failure while its admitted close owns shutdown', async () => {
  await withClaudeRuntime(async (fixture) => {
    const control = createClaudeControl();
    try {
      const created = await control.startThread(randomUUID(), fixture.workspaceRoot);
      const nativeId = created.id;
      const source = control.getControlSource(nativeId)!;
      await fixture.control({ holdShutdown: true });
      const stopped = control.stopSession(randomUUID(), nativeId, source.scope, false, true);
      try {
        const api = await actions(fixture);
        await expect
          .poll(async () =>
            (await api.calls()).some((call) => call.type === 'fixture_shutdown_held'),
          )
          .toBe(true);
        expect(control.quarantineControl(source)).toBe(true);
      } finally {
        await fixture.control({ releaseShutdown: true });
        await stopped;
      }
      await control.releaseSession(randomUUID(), nativeId, source.scope);
    } finally {
      await fixture.control({});
      await control.close();
    }
  });
});

test('a quarantined Claude response releases only its ended action reservation before explicit Stop', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('ended-quarantine-action');
    const [pid] = await readPids(fixture);
    await fixture.control({ badNameResponse: true });
    const rename = api.envelope({
      kind: 'thread-rename',
      threadId: thread.id,
      name: 'unconfirmed-native-name',
    });
    await api.submit(rename);
    await expect.poll(() => api.receipt(rename.id)).toMatchObject({ delivery: 'uncertain' });
    await expect
      .poll(() => api.thread(thread.id))
      .toMatchObject({ ownership: 'uncertain', state: 'unknown' });
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      await expect
        .poll(
          () =>
            database
              .prepare('SELECT pending_action_id FROM agent_hq_thread WHERE id = ?')
              .get(thread.id)?.pending_action_id,
        )
        .toBeNull();
    } finally {
      database.close();
    }
    expect(isRunning(-pid!)).toBe(true);
    await fixture.control({});
    const close = api.envelope({ kind: 'thread-close', threadId: thread.id, interrupt: true });
    await api.submit(close);
    await expect.poll(() => api.receipt(close.id)).toMatchObject({ delivery: 'acknowledged' });
    expect(await api.receipt(rename.id)).toMatchObject({ delivery: 'uncertain' });
    expect(await api.thread(thread.id)).toMatchObject({ ownership: 'managed', state: 'inactive' });
  });
});

test('confirmed Claude group shutdown releases one conversation without replaying its queue', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const left = await api.create('lost-controller');
    const right = await api.create('unaffected-controller');
    const [leftPid, rightPid] = await readPids(fixture);
    expect(leftPid).toBeDefined();
    expect(rightPid).toBeDefined();
    await fixture.control({ prompt: 'question', holdAfterReply: true });
    const input = await api.message(left.thread.id);
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ delivery: 'acknowledged' });
    const running = await api.thread(left.thread.id);
    await expect.poll(() => api.approvals(left.thread.id)).toHaveLength(1);
    const queued = api.envelope({
      kind: 'queue',
      threadId: left.thread.id,
      expectedTurnId: running.activeTurnId!,
      input: { kind: 'text', text: 'Keep this queued input paused' },
    });
    await api.submit(queued);
    const history = await readFile(fixture.transcript(left.thread.nativeId!), 'utf8');

    // only this fixture's recorded parent is terminated; the owner must also prove group exit
    process.kill(leftPid!, 'SIGTERM');
    await expect.poll(() => isRunning(-leftPid!), { timeout: 5_000 }).toBe(false);
    await expect
      .poll(() => api.thread(left.thread.id))
      .toMatchObject({
        ownership: 'managed',
        state: 'inactive',
        runtimeEpoch: null,
        activeTurnId: null,
        nativeId: left.thread.nativeId,
      });
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      expect(
        database
          .prepare('SELECT pending_action_id FROM agent_hq_thread WHERE id = ?')
          .get(left.thread.id)?.pending_action_id,
      ).toBeNull();
    } finally {
      database.close();
    }
    expect(await api.receipt(input.id)).toMatchObject({
      delivery: 'acknowledged',
      completion: null,
    });
    expect(await api.receipt(queued.id)).toMatchObject({ delivery: 'queued' });
    expect(await api.approvals(left.thread.id)).toStrictEqual([]);
    expect(isRunning(rightPid!)).toBe(true);
    expect(await api.thread(right.thread.id)).toMatchObject({
      ownership: 'managed',
      state: 'idle',
    });

    await fixture.control({});
    const rightInput = await api.message(right.thread.id);
    await expect.poll(() => api.receipt(rightInput.id)).toMatchObject({ completion: 'completed' });
    const resume = api.envelope({
      kind: 'thread-resume',
      threadId: left.thread.id,
      operatorConfirmation: 'The other CLI controller is closed',
    });
    await api.submit(resume);
    await expect.poll(() => api.receipt(resume.id)).toMatchObject({ delivery: 'acknowledged' });
    expect(await api.thread(left.thread.id)).toMatchObject({ nativeId: left.thread.nativeId });
    const next = await api.message(left.thread.id);
    await expect.poll(() => api.receipt(next.id)).toMatchObject({ completion: 'completed' });
    expect(await api.receipt(queued.id)).toMatchObject({ delivery: 'queued' });
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(3);
    expect(await readFile(fixture.transcript(left.thread.nativeId!), 'utf8')).toContain(history);
  });
});

test('Claude stays uncertain while native group shutdown is held, without disabling its peer', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const left = await api.create('held-shutdown');
    const right = await api.create('live-peer');
    const [leftPid] = await readPids(fixture);
    await fixture.control({ malformed: true, holdShutdown: true });
    try {
      const input = await api.message(left.thread.id);
      await expect
        .poll(() => api.calls())
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'fixture_shutdown_held', uuid: left.thread.nativeId }),
          ]),
        );
      expect(isRunning(-leftPid!)).toBe(true);
      expect(await api.thread(left.thread.id)).toMatchObject({
        ownership: 'uncertain',
        state: 'unknown',
        runtimeEpoch: api.status.result.runtimeEpoch,
      });
      expect(await api.receipt(input.id)).toMatchObject({ delivery: 'uncertain' });
      await fixture.control({ holdShutdown: true });
      const peerInput = await api.message(right.thread.id);
      await expect.poll(() => api.receipt(peerInput.id)).toMatchObject({ completion: 'completed' });
      expect(isRunning(-leftPid!)).toBe(true);
      expect((await api.thread(left.thread.id)).ownership).toBe('uncertain');
    } finally {
      await fixture.control({});
    }
    await expect
      .poll(() => api.thread(left.thread.id))
      .toMatchObject({
        ownership: 'managed',
        state: 'inactive',
        runtimeEpoch: null,
      });
    expect(isRunning(-leftPid!)).toBe(false);
  });
});

test('a competing Claude terminal prevents inactive settlement after owned group exit', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('external-owner-race');
    const saved = await api.message(thread.id);
    await expect.poll(() => api.receipt(saved.id)).toMatchObject({ completion: 'completed' });
    await fixture.control({ malformed: true, holdShutdown: true });
    try {
      await api.message(thread.id);
      await expect
        .poll(() => api.calls())
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'fixture_shutdown_held', uuid: thread.nativeId }),
          ]),
        );
      await writeFixtureControl(fixture.root, 'claude-agents.json', {
        agents: [
          {
            sessionId: thread.nativeId,
            cwd: fixture.workspaceRoot,
            pid: process.pid,
            kind: 'interactive',
            status: 'idle',
          },
        ],
      });
      await fixture.request({ kind: 'observation-pace', pace: 'live' });
      await expect
        .poll(() =>
          fixture.request({
            kind: 'thread',
            provider: 'claude',
            workspaceRoot: fixture.workspaceRoot,
            nativeId: thread.nativeId!,
          }),
        )
        .toMatchObject({ result: { terminal: { kind: 'interactive' } } });
      await fixture.control({});
      let hasEnteredMaintenance = false;
      // maintenance drains native/background work before refusing the still-uncertain checkpoint
      await expectToRejectCode(
        fixture.runtime.withStorageMaintenance(async () => {
          hasEnteredMaintenance = true;
        }),
        'JG_AGENT_HQ_ACTION_CONFLICT',
      );
      expect(hasEnteredMaintenance).toBe(false);
      expect(await api.thread(thread.id)).toMatchObject({
        ownership: 'uncertain',
        state: 'unknown',
        runtimeEpoch: api.status.result.runtimeEpoch,
      });
    } finally {
      await fixture.control({});
    }
  });
});

test('runtime shutdown drains a Claude exit already being verified', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('shutdown-race');
    await fixture.control({ malformed: true, holdShutdown: true });
    try {
      await api.message(thread.id);
      await expect
        .poll(() => api.calls())
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'fixture_shutdown_held', uuid: thread.nativeId }),
          ]),
        );
      const closing = fixture.runtime.close();
      await fixture.control({});
      await closing;
    } finally {
      await fixture.control({});
    }
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      expect(
        database
          .prepare(
            'SELECT state, runtime_epoch, pending_action_id FROM agent_hq_thread WHERE id = ?',
          )
          .get(thread.id),
      ).toMatchObject({ state: 'inactive', runtime_epoch: null, pending_action_id: null });
    } finally {
      database.close();
    }
  });
});

test('Claude shutdown during an admitted close keeps its receipt uncertain and releases the conversation', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('close-loses-transport');
    await fixture.control({ holdTurn: true });
    const input = await api.message(thread.id);
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ delivery: 'acknowledged' });
    await fixture.control({ holdTurn: true, malformedInterrupt: true });
    const close = api.envelope({ kind: 'thread-close', threadId: thread.id, interrupt: true });
    await api.submit(close);
    await expect.poll(() => api.receipt(close.id)).toMatchObject({ delivery: 'uncertain' });
    await expect
      .poll(() => api.thread(thread.id))
      .toMatchObject({
        ownership: 'managed',
        state: 'inactive',
        runtimeEpoch: null,
        activeTurnId: null,
      });
    expect(await api.receipt(input.id)).toMatchObject({
      delivery: 'acknowledged',
      completion: null,
    });
  });
});

test('stale Claude controller scopes cannot stop or release a replacement process', async () => {
  await withClaudeRuntime(async (fixture) => {
    const control = createClaudeControl();
    try {
      const created = await control.startThread(randomUUID(), fixture.workspaceRoot);
      const originalScope = control.getControlIdentity(created.id)!.scope;
      await control.stopSession(randomUUID(), created.id, originalScope);
      await control.releaseSession(randomUUID(), created.id, originalScope);
      await control.resumeThread(
        randomUUID(),
        created.id,
        fixture.workspaceRoot,
        'same-conversation',
      );
      const replacement = control.getControlIdentity(created.id)!;
      expect(replacement.scope).not.toBe(originalScope);
      expect(control.getControlIdentity(created.id, originalScope)).toBeUndefined();
      await expectToRejectCode(
        control.stopSession(randomUUID(), created.id, originalScope),
        'JG_AGENT_HQ_ACTION_CONFLICT',
      );
      await expectToRejectCode(
        control.releaseSession(randomUUID(), created.id, originalScope),
        'JG_AGENT_HQ_ACTION_CONFLICT',
      );
      const pids = await readPids(fixture);
      expect(isRunning(pids.at(-1)!)).toBe(true);
      expect(control.getControlIdentity(created.id)).toStrictEqual(replacement);
    } finally {
      await control.close();
    }
  });
});

test.each(['malformed', 'partial'])(
  'Claude %s output fails its own connection, proves group exit and releases its conversation',
  async (mode) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        good = await api.create('codex-task', 'codex'),
        broken = await api.create('claude-task');
      const brokenPid = (await readPids(fixture)).at(-1)!;
      await fixture.control({ [mode]: true });
      const input = await api.message(broken.thread.id);
      await expect
        .poll(() => api.thread(broken.thread.id))
        .toMatchObject({
          ownership: 'managed',
          state: 'inactive',
          runtimeEpoch: null,
          activeTurnId: null,
        });
      expect(isRunning(-brokenPid)).toBe(false);
      expect((await api.receipt(input.id)).delivery).toBe('uncertain');
      expect((await api.thread(good.thread.id)).ownership).toBe('managed');
      const codexInput = await api.message(good.thread.id);
      await api.until(
        () => api.receipt(codexInput.id),
        (entry) => entry.completion === 'completed',
      );
    });
  },
);

test('Claude closed sessions resume explicitly with the same native identity and normal settings', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      created = await api.create();
    const first = await api.message(created.thread.id);
    await api.until(
      () => api.receipt(first.id),
      (entry) => entry.completion === 'completed',
    );
    const close = api.envelope({ kind: 'thread-close', threadId: created.thread.id });
    await api.submit(close);
    await api.settled(close.id);
    expect((await api.thread(created.thread.id)).state).toBe('inactive');
    const resume = api.envelope({
      kind: 'thread-resume',
      threadId: created.thread.id,
      operatorConfirmation: 'The other CLI controller is closed',
    });
    await api.submit(resume);
    await api.settled(resume.id);
    expect(await api.thread(created.thread.id)).toMatchObject({
      nativeId: created.thread.nativeId,
      state: 'idle',
    });
    const second = await api.message(created.thread.id);
    await api.until(
      () => api.receipt(second.id),
      (entry) => entry.completion === 'completed',
    );
    const starts = (await readFile(join(fixture.root, 'claude-starts.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[] });
    expect(starts).toHaveLength(2);
    expect(starts[1]!.args).toContain('--resume');
  });
});

test('Claude external adoption requires qualified workspace history and an explicit handoff, and resumes with its settings', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      nativeId = randomUUID();
    await writeFile(
      fixture.transcript(nativeId),
      JSON.stringify(claudeRecord(fixture.workspaceRoot, nativeId)) + '\n',
    );
    const browse = await fixture.request({
      kind: 'thread',
      provider: 'claude',
      workspaceRoot: fixture.workspaceRoot,
      nativeId,
    });
    expect(browse).toMatchObject({ result: { ownership: 'external', nativeState: 'unknown' } });
    expect(await readFile(join(fixture.root, 'claude-starts.jsonl'), 'utf8')).toBe('');
    const adopt = api.envelope({
      kind: 'thread-adopt',
      provider: 'claude',
      workspaceRoot: fixture.workspaceRoot,
      nativeId,
      name: 'adopt-task',
      operatorConfirmation: 'I have closed the native CLI controller',
      settings: { permissionMode: 'plan' },
    });
    const admitted = await api.submit(adopt);
    await api.settled(adopt.id);
    expect(await api.thread(admitted.threadId!)).toMatchObject({
      nativeId,
      ownership: 'managed',
      state: 'idle',
    });
    const [start] = await readStarts(fixture);
    expect(start!.args[start!.args.indexOf('--resume') + 1]).toBe(nativeId);
    expect(start!.args[start!.args.indexOf('--permission-mode') + 1]).toBe('plan');
  });
});

// Advance only this controller's acknowledgement timer. The registry, shutdown and inventory
// timers still use the real clock so a five-minute jump cannot manufacture unrelated failures.
const holdInputExpiry = () => {
  const setTimer = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  const timers = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay, ...args) => {
      const timer = setTimer(callback, delay, ...args);
      if (delay === 300_000) {
        expire = () => {
          clearTimeout(timer);
          callback(...args);
        };
      }
      return timer;
    });
  return {
    expire() {
      expect(expire).toBeTypeOf('function');
      expire?.();
    },
    restore: () => timers.mockRestore(),
  };
};

test('silent Claude compaction can outlast dispatch without losing control', async () => {
  await withClaudeRuntime(async (fixture) => {
    await waitForWarmUp(fixture.runtime);
    const api = await actions(fixture);
    const { thread } = await api.create();
    await fixture.control({ holdReplay: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const input = await api.message(thread.id);
      await api.until(api.calls, (calls) => calls.some(({ type }) => type === 'user'));
      await api.until(
        () => api.thread(thread.id),
        (entry) => entry.state === 'starting',
      );
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await api.receipt(input.id)).toMatchObject({ delivery: 'submitted' });
      expect(await api.thread(thread.id)).toMatchObject({
        ownership: 'managed',
        state: 'starting',
      });
      await fixture.control({ releaseReplay: true });
      await api.until(
        () => api.receipt(input.id),
        (entry) => entry.completion === 'completed',
      );
      expect((await api.calls()).filter(({ type }) => type === 'user')).toHaveLength(1);
      const { result } = await fixture.request({ kind: 'session-states', limit: 128 });
      expect(
        result.data.filter(({ threadId, state }) => threadId === thread.id && state === 'unknown'),
      ).toStrictEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

test.each([false, true])(
  'Claude late input acknowledgement reconciles uncertainty without resending the text (parked: %s)',
  async (isParked) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        { thread } = await api.create();
      if (isParked) await parkIdleSessions(fixture);
      await fixture.control({ holdReplay: true });
      const expiry = holdInputExpiry();
      try {
        const input = await api.message(thread.id);
        await api.until(
          () => writtenInputs(api),
          (written) => written.length === 1,
        );
        expiry.expire();
        const uncertain = await api.until(
          () => api.receipt(input.id),
          (entry) => entry.delivery === 'uncertain',
        );
        expect(uncertain.completion).toBeNull();
        expect(await api.thread(thread.id)).toMatchObject({
          ownership: 'managed',
          state: 'starting',
          unconfirmedInputActionId: input.id,
        });
        await api.submit(input);
        await fixture.control({ releaseReplay: true });
        const final = await api.until(
          () => api.receipt(input.id),
          (entry) => entry.completion === 'completed',
        );
        const [written] = await writtenInputs(api);
        expect(final).toMatchObject({ delivery: 'acknowledged', nativeTurnId: written!.uuid });
        expect(await writtenInputs(api)).toHaveLength(1);
        expect(await api.thread(thread.id)).toMatchObject({
          ownership: 'managed',
          state: 'completed',
        });
      } finally {
        expiry.restore();
      }
    });
  },
);

test('a held Claude settings response expires without writing input or losing control', async () => {
  await withClaudeRuntime(async (fixture) => {
    await waitForWarmUp(fixture.runtime);
    const api = await actions(fixture);
    const { thread } = await api.create();
    await fixture.control({ holdFlagSettings: true });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const action = api.envelope({
        kind: 'message',
        threadId: thread.id,
        input: { kind: 'text', text: 'Never written' },
        settings: { model: 'model-0001' },
      });
      await api.submit(action);
      await api.until(api.calls, (calls) =>
        calls.some(({ type }) => type === 'fixture_flags_held'),
      );
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await api.receipt(action.id)).toMatchObject({
        delivery: 'failed',
        failure: 'agent-unavailable',
      });
      expect(await api.thread(thread.id)).toMatchObject({ ownership: 'managed', state: 'idle' });
      await fixture.control({ releaseSettings: true });
      const next = await api.message(thread.id, 'Only this input should be written');
      const accepted = await api.settled(next.id);
      const written = await writtenInputs(api);
      expect(written.map(({ uuid }) => uuid)).toStrictEqual([accepted.nativeTurnId]);
    } finally {
      vi.useRealTimers();
    }
  });
});

test.each([false, true])(
  'a Claude process exit leaves the original input uncertain (after expiry: %s)',
  async (isExpired) => {
    await withClaudeRuntime(async (fixture) => {
      await waitForWarmUp(fixture.runtime);
      const api = await actions(fixture);
      const { thread } = await api.create();
      await fixture.control({ holdReplay: true });
      const expiry = holdInputExpiry();
      try {
        const input = await api.message(thread.id);
        await api.until(
          () => writtenInputs(api),
          (written) => written.length === 1,
        );
        if (isExpired) {
          expiry.expire();
          expect(await api.thread(thread.id)).toMatchObject({
            ownership: 'managed',
            unconfirmedInputActionId: input.id,
          });
        }
        await fixture.control({ exitSession: thread.nativeId });
        const { result } = await api.until(
          () => fixture.request({ kind: 'session-states', limit: 128 }),
          ({ result }) =>
            result.data.some(
              ({ threadId, state }) => threadId === thread.id && state === 'unknown',
            ),
        );
        expect(
          result.data.filter(
            ({ threadId, state }) => threadId === thread.id && state === 'unknown',
          ),
        ).toHaveLength(1);
        expect(await api.receipt(input.id)).toMatchObject({
          delivery: 'uncertain',
          nativeTurnId: null,
        });
        expect(await writtenInputs(api)).toHaveLength(1);
        await api.until(
          () => api.thread(thread.id),
          (entry) => entry.state === 'inactive',
        );
      } finally {
        expiry.restore();
      }
    });
  },
);

// Advance the dispatch deadlines without firing unrelated IPC and store timers.
const holdDispatchDeadlines = () => {
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const callbacks = new Map<NodeJS.Timeout, () => void>();
  const scheduling = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay, ...args) => {
      const timer = schedule(callback, delay, ...args);
      if (delay !== undefined && delay >= 29_990 && delay <= 30_000)
        callbacks.set(timer, () => callback(...args));
      return timer;
    });
  const cancellation = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
    if (typeof timer === 'object') callbacks.delete(timer);
    cancel(timer);
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  return {
    elapse() {
      vi.setSystemTime(Date.now() + 31_000);
      for (const [timer, callback] of [...callbacks]) {
        if (!callbacks.has(timer)) continue;
        clearTimeout(timer);
        callback();
      }
    },
    restore() {
      scheduling.mockRestore();
      cancellation.mockRestore();
      vi.useRealTimers();
    },
  };
};

test.each(['resume', 'break'] as const)(
  'Claude stdin backpressure outlasts the dispatch deadline before the pipe can %s',
  async (pipe) => {
    await withClaudeRuntime(async (fixture) => {
      await waitForWarmUp(fixture.runtime);
      const api = await actions(fixture);
      const { thread } = await api.create();
      const attachment = 'large-frame.txt';
      await writeFile(join(fixture.workspaceRoot, attachment), '\u0001'.repeat(262_144));
      await fixture.control({ pauseSession: thread.nativeId });
      await api.until(api.calls, (calls) =>
        calls.some(({ type }) => type === 'fixture_input_paused'),
      );
      const deadlines = holdDispatchDeadlines();
      try {
        const input = api.envelope({
          kind: 'message',
          threadId: thread.id,
          input: {
            kind: 'text',
            text: 'Large input',
            files: [{ path: attachment, mediaType: 'text/plain' }],
          },
        });
        await api.submit(input);
        await api.until(
          () => api.thread(thread.id),
          (entry) => entry.state === 'starting',
        );
        deadlines.elapse();
        expect(await api.receipt(input.id)).toMatchObject({ delivery: 'submitted' });
        expect(await api.thread(thread.id)).toMatchObject({ ownership: 'managed' });
        expect(await writtenInputs(api)).toHaveLength(0);
        expect((await api.submit(input)).id).toBe(input.id);
        const conflictingInput = await api.message(thread.id);
        expect(await api.receipt(conflictingInput.id)).toMatchObject({
          delivery: 'failed',
          failure: 'state-conflict',
        });

        if (pipe === 'break') {
          await fixture.control({ breakInput: true });
          await api.until(
            () => fixture.request({ kind: 'session-states', limit: 128 }),
            ({ result }) =>
              result.data.some(
                ({ threadId, state }) => threadId === thread.id && state === 'unknown',
              ),
          );
          expect(await api.receipt(input.id)).toMatchObject({
            delivery: 'uncertain',
            nativeTurnId: null,
          });
          expect(await writtenInputs(api)).toHaveLength(0);
          await fixture.control({ exitSession: thread.nativeId });
          await api.until(
            () => api.thread(thread.id),
            (entry) => entry.state === 'inactive',
          );
        } else {
          await fixture.control({ resumeInput: true, holdTurn: true });
          const accepted = await api.settled(input.id);
          const written = await writtenInputs(api);
          expect(written.map(({ uuid }) => uuid)).toStrictEqual([accepted.nativeTurnId]);
          expect(await api.thread(thread.id)).toMatchObject({ ownership: 'managed' });
        }
      } finally {
        deadlines.restore();
        await fixture.control({ resumeInput: true });
      }
    });
  },
);

test('an expired Claude input authorizes Stop for only its controller and preserves its receipt and queue', async () => {
  await withClaudeRuntime(async (fixture) => {
    await waitForWarmUp(fixture.runtime);
    const api = await actions(fixture);
    const { thread } = await api.create('selected-session');
    const { thread: peer } = await api.create('peer-session');
    const [pid, peerPid] = await readPids(fixture);
    await fixture.control({ nativeBeforeReplay: true, nativeHold: true });
    const expiry = holdInputExpiry();
    try {
      const input = await api.message(thread.id);
      const turnId = await awaitNativeTurn(api, thread.id);
      const queued = api.envelope({
        kind: 'queue',
        threadId: thread.id,
        expectedTurnId: turnId,
        input: { kind: 'text', text: 'Keep this queued' },
      });
      await api.submit(queued);
      expiry.expire();
      await api.until(
        () => api.thread(thread.id),
        (entry) => entry.unconfirmedInputActionId === input.id,
      );
      await expectToRejectCode(
        api.submit(
          api.envelope({
            kind: 'thread-close',
            threadId: peer.id,
            interrupt: true,
            expectedUnconfirmedActionId: input.id,
          }),
        ),
        'JG_AGENT_HQ_CLIENT_STATE_CONFLICT',
      );
      const stop = api.envelope({
        kind: 'thread-close',
        threadId: thread.id,
        interrupt: true,
        expectedUnconfirmedActionId: input.id,
      });
      await api.submit(stop);
      await api.settled(stop.id);
      expect(isRunning(-pid!)).toBe(false);
      expect(isRunning(-peerPid!)).toBe(true);
      expect((await api.submit(stop)).delivery).toBe('acknowledged');
      expect(await api.thread(thread.id)).toMatchObject({
        state: 'inactive',
        nativeId: thread.nativeId,
      });
      expect(await api.receipt(input.id)).toMatchObject({
        delivery: 'uncertain',
        nativeTurnId: null,
        completion: null,
      });
      expect(await api.receipt(queued.id)).toMatchObject({ delivery: 'queued' });
      expect(await writtenInputs(api)).toHaveLength(1);
      await fixture.control({});
      const resume = api.envelope({
        kind: 'thread-resume',
        threadId: thread.id,
        operatorConfirmation: 'Resume this session',
      });
      await api.submit(resume);
      await api.settled(resume.id);
      expect(await api.thread(thread.id)).toMatchObject({
        state: 'idle',
        nativeId: thread.nativeId,
      });
      expect(await writtenInputs(api)).toHaveLength(1);
    } finally {
      expiry.restore();
    }
  });
});

test('a matching Claude acknowledgement after Stop admission wins before shutdown is reserved', async () => {
  await withClaudeRuntime(async (fixture) => {
    await waitForWarmUp(fixture.runtime);
    const api = await actions(fixture);
    const { thread } = await api.create();
    const [pid] = await readPids(fixture);
    await fixture.control({ holdReplay: true });
    const stop = api.envelope({
      kind: 'thread-close',
      threadId: thread.id,
      interrupt: true,
      expectedUnconfirmedActionId: randomUUID(),
    });
    const originalRealpath = fs.realpath;
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
    const reservation = database.prepare('SELECT phase FROM agent_hq_action WHERE id = ?');
    let isCheckingStop = false;
    let allowStopCheck = () => {};
    const mayCheckStop = new Promise<void>((resolve) => {
      allowStopCheck = resolve;
    });
    // Dispatch revalidates the workspace after admission. Hold only that recheck for this Stop.
    fs.realpath = new Proxy(originalRealpath, {
      async apply(target, receiver: unknown, args: [path: string]) {
        if (
          !isCheckingStop &&
          args[0] === fixture.workspaceRoot &&
          reservation.get(stop.id)?.phase === 'clean'
        ) {
          isCheckingStop = true;
          await mayCheckStop;
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    syncBuiltinESMExports();
    const expiry = holdInputExpiry();
    try {
      const input = await api.message(thread.id);
      await api.until(
        () => writtenInputs(api),
        (written) => written.length === 1,
      );
      expiry.expire();
      await api.until(
        () => api.thread(thread.id),
        (entry) => entry.unconfirmedInputActionId === input.id,
      );
      if (stop.command.kind !== 'thread-close') throw new Error('Expected Stop command');
      stop.command.expectedUnconfirmedActionId = input.id;
      expect(await api.submit(stop)).toMatchObject({ delivery: 'submitted', phase: 'clean' });
      await api.until(async () => isCheckingStop, Boolean, 2000);
      await fixture.control({ releaseReplay: true });
      await api.until(
        () => api.receipt(input.id),
        (entry) => entry.completion === 'completed',
      );
      allowStopCheck();
      expect(
        await api.until(
          () => api.receipt(stop.id),
          (entry) => entry.delivery === 'failed',
        ),
      ).toMatchObject({
        failure: 'state-conflict',
      });
      expect(await api.thread(thread.id)).toMatchObject({
        ownership: 'managed',
        state: 'completed',
      });
      expect(isRunning(-pid!)).toBe(true);
      await fixture.control({});
      const next = await api.message(thread.id, 'The Stop reservation is clear');
      await api.settled(next.id);
      expect(await writtenInputs(api)).toHaveLength(2);
    } finally {
      allowStopCheck();
      fs.realpath = originalRealpath;
      syncBuiltinESMExports();
      database.close();
      expiry.restore();
    }
  });
});

test('runtime shutdown releases a Claude controller with an acknowledgement still pending', async () => {
  await withClaudeRuntime(async (fixture) => {
    await waitForWarmUp(fixture.runtime);
    const api = await actions(fixture);
    const { thread } = await api.create();
    const [pid] = await readPids(fixture);
    await fixture.control({ holdReplay: true });
    const input = await api.message(thread.id);
    await api.until(
      () => writtenInputs(api),
      (written) => written.length === 1,
    );
    expect(await api.receipt(input.id)).toMatchObject({
      delivery: 'submitted',
      nativeTurnId: null,
    });

    await fixture.runtime.close();
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      expect(
        database
          .prepare('SELECT delivery, native_turn_id FROM agent_hq_action WHERE id = ?')
          .get(input.id),
      ).toMatchObject({ delivery: 'uncertain', native_turn_id: null });
      expect(
        database
          .prepare('SELECT state, pending_action_id FROM agent_hq_thread WHERE id = ?')
          .get(thread.id),
      ).toMatchObject({ state: 'inactive', pending_action_id: null });
    } finally {
      database.close();
    }
    expect(await writtenInputs(api)).toHaveLength(1);
    expect(isRunning(-pid!)).toBe(false);
  });
});

test.each([false, true])(
  'Claude question multi-select policy is visible and enforced (%s)',
  async (multiSelect) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        { thread } = await api.create();
      await fixture.control({ prompt: 'question', multiSelect });
      const input = await api.message(thread.id),
        accepted = await api.settled(input.id);
      const [prompt] = await api.until(
        () => api.approvals(thread.id),
        (rows) => rows.length === 1,
      );
      expect(prompt!.presentation!.questions[0]!.allowsMultiple).toBe(multiSelect);
      const answer = api.envelope({
        kind: 'native-reply',
        threadId: thread.id,
        expectedTurnId: accepted.nativeTurnId!,
        approvalId: prompt!.id,
        response: { kind: 'answers', answers: { 'Which color?': ['Red', 'Blue'] } },
      });
      if (multiSelect) {
        await api.submit(answer);
        await api.settled(answer.id);
        expect(
          (await api.calls()).find((call) => call.type === 'control_response')!.response?.response,
        ).toMatchObject({ updatedInput: { answers: { 'Which color?': 'Red, Blue' } } });
      } else
        await expectToRejectCode(
          api.submit(answer),
          'JG_AGENT_HQ_CLIENT_INVALID_REQUEST',
          'Request is invalid.',
        );
    });
  },
);

test.each(['form', 'url'] as const)(
  'Claude %s elicitation requires explicit input and never invents a native acknowledgement',
  async (mode) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        { thread } = await api.create();
      await fixture.control({
        prompt: 'permission',
        elicitation: {
          subtype: 'elicitation',
          mcp_server_name: 'fixture',
          mode,
          message: 'Choose a color',
          ...(mode === 'form'
            ? {
                requested_schema: {
                  type: 'object',
                  properties: { color: { type: 'string', enum: ['blue'] } },
                  required: ['color'],
                  additionalProperties: false,
                },
              }
            : { url: 'https://example.com/authorize', elicitation_id: 'native-elicit' }),
        },
      });
      await api.message(thread.id);
      const [prompt] = await api.until(
        () => api.approvals(thread.id),
        (rows) => rows.length === 1,
      );
      expect(prompt!.presentation?.elicitation).toMatchObject({ mode, serverName: 'fixture' });
      await expectToRejectCode(
        api.submit(
          api.envelope({
            kind: 'native-reply',
            threadId: thread.id,
            expectedTurnId: prompt!.nativeTurnId,
            approvalId: prompt!.id,
            response: { kind: 'decision', decision: 'accept' },
          }),
        ),
        'JG_AGENT_HQ_CLIENT_INVALID_REQUEST',
      );
      const content = mode === 'form' ? { color: 'blue' } : null;
      const reply = api.envelope({
        kind: 'native-reply',
        threadId: thread.id,
        expectedTurnId: prompt!.nativeTurnId,
        approvalId: prompt!.id,
        response: { kind: 'elicitation', action: 'accept', content },
      });
      await api.submit(reply);
      await api.until(
        () => api.receipt(reply.id),
        (entry) => entry.delivery === 'uncertain',
      );
      expect(
        (await api.calls())
          .filter((call) => call.type === 'control_response')
          .map((call) => call.response?.response),
      ).toStrictEqual([{ action: 'accept', content }]);
      const history = await fixture.request({ kind: 'approvals', threadId: thread.id });
      expect(history).toMatchObject({
        result: { data: [{ state: 'expired', replyActionId: reply.id, presentation: null }] },
      });
      await api.submit(reply);
      expect((await api.calls()).filter((call) => call.type === 'control_response')).toHaveLength(
        1,
      );
    });
  },
);

test.each([{ requires_user_interaction: true }, { subtype: 'unknown-request' }])(
  'Claude does not turn unsupported native permission metadata %j into approval',
  async (permissionMetadata) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        { thread } = await api.create();
      await fixture.control({ prompt: 'permission', permissionMetadata });
      await api.message(thread.id);
      await api.until(
        () => api.calls(),
        (calls) => calls.some((call) => call.type === 'control_response'),
      );
      expect(await api.approvals(thread.id)).toStrictEqual([]);
      expect(
        (await api.calls()).find((call) => call.type === 'control_response')?.response,
      ).toMatchObject({ subtype: 'error', error: "jg-agent-hq couldn't present this request" });
    });
  },
);

test('Claude permission acceptance copies only the displayed native input', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({
      prompt: 'permission',
      permissionMetadata: {
        server_policy_ask_only: false,
        decision_reason_type: 'rule',
        decision_reason_rule_source: 'localSettings',
      },
    });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const [prompt] = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 1,
    );
    expect((await api.calls()).filter((call) => call.type === 'control_response')).toStrictEqual(
      [],
    );
    expect(JSON.parse(prompt!.presentation!.detail)).toMatchObject({
      server_policy_ask_only: false,
      decision_reason_rule_source: 'localSettings',
    });
    const reply = api.envelope({
      kind: 'native-reply',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      approvalId: prompt!.id,
      response: { kind: 'decision', decision: 'accept' },
    });
    await api.submit(reply);
    await api.settled(reply.id);
    expect(
      (await api.calls()).find((call) => call.type === 'control_response')!.response?.response,
    ).toStrictEqual({ behavior: 'allow', updatedInput: { command: 'echo example' } });
  });
});

// the request's shape as Claude Code 2.1.316 sends it, with the fields it adds in some modes
test('Claude permission requests with fields this package does not list reach the operator', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({
      prompt: 'permission',
      permissionMetadata: {
        description: 'Write note.txt',
        display_name: 'Write',
        permission_suggestions: [],
        decision_reason_code: 'classifier_transcript_too_long',
        decision_reason_hook_event: 'PreToolUse',
        decision_reason_hook_source: 'userSettings',
        decision_reason_hook_plugin_id: 'example-plugin',
        tool_kind: 'browser',
      },
    });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const [prompt] = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 1,
    );
    const detail = JSON.parse(prompt!.presentation!.detail);
    expect(detail).toMatchObject({ description: 'Write note.txt', display_name: 'Write' });
    expect(detail).not.toHaveProperty('decision_reason_code');
    expect(detail).not.toHaveProperty('tool_kind');
    const reply = api.envelope({
      kind: 'native-reply',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      approvalId: prompt!.id,
      response: { kind: 'decision', decision: 'accept' },
    });
    await api.submit(reply);
    await api.settled(reply.id);
    expect(
      (await api.calls()).find((call) => call.type === 'control_response')!.response?.response,
    ).toStrictEqual({ behavior: 'allow', updatedInput: { command: 'echo example' } });
  });
});

test('Claude late name acknowledgement reconciles its exact action and native name without a resend', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ lateName: true });
    const rename = api.envelope({
      kind: 'thread-rename',
      threadId: thread.id,
      name: 'review-login',
    });
    await api.submit(rename);
    await api.until(
      () => api.receipt(rename.id),
      (entry) => entry.delivery === 'uncertain',
      32000,
    );
    await api.submit(rename);
    await api.settled(rename.id);
    expect((await api.thread(thread.id)).name).toBe('review-login');
    expect(
      (await api.calls()).filter((call) => call.request?.subtype === 'rename_session'),
    ).toHaveLength(2);
  });
}, 40000);

test('canceling one Claude prompt preserves the wait state of another blocking prompt', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ prompt: 'question', doublePrompt: true, cancelReply: true });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const prompts = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 2,
    );
    const reply = api.envelope({
      kind: 'native-reply',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      approvalId: prompts[0]!.id,
      response: { kind: 'answers', answers: { 'Which color?': ['Red'] } },
    });
    await api.submit(reply);
    await api.until(
      () => api.receipt(reply.id),
      (entry) => entry.delivery === 'uncertain',
    );
    expect(await api.approvals(thread.id)).toHaveLength(1);
    expect((await api.thread(thread.id)).state).toBe('waiting-input');
  });
});

test('the same native ID in Claude and Codex retains separate control, history and live presentation', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      claude = await api.create('claude-shared');
    const adopt = api.envelope({
      kind: 'thread-adopt',
      provider: 'codex',
      nativeId: claude.thread.nativeId!,
      workspaceRoot: fixture.workspaceRoot,
      name: 'codex-shared',
      operatorConfirmation: 'The Codex controller is closed',
    });
    const admitted = await api.submit(adopt);
    await api.settled(adopt.id);
    const codex = await api.thread(admitted.threadId!);
    expect(codex.nativeId).toBe(claude.thread.nativeId);
    expect(codex.id).not.toBe(claude.thread.id);
    // Claude's result waits until its live window has been read, before its turn's flush clears it
    await fixture.control({ holdResult: true });
    const inputs = await Promise.all([api.message(claude.thread.id), api.message(codex.id)]);
    await expect
      .poll(
        async () =>
          (await fixture.request({ kind: 'live-items', threadId: claude.thread.id })).result,
      )
      .toMatchObject({
        data: expect.arrayContaining([
          expect.objectContaining({ text: 'Native response to Please inspect this example' }),
        ]),
      });
    await fixture.control({ holdResult: true, releaseResult: true });
    await Promise.all(
      inputs.map((input) =>
        api.until(
          () => api.receipt(input.id),
          (entry) => entry.completion === 'completed',
        ),
      ),
    );
    const codexLive = await fixture.request({ kind: 'live-items', threadId: codex.id });
    expect(codexLive).toMatchObject({
      result: { data: [expect.objectContaining({ text: 'Live response' })] },
    });
    const summaries = await Promise.all(
      (['claude', 'codex'] as const).map((provider) =>
        fixture.request({
          kind: 'thread',
          provider,
          workspaceRoot: fixture.workspaceRoot,
          nativeId: codex.nativeId!,
        }),
      ),
    );
    expect(summaries[0]).toMatchObject({
      result: { managedId: claude.thread.id, name: 'claude-shared' },
    });
    expect(summaries[1]).toMatchObject({ result: { managedId: codex.id, name: 'codex-shared' } });
  });
});

test.each([{ omitIdle: true }, { nativeState: 'running' }])(
  'unsupported Claude control capability fails closed (%o)',
  async (settings) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture);
      await fixture.control(settings);
      const action = api.envelope({
        kind: 'thread-create',
        provider: 'claude',
        workspaceRoot: fixture.workspaceRoot,
        name: 'blocked-task',
      });
      const admitted = await api.submit(action);
      await api.until(
        () => api.receipt(action.id),
        (entry) => entry.delivery === 'uncertain',
      );
      expect(await api.thread(admitted.threadId!)).toMatchObject({
        nativeId: null,
        state: 'unknown',
      });
      expect((await api.calls()).filter((call) => call.type === 'user')).toStrictEqual([]);
    });
  },
);

test('an exact Claude control rejection fails the action without claiming uncertain delivery', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ rejectName: true });
    const rename = api.envelope({
      kind: 'thread-rename',
      threadId: thread.id,
      name: 'rejected-name',
    });
    await api.submit(rename);
    const rejected = await api.until(
      () => api.receipt(rename.id),
      (entry) => entry.delivery === 'failed',
    );
    expect(rejected.failure).toBe('agent-unavailable');
    expect(await api.thread(thread.id)).toMatchObject({ state: 'idle', name: 'fix-login' });
  });
});

test('Claude displays the complete native permission scope before allowing it', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ prompt: 'permission', largeCommand: true });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const [prompt] = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 1,
    );
    const command = 'echo ' + 'x'.repeat(16384) + ' visible-end';
    expect(JSON.parse(prompt!.presentation!.detail)).toStrictEqual({
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      tool_use_id: 'tool-request',
      input: { command },
    });
    const reply = api.envelope({
      kind: 'native-reply',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      approvalId: prompt!.id,
      response: { kind: 'decision', decision: 'accept' },
    });
    await api.submit(reply);
    await api.settled(reply.id);
    expect(
      (await api.calls()).find((call) => call.type === 'control_response')!.response?.response,
    ).toStrictEqual({ behavior: 'allow', updatedInput: { command } });
  });
});

test('Claude completion wins an interruption race and its queued follow-up remains paused', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ holdTurn: true, completeOnInterrupt: true });
    const input = await api.message(thread.id),
      accepted = await api.settled(input.id);
    const queued = api.envelope({
      kind: 'queue',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
      input: { kind: 'text', text: 'A paused follow-up' },
    });
    await api.submit(queued);
    const stop = api.envelope({
      kind: 'interrupt',
      threadId: thread.id,
      expectedTurnId: accepted.nativeTurnId!,
    });
    await api.submit(stop);
    await api.settled(stop.id);
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    expect((await api.thread(thread.id)).state).toBe('completed');
    expect((await api.receipt(queued.id)).delivery).toBe('queued');
    expect((await api.calls()).filter((call) => call.type === 'user')).toHaveLength(1);
  });
});

test('Claude control checks native capabilities rather than rejecting a compatible version label', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    await fixture.control({ version: '2.1.305' });
    const { thread } = await api.create();
    const input = await api.message(thread.id);
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    expect(await api.thread(thread.id)).toMatchObject({ state: 'completed', ownership: 'managed' });
  });
});

test('an idle Claude session gives up its process after 60 minutes and answers reads, an interrupt and a stop without one', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create();
    const input = await api.message(thread.id);
    const done = await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    const transitions = async () => {
      const page = await fixture.request({ kind: 'session-states', limit: 128 });
      if (page.kind !== 'session-states') throw new Error('Missing transitions');
      return page.result.data;
    };
    const before = await transitions();
    const { state } = await api.thread(thread.id);
    await parkIdleSessions(fixture);
    expect((await api.thread(thread.id)).state).toBe(state);
    expect(
      await fixture.request({
        kind: 'skills',
        provider: 'claude',
        workspaceRoot: fixture.workspaceRoot,
        threadId: thread.id,
      }),
    ).toMatchObject({
      kind: 'skills',
      result: { state: 'available' },
    });
    expect(
      await fixture.request({
        kind: 'configuration',
        provider: 'claude',
        workspaceRoot: fixture.workspaceRoot,
        threadId: thread.id,
      }),
    ).toMatchObject({ kind: 'configuration', result: { effective: { model: 'model-0000' } } });
    // an interrupt is refused as any idle session's is
    expect(
      await api.submit(
        api.envelope({
          kind: 'interrupt',
          threadId: thread.id,
          expectedTurnId: done.nativeTurnId!,
        }),
      ),
    ).toMatchObject({ delivery: 'failed', failure: 'state-conflict' });
    expect((await api.thread(thread.id)).state).toBe(state);
    expect(await transitions()).toStrictEqual(before);
    const close = api.envelope({ kind: 'thread-close', threadId: thread.id });
    await api.submit(close);
    await api.settled(close.id);
    expect((await api.thread(thread.id)).state).toBe('inactive');
    // nothing reopened the session
    expect(await readStarts(fixture)).toHaveLength(1);
  });
});

test.each([
  ['running', { holdTurn: true }, 'running'],
  ['waiting for its operator', { prompt: 'question' }, 'waiting-input'],
])('a Claude session %s never gives up its process', async (_label, control, state) => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create();
    // a session's idle period starts when it opens, and its first turn ends that period
    await expect.poll(() => countHeldDelays(3_600)).toBe(1);
    await fixture.control(control);
    const input = await api.message(thread.id);
    await api.settled(input.id);
    await api.until(
      () => api.thread(thread.id),
      (entry) => entry.state === state,
    );
    expect(countHeldDelays(3_600)).toBe(0);
    expect(releaseHeldDelays(3_600)).toBe(0);
    expect((await readPids(fixture)).every(isRunning)).toBe(true);
  });
});

test('a parked Claude session reopens for a message and a rename with its settings', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const create = api.envelope({
      kind: 'thread-create',
      provider: 'claude',
      workspaceRoot: fixture.workspaceRoot,
      name: 'parked-session',
      settings: {
        permissionMode: 'plan',
        systemInstructions: 'Answer briefly.',
        developerInstructions: 'Name the files you read.',
      },
    });
    const admitted = await api.submit(create);
    await api.settled(create.id);
    const thread = await api.thread(admitted.threadId!);
    const turn = async (text: string) => {
      const input = await api.message(thread.id, text);
      await api.until(
        () => api.receipt(input.id),
        (entry) => entry.completion === 'completed',
      );
    };
    await turn('First request');
    await parkIdleSessions(fixture);
    await turn('Second request');
    await parkIdleSessions(fixture);
    const rename = api.envelope({
      kind: 'thread-rename',
      threadId: thread.id,
      name: 'renamed-session',
    });
    await api.submit(rename);
    await api.settled(rename.id);
    expect((await api.thread(thread.id)).name).toBe('renamed-session');
    // every start passes the same flags
    const flags = (args: string[]) =>
      args
        .filter((_arg, index) => !['--session-id', '--resume'].includes(args[index - 1] ?? ''))
        .filter((arg) => arg !== '--session-id' && arg !== '--resume');
    const starts = await readStarts(fixture);
    expect(starts).toHaveLength(3);
    expect(starts[0]!.args).not.toContain('--mcp-config');
    expect(starts[0]!.args[starts[0]!.args.indexOf('--permission-mode') + 1]).toBe('plan');
    for (const start of starts.slice(1)) {
      expect(start.args[start.args.indexOf('--resume') + 1]).toBe(thread.nativeId);
      expect(flags(start.args)).toStrictEqual(flags(starts[0]!.args));
    }
  });
});

test('a parked Claude session reopens with the fast mode a message chose', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('fast-session');
    const input = api.envelope({
      kind: 'message',
      threadId: thread.id,
      input: { kind: 'text', text: 'Answer quickly' },
      settings: { fast: true },
    });
    await api.submit(input);
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    await parkIdleSessions(fixture);
    const next = await api.message(thread.id, 'Second request');
    await api.until(
      () => api.receipt(next.id),
      (entry) => entry.completion === 'completed',
    );
    const starts = await readStarts(fixture);
    expect(starts).toHaveLength(2);
    expect(starts[0]!.args).not.toContain('--settings');
    expect(starts[1]!.args[starts[1]!.args.indexOf('--settings') + 1]).toBe('{"fastMode":true}');
    const configuration = await fixture.request({
      kind: 'configuration',
      provider: 'claude',
      workspaceRoot: fixture.workspaceRoot,
      threadId: thread.id,
    });
    expect(configuration.kind === 'configuration' && configuration.result.effective.fast).toBe(
      true,
    );
  });
});

test('a Claude session reports its instructions only while its process started the conversation', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const create = api.envelope({
      kind: 'thread-create',
      provider: 'claude',
      workspaceRoot: fixture.workspaceRoot,
      name: 'instructed-session',
      settings: {
        systemInstructions: 'Answer briefly.',
        developerInstructions: 'Name the files you read.',
      },
    });
    const admitted = await api.submit(create);
    await api.settled(create.id);
    const thread = await api.thread(admitted.threadId!);
    const instructions = async () => {
      const response = await fixture.request({
        kind: 'configuration',
        provider: 'claude',
        workspaceRoot: fixture.workspaceRoot,
        threadId: thread.id,
      });
      if (response.kind !== 'configuration') throw new Error('Missing configuration');
      const { systemInstructions, developerInstructions } = response.result.effective;
      return { systemInstructions, developerInstructions };
    };
    expect(await instructions()).toStrictEqual({
      systemInstructions: 'Answer briefly.',
      developerInstructions: 'Name the files you read.',
    });
    const turn = async (text: string) => {
      const input = await api.message(thread.id, text);
      await api.until(
        () => api.receipt(input.id),
        (entry) => entry.completion === 'completed',
      );
    };
    await turn('First request');
    // the first process still reports what it started with
    expect(await instructions()).toStrictEqual({
      systemInstructions: 'Answer briefly.',
      developerInstructions: 'Name the files you read.',
    });
    await parkIdleSessions(fixture);
    await turn('Second request');
    // the reopened process resumed the conversation, so Claude kept its recorded instructions
    expect((await readStarts(fixture)).at(-1)!.args).toContain('--resume');
    expect(await instructions()).toStrictEqual({
      systemInstructions: null,
      developerInstructions: null,
    });
  });
});

test('a parked Claude session keeps its controlled slot, so 32 processes never run beside it and it still reopens', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture);
    const { thread } = await api.create('parked-first');
    await parkIdleSessions(fixture);
    for (let index = 0; index < 31; index += 1) await api.create(`open-${index}`);
    expect(
      await api.submit(
        api.envelope({
          kind: 'thread-create',
          provider: 'claude',
          workspaceRoot: fixture.workspaceRoot,
          name: 'one-too-many',
        }),
      ),
    ).toMatchObject({ delivery: 'failed', failure: 'state-conflict' });
    const input = await api.message(thread.id, 'Wake up');
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    expect(
      (await readStarts(fixture)).filter((start) => start.id === thread.nativeId),
    ).toHaveLength(2);
    expect((await readPids(fixture)).filter(isRunning)).toHaveLength(32);
  });
  // starting 32 native sessions, one after another, is legitimately slow
}, 120_000);

// waits for the turn Claude starts on its own and returns the ID HQ gave it
const awaitNativeTurn = async (api: Awaited<ReturnType<typeof actions>>, threadId: string) =>
  (
    await api.until(
      () => api.thread(threadId),
      (entry) => entry.state === 'running' && entry.activeTurnId !== null,
    )
  ).activeTurnId!;
const writtenInputs = async (api: Awaited<ReturnType<typeof actions>>) =>
  (await api.calls()).filter((call) => call.type === 'user');

test('a turn Claude starts on its own runs as session activity, streams live items and completes at its result', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ nativeTurn: 'after-background-command', nativeHold: true });
    const turnId = await awaitNativeTurn(api, thread.id);
    // Claude sends no user frame for this turn, so HQ gives it an ID of its own
    expect(z.uuid().safeParse(turnId).success).toBe(true);
    const live = await fixture.request({ kind: 'live-items', threadId: thread.id });
    expect(live).toMatchObject({
      result: {
        data: expect.arrayContaining([
          expect.objectContaining({ turnId, kind: 'agent-message', text: 'Native follow-up' }),
        ]),
      },
    });
    await fixture.control({ nativeRelease: true });
    await api.until(
      () => api.thread(thread.id),
      (entry) => entry.state === 'completed' && entry.activeTurnId === null,
    );
    expect((await api.thread(thread.id)).ownership).toBe('managed');
    // the session stays available and takes input afterwards
    const input = await api.message(thread.id, 'Next request');
    expect(
      await api.until(
        () => api.receipt(input.id),
        (entry) => entry.completion !== null,
      ),
    ).toMatchObject({
      completion: 'completed',
      result: { text: 'Native response to Next request' },
    });
  });
});

test.each(['turn completion', 'history read'])(
  'completed Claude background follow-ups flush under their saved input turn on %s',
  async (readMode) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        { thread } = await api.create();
      await fixture.control({ backgroundTask: true });
      const input = await api.message(thread.id, 'Start a background command');
      const accepted = await api.until(
        () => api.receipt(input.id),
        (entry) => entry.completion === 'completed',
      );
      for (const trigger of ['first-follow-up', 'second-follow-up']) {
        await fixture.control({
          finishBackgroundTask: true,
          nativeTurn: trigger,
          nativeHold: true,
        });
        const turnId = await awaitNativeTurn(api, thread.id);
        expect(turnId).not.toBe(accepted.nativeTurnId);
        await expect
          .poll(
            async () =>
              (await fixture.request({ kind: 'live-items', threadId: thread.id })).result.data,
          )
          .toEqual(
            expect.arrayContaining([expect.objectContaining({ turnId, text: 'Native follow-up' })]),
          );
        if (readMode === 'history read') {
          await fixture.request({
            kind: 'items',
            provider: 'claude',
            workspaceRoot: fixture.workspaceRoot,
            nativeId: thread.nativeId!,
          });
          expect(
            (await fixture.request({ kind: 'live-items', threadId: thread.id })).result.data,
          ).toStrictEqual([]);
        }
        await fixture.control({ nativeRelease: true });
        await api.until(
          () => api.thread(thread.id),
          (entry) => entry.state === 'completed' && entry.activeTurnId === null,
        );
        await expect
          .poll(
            async () =>
              (await fixture.request({ kind: 'live-items', threadId: thread.id })).result.data,
          )
          .toStrictEqual([]);
      }
      const history = await fixture.request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot: fixture.workspaceRoot,
        nativeId: thread.nativeId!,
      });
      expect(history.result.data.filter((entry) => entry.text === 'Native follow-up')).toHaveLength(
        2,
      );
      expect(history.result.data.every((entry) => entry.turnId === accepted.nativeTurnId)).toBe(
        true,
      );
      expect(await writtenInputs(api)).toHaveLength(1);
    });
  },
);

test('saved Claude steers confirm an autonomous follow-up under its original history turn', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ backgroundTask: true });
    const input = await api.message(thread.id, 'Start a background command');
    await expect.poll(() => api.receipt(input.id)).toMatchObject({ completion: 'completed' });
    await fixture.control({
      finishBackgroundTask: true,
      nativeTurn: 'follow-up-with-saved-steer',
      nativeHold: true,
      steer: 'saved',
    });
    const turnId = await awaitNativeTurn(api, thread.id);
    const steer = api.envelope({
      kind: 'steer',
      threadId: thread.id,
      expectedTurnId: turnId,
      text: 'Also inspect the old stored state',
    });
    const submitted = api.submit(steer);
    try {
      await expect.poll(async () => (await writtenInputs(api)).length).toBe(2);
      const transcript = fixture.transcript(thread.nativeId!);
      const records = (await readFile(transcript, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { uuid: string; attachment?: { source_uuid?: string } });
      let parentUuid = records.find((record) => record.attachment?.source_uuid === steer.id)!.uuid;
      for (const [sourceId, text] of [
        [steer.id, 'Different content'],
        [randomUUID(), 'Also inspect the old stored state'],
      ]) {
        const uuid = randomUUID();
        await appendFile(
          transcript,
          JSON.stringify({
            ...claudeRecord(fixture.workspaceRoot, thread.nativeId!, { uuid, parentUuid }),
            type: 'attachment',
            message: undefined,
            attachment: {
              type: 'queued_command',
              commandMode: 'prompt',
              source_uuid: sourceId,
              prompt: text,
            },
          }) + '\n',
        );
        await fixture.request({
          kind: 'session-evidence',
          provider: 'claude',
          workspaceRoot: fixture.workspaceRoot,
          nativeId: thread.nativeId!,
          nativeItemId: uuid,
          limit: 1,
        });
        expect((await api.receipt(steer.id)).delivery).not.toBe('acknowledged');
        parentUuid = uuid;
      }
      const history = await fixture.request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot: fixture.workspaceRoot,
        nativeId: thread.nativeId!,
      });
      const saved = history.result.data.find(
        (item) =>
          item.provenance.nativeInputId === steer.id &&
          item.text === 'Also inspect the old stored state',
      );
      expect(saved?.turnId).toBe((await api.receipt(input.id)).nativeTurnId);
      expect(saved?.turnId).not.toBe(turnId);
      expect(saved?.provenance.actionId).toBe(steer.id);
      await expect
        .poll(() => api.receipt(steer.id), { timeout: 1000 })
        .toMatchObject({
          delivery: 'acknowledged',
          nativeTurnId: turnId,
        });
      await fixture.control({ nativeRelease: true });
      await expect
        .poll(() => api.receipt(steer.id), { timeout: 1000 })
        .toMatchObject({
          delivery: 'acknowledged',
          completion: 'completed',
        });
      expect(await writtenInputs(api)).toHaveLength(2);
      expect((await api.thread(thread.id)).ownership).toBe('managed');
    } finally {
      await api.submit(
        api.envelope({ kind: 'thread-close', threadId: thread.id, interrupt: true }),
      );
      await submitted;
    }
  });
});

test('Stop interrupts a turn Claude started on its own and completes it as interrupted', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ nativeTurn: 'after-background-command', nativeHold: true });
    const turnId = await awaitNativeTurn(api, thread.id);
    const stop = api.envelope({ kind: 'interrupt', threadId: thread.id, expectedTurnId: turnId });
    await api.submit(stop);
    await api.settled(stop.id);
    await api.until(
      () => api.thread(thread.id),
      (entry) => entry.state === 'interrupted' && entry.activeTurnId === null,
    );
    expect(
      (await api.calls()).filter((call) => call.request?.subtype === 'interrupt'),
    ).toHaveLength(1);
    await fixture.control({});
    const input = await api.message(thread.id, 'After the stop');
    expect(
      (
        await api.until(
          () => api.receipt(input.id),
          (entry) => entry.completion !== null,
        )
      ).completion,
    ).toBe('completed');
  });
});

test('input queued while a turn Claude started runs is delivered after that turn completes', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ nativeTurn: 'after-background-command', nativeHold: true });
    const turnId = await awaitNativeTurn(api, thread.id);
    const queued = api.envelope({
      kind: 'queue',
      threadId: thread.id,
      expectedTurnId: turnId,
      input: { kind: 'text', text: 'Follow up' },
    });
    expect((await api.submit(queued)).delivery).toBe('queued');
    expect(await writtenInputs(api)).toHaveLength(0);
    await fixture.control({ nativeRelease: true });
    expect(
      await api.until(
        () => api.receipt(queued.id),
        (entry) => entry.completion !== null,
      ),
    ).toMatchObject({ completion: 'completed', result: { text: 'Native response to Follow up' } });
    expect(await writtenInputs(api)).toHaveLength(1);
  });
});

test('a message waiting for acknowledgement when Claude starts a turn of its own keeps its own turn, result and completion', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ nativeBeforeReplay: true, holdTurn: true });
    const action = await api.message(thread.id, 'Waiting request');
    // Claude replays the input after its own turn, whose result is held by no receipt
    const acknowledged = await api.until(
      () => api.receipt(action.id),
      (entry) => entry.delivery === 'acknowledged',
    );
    const [written] = await writtenInputs(api);
    expect(acknowledged).toMatchObject({
      nativeTurnId: written!.uuid,
      completion: null,
      result: null,
    });
    expect((await api.thread(thread.id)).activeTurnId).toBe(written!.uuid);
    await fixture.control({ release: true });
    expect(
      await api.until(
        () => api.receipt(action.id),
        (entry) => entry.completion !== null,
      ),
    ).toMatchObject({
      nativeTurnId: written!.uuid,
      completion: 'completed',
      result: { text: 'Native response to Waiting request' },
    });
  });
});

test('input written just before a turn Claude starts that outlasts the acknowledgement deadline is uncertain until its replay, then completes as its own turn', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ nativeBeforeReplay: true, nativeHold: true });
    const expiry = holdInputExpiry();
    try {
      const input = await api.message(thread.id, 'Early request');
      await api.until(
        () => api.thread(thread.id),
        (entry) => entry.state === 'running',
      );
      expiry.expire();
      await api.until(
        () => api.receipt(input.id),
        (entry) => entry.delivery === 'uncertain',
      );
      await fixture.control({ nativeRelease: true });
      const done = await api.until(
        () => api.receipt(input.id),
        (entry) => entry.completion !== null,
      );
      const [written] = await writtenInputs(api);
      expect(done).toMatchObject({
        delivery: 'acknowledged',
        nativeTurnId: written!.uuid,
        completion: 'completed',
        result: { text: 'Native response to Early request' },
      });
      expect(await api.thread(thread.id)).toMatchObject({
        ownership: 'managed',
        state: 'completed',
        activeTurnId: null,
      });
      expect(await writtenInputs(api)).toHaveLength(1);
    } finally {
      expiry.restore();
    }
  });
});

test.each([false, true])(
  'a permission prompt during a turn Claude started reaches the operator under that turn, and its reply is written (input waiting: %s)',
  async (isInputWaiting) => {
    await withClaudeRuntime(async (fixture) => {
      const api = await actions(fixture),
        { thread } = await api.create();
      await fixture.control(
        isInputWaiting
          ? { nativeBeforeReplay: true, nativePrompt: true }
          : { nativeTurn: 'after-background-command', nativePrompt: true },
      );
      const input = isInputWaiting ? await api.message(thread.id, 'Waiting request') : null;
      const [prompt] = await api.until(
        () => api.approvals(thread.id),
        (rows) => rows.length === 1,
      );
      const turnId = (await api.thread(thread.id)).activeTurnId;
      expect(prompt).toMatchObject({ kind: 'permission', nativeTurnId: turnId });
      if (input) expect(turnId).not.toBe((await writtenInputs(api))[0]!.uuid);
      const reply = api.envelope({
        kind: 'native-reply',
        threadId: thread.id,
        expectedTurnId: turnId!,
        approvalId: prompt!.id,
        response: { kind: 'decision', decision: 'accept' },
      });
      await api.submit(reply);
      await api.settled(reply.id);
      const written = (await api.calls()).find((call) => call.type === 'control_response');
      expect(written?.response).toMatchObject({
        request_id: 'native-turn-request',
        response: { behavior: 'allow' },
      });
      if (input)
        expect(
          await api.until(
            () => api.receipt(input.id),
            (entry) => entry.completion !== null,
          ),
        ).toMatchObject({
          completion: 'completed',
          result: { text: 'Native response to Waiting request' },
        });
      await api.until(
        () => api.thread(thread.id),
        (entry) => entry.state === 'completed' && entry.activeTurnId === null,
      );
    });
  },
);

test('a permission prompt left unanswered expires when the turn Claude started ends', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await fixture.control({ nativeTurn: 'after-background-command', nativePrompt: true });
    const [prompt] = await api.until(
      () => api.approvals(thread.id),
      (rows) => rows.length === 1,
    );
    await fixture.control({ nativeAbandonPrompt: true });
    await api.until(
      () => api.thread(thread.id),
      (entry) => entry.state === 'completed' && entry.activeTurnId === null,
    );
    expect(await api.approvals(thread.id)).toHaveLength(0);
    const expired = await fixture.request({
      kind: 'approvals',
      threadId: thread.id,
      state: 'expired',
    });
    expect(expired).toMatchObject({
      result: { data: [expect.objectContaining({ id: prompt!.id, state: 'expired' })] },
    });
    expect((await api.calls()).some((call) => call.type === 'control_response')).toBe(false);
  });
});

test('a Claude session that starts a turn of its own while it is being parked keeps its process', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await expect.poll(() => countHeldDelays(3_600)).toBe(1);
    // Claude starts its turn while the park reads the session's settings
    await fixture.control({ nativeOnSettings: true, nativeHold: true });
    expect(releaseHeldDelays(3_600)).toBe(1);
    await awaitNativeTurn(api, thread.id);
    expect((await readPids(fixture)).every(isRunning)).toBe(true);
    await fixture.control({ nativeRelease: true });
    await api.until(
      () => api.thread(thread.id),
      (entry) => entry.state === 'completed' && entry.activeTurnId === null,
    );
    await parkIdleSessions(fixture);
  });
});

test('a Claude session keeps its process while a background command it started runs, shows it, and parks once none runs', async () => {
  await withClaudeRuntime(async (fixture) => {
    const api = await actions(fixture),
      { thread } = await api.create();
    await expect.poll(() => countHeldDelays(3_600)).toBe(1);
    await fixture.control({ backgroundTask: true });
    const input = await api.message(thread.id, 'Start a background command');
    await api.until(
      () => api.receipt(input.id),
      (entry) => entry.completion === 'completed',
    );
    // the session's live window shows the command while no turn runs
    const readBackground = async () => {
      const live = await fixture.request({ kind: 'live-items', threadId: thread.id });
      if (live.kind !== 'live-items') throw new Error('Missing live items');
      return live.result.backgroundCommands;
    };
    await expect.poll(readBackground).toBe(1);
    // the session's summary carries the count, and it stays among the active sessions while idle
    const activeCount = async () => {
      const response = await fixture.request({ kind: 'active-sessions' });
      if (response.kind !== 'active-sessions') throw new Error('Missing active sessions');
      return (
        response.result.data.find((entry) => entry.managedId === thread.id)?.backgroundCommands ??
        null
      );
    };
    await expect.poll(activeCount).toBe(1);
    // the idle period that starts at the turn's end passes while the command still runs
    await expect.poll(() => countHeldDelays(3_600)).toBe(1);
    expect(releaseHeldDelays(3_600)).toBe(1);
    await expect.poll(() => countHeldDelays(3_600)).toBe(1);
    expect((await readPids(fixture)).every(isRunning)).toBe(true);
    // the command finishes, and Claude starts a turn of its own to report it
    await fixture.control({
      finishBackgroundTask: true,
      nativeTurn: 'after-background-command',
      nativeHold: true,
    });
    await awaitNativeTurn(api, thread.id);
    await expect.poll(readBackground).toBe(0);
    await fixture.control({ nativeRelease: true });
    await api.until(
      () => api.thread(thread.id),
      (entry) => entry.state === 'completed' && entry.activeTurnId === null,
    );
    // idle with nothing running, it is no longer active
    await expect.poll(activeCount).toBeNull();
    await parkIdleSessions(fixture);
  });
});
