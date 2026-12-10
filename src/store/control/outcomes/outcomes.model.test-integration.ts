// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expectToRejectCode } from 'jg-exception/testing';
import { createAgentHq } from 'jg-agent-hq';
import type { IActionCommand, IActionReceipt, IManagedThread } from 'jg-agent-hq/contracts';
import { expect, test } from 'vitest';
import { z } from 'zod';

import {
  withClaudeRuntime,
  writeFixtureControl,
  type IClaudeFixture,
} from '../../../../scripts/test-support/index.js';

// the action helpers one runtime's phase scenarios share
const actionsOf = async (fixture: IClaudeFixture) => {
  const status = await fixture.runtime.request({ kind: 'status' });
  if (status.kind !== 'status') throw new Error('Missing runtime status');
  const envelope = (command: IActionCommand) => ({
    id: randomUUID(),
    runtimeEpoch: status.result.runtimeEpoch,
    command,
  });
  const submit = async (action: ReturnType<typeof envelope>): Promise<IActionReceipt> => {
    const response = await fixture.runtime.request({ kind: 'action', action });
    if (response.kind !== 'action') throw new Error('Missing action receipt');
    return response.result;
  };
  const receipt = async (id: string): Promise<IActionReceipt | null> => {
    const response = await fixture.runtime.request({ kind: 'receipt', actionId: id });
    return response.kind === 'receipt' ? response.result : null;
  };
  const thread = async (id: string): Promise<IManagedThread | null> => {
    const response = await fixture.runtime.request({ kind: 'managed-thread', threadId: id });
    return response.kind === 'managed-thread' ? response.result : null;
  };
  // the phase the action ledger's column holds for an action
  const storedPhase = (id: string): unknown => {
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      return database.prepare('SELECT phase FROM agent_hq_action WHERE id = ?').get(id)?.phase;
    } finally {
      database.close();
    }
  };
  const nativeCalls = async () =>
    (await readFile(join(fixture.root, 'calls.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => z.object({ method: z.string(), params: z.unknown() }).parse(JSON.parse(line)));
  // turn/start calls the Codex fixture received, including rejected input
  const turnRequests = async () =>
    (await nativeCalls())
      .filter((call) => call.method === 'turn/start')
      .map((call) => z.object({ clientUserMessageId: z.string() }).parse(call.params));
  const createThread = async (name: string) => {
    const action = envelope({
      kind: 'thread-create',
      provider: 'codex',
      workspaceRoot: fixture.workspaceRoot,
      name,
    });
    const admitted = await submit(action);
    await expect.poll(async () => (await receipt(action.id))?.delivery).toBe('acknowledged');
    return { action, admitted, threadId: admitted.threadId! };
  };
  return {
    envelope,
    submit,
    receipt,
    thread,
    storedPhase,
    nativeCalls,
    turnRequests,
    createThread,
  };
};

// Exercise pre-fix records regardless of how the running implementation settles a new failure.
test.each(['current', 'previous'] as const)(
  'a known Codex session recovers a rejected ordinary send from the %s runtime',
  async (runtimeAge) => {
    await withClaudeRuntime(async (fixture) => {
      const original = await actionsOf(fixture);
      const { threadId } = await original.createThread('rejected-send');
      const nativeId = (await original.thread(threadId))!.nativeId!;
      const earlier = original.envelope({
        kind: 'message',
        threadId,
        input: { kind: 'text', text: 'Earlier input' },
      });
      await original.submit(earlier);
      await expect
        .poll(async () => (await original.receipt(earlier.id))?.completion)
        .toBe('completed');
      const earlierReceipt = (await original.receipt(earlier.id))!;
      const refused = original.envelope({
        kind: 'message',
        threadId,
        input: { kind: 'text', text: 'Refused input' },
      });
      await writeFixtureControl(fixture.root, 'control.json', {
        rejectTurnActionId: `${refused.id}:turn`,
        threadStatuses: { [nativeId]: { type: 'idle' } },
        threadTurns: { [nativeId]: [{ id: earlierReceipt.nativeTurnId, status: 'completed' }] },
      });
      expect(await original.submit(refused)).toMatchObject({ phase: 'turn' });
      await expect.poll(async () => (await original.receipt(refused.id))?.delivery).toBe('failed');
      const failedReceipt = await original.receipt(refused.id);
      expect(failedReceipt).toMatchObject({
        delivery: 'failed',
        failure: 'agent-unavailable',
        phase: 'turn',
        nativeTurnId: null,
        completion: null,
      });
      using database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { timeout: 5000 });
      expect(
        database
          .prepare(
            "UPDATE agent_hq_thread SET ownership = 'uncertain', state = 'unknown', pending_action_id = ? WHERE id = ? AND runtime_epoch = ? AND active_turn_id IS NULL",
          )
          .run(refused.id, threadId, refused.runtimeEpoch).changes,
      ).toBe(1);
      const readSlot = () =>
        database
          .prepare('SELECT pending_action_id, last_turn_id FROM agent_hq_thread WHERE id = ?')
          .get(threadId);
      const originalSlot = {
        pending_action_id: refused.id,
        last_turn_id: earlierReceipt.nativeTurnId,
      };
      expect(readSlot()).toEqual(originalSlot);

      let replacement: IClaudeFixture['runtime'] | undefined;
      try {
        if (runtimeAge === 'previous') {
          await fixture.runtime.close();
          replacement = await createAgentHq({
            stateRoot: fixture.stateRoot,
            allowedRoots: [fixture.workspaceRoot],
          });
        }
        const actions = replacement
          ? await actionsOf({ ...fixture, runtime: replacement })
          : original;
        const recoveryCommand = {
          kind: 'thread-recover',
          threadId,
          recovery: { kind: 'resume' },
          operatorConfirmation: 'Reconnect the same Codex session',
        } as const;
        const recovery = actions.envelope(recoveryCommand);
        expect(recovery.runtimeEpoch === refused.runtimeEpoch).toBe(runtimeAge === 'current');
        expect(readSlot()).toEqual(originalSlot);
        if (runtimeAge === 'current') {
          const setNativeTurn = database.prepare(
            'UPDATE agent_hq_action SET native_turn_id = ? WHERE id = ?',
          );
          setNativeTurn.run(earlierReceipt.nativeTurnId, refused.id);
          const unsupported = actions.envelope(recoveryCommand);
          expect(await actions.submit(unsupported)).toMatchObject({
            phase: null,
            delivery: 'failed',
            failure: 'state-conflict',
          });
          expect(readSlot()).toEqual(originalSlot);
          expect(await actions.receipt(refused.id)).toStrictEqual({
            ...failedReceipt,
            nativeTurnId: earlierReceipt.nativeTurnId,
          });
          setNativeTurn.run(null, refused.id);
        }
        const candidates =
          runtimeAge === 'current' ? [recovery, actions.envelope(recoveryCommand)] : [recovery];
        const results = await Promise.allSettled(candidates.map(actions.submit));
        const admitted: IActionReceipt[] = [];
        for (const result of results) {
          if (result.status === 'rejected')
            await expectToRejectCode(Promise.reject(result.reason), 'JG_AGENT_HQ_ACTION_CONFLICT');
          else if (result.value.phase === 'resume') admitted.push(result.value);
          else
            expect(result.value).toMatchObject({
              phase: null,
              delivery: 'failed',
              failure: 'state-conflict',
            });
        }
        expect(admitted).toHaveLength(1);
        await expect
          .poll(async () => (await actions.receipt(admitted[0]!.id))?.delivery)
          .toBe('acknowledged');
        expect(await actions.thread(threadId)).toMatchObject({
          nativeId,
          ownership: 'managed',
          runtimeEpoch: recovery.runtimeEpoch,
          activeTurnId: null,
        });
        expect(readSlot()).toEqual({ ...originalSlot, pending_action_id: null });
        expect(await actions.receipt(refused.id)).toStrictEqual(failedReceipt);
        expect(await actions.receipt(earlier.id)).toStrictEqual(earlierReceipt);
        expect(
          (await actions.nativeCalls()).filter(({ method }) => method === 'thread/resume'),
        ).toStrictEqual([
          { method: 'thread/resume', params: { threadId: nativeId, excludeTurns: true } },
        ]);
        expect(await actions.turnRequests()).toStrictEqual([
          { clientUserMessageId: `${earlier.id}:turn` },
          { clientUserMessageId: `${refused.id}:turn` },
        ]);
        if (runtimeAge === 'current') {
          const next = actions.envelope({
            kind: 'message',
            threadId,
            input: { kind: 'text', text: 'New explicit input' },
          });
          await actions.submit(next);
          await expect
            .poll(async () => (await actions.receipt(next.id))?.completion)
            .toBe('completed');
          expect(await actions.submit(next)).toMatchObject({ delivery: 'acknowledged' });
          expect(await actions.turnRequests()).toStrictEqual([
            { clientUserMessageId: `${earlier.id}:turn` },
            { clientUserMessageId: `${refused.id}:turn` },
            { clientUserMessageId: `${next.id}:turn` },
          ]);
        }
      } finally {
        await replacement?.close();
      }
    });
  },
);

test('a definitive Codex send rejection releases its slot and pauses earlier input until explicit recovery', async () => {
  await withClaudeRuntime(async (fixture) => {
    const { createThread, envelope, nativeCalls, receipt, submit, thread, turnRequests } =
      await actionsOf(fixture);
    const { threadId } = await createThread('rejected-send-with-queue');
    const unrelated = await createThread('unrelated-send');
    const nativeId = (await thread(threadId))!.nativeId!;
    await writeFixtureControl(fixture.root, 'control.json', { holdTurn: true });
    const earlier = envelope({
      kind: 'message',
      threadId,
      input: { kind: 'text', text: 'Run until stopped' },
    });
    await submit(earlier);
    await expect.poll(async () => (await receipt(earlier.id))?.delivery).toBe('acknowledged');
    const priorTurn = (await receipt(earlier.id))!.nativeTurnId!;
    const queued = envelope({
      kind: 'queue',
      threadId,
      expectedTurnId: priorTurn,
      input: { kind: 'text', text: 'Leave this queued' },
    });
    expect(await submit(queued)).toMatchObject({ delivery: 'queued' });
    await submit(envelope({ kind: 'interrupt', threadId, expectedTurnId: priorTurn }));
    await expect.poll(async () => (await thread(threadId))?.state).toBe('interrupted');
    const earlierReceipt = await receipt(earlier.id);
    const queuedInput = (await receipt(queued.id))!.queuedInput;
    using database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { timeout: 5000 });
    // Stage the readiness flag so the test verifies that rejection actively pauses this entry.
    database.prepare('UPDATE agent_hq_action SET queue_ready = 1 WHERE id = ?').run(queued.id);
    const refused = envelope({
      kind: 'message',
      threadId,
      input: { kind: 'text', text: 'Reject this input once' },
    });
    await writeFixtureControl(fixture.root, 'control.json', {
      rejectTurnActionId: `${refused.id}:turn`,
      threadStatuses: { [nativeId]: { type: 'idle' } },
      threadTurns: { [nativeId]: [{ id: priorTurn, status: 'interrupted' }] },
    });
    await submit(refused);
    await expect.poll(async () => (await receipt(refused.id))?.delivery).toBe('failed');
    const failedReceipt = await receipt(refused.id);
    expect(failedReceipt).toMatchObject({
      failure: 'agent-unavailable',
      nativeTurnId: null,
      completion: null,
    });
    expect(await thread(threadId)).toMatchObject({
      nativeId,
      ownership: 'uncertain',
      state: 'unknown',
      activeTurnId: null,
    });
    expect(await thread(unrelated.threadId)).toMatchObject({ ownership: 'managed', state: 'idle' });
    expect(
      database
        .prepare('SELECT pending_action_id, last_turn_id FROM agent_hq_thread WHERE id = ?')
        .get(threadId),
    ).toEqual({ pending_action_id: null, last_turn_id: priorTurn });
    const queueState = database.prepare(
      'SELECT queue_ready, related_action_id FROM agent_hq_action WHERE id = ?',
    );
    expect(queueState.get(queued.id)).toEqual({ queue_ready: 0, related_action_id: null });
    expect((await nativeCalls()).filter(({ method }) => method === 'thread/resume')).toStrictEqual(
      [],
    );

    const recovery = envelope({
      kind: 'thread-recover',
      threadId,
      recovery: { kind: 'resume' },
      operatorConfirmation: 'Reconnect this known conversation',
    });
    await submit(recovery);
    await expect.poll(async () => (await receipt(recovery.id))?.delivery).toBe('acknowledged');
    expect(await thread(threadId)).toMatchObject({ nativeId, ownership: 'managed' });
    expect(await receipt(refused.id)).toStrictEqual(failedReceipt);
    expect(await receipt(earlier.id)).toStrictEqual(earlierReceipt);
    expect(await receipt(queued.id)).toMatchObject({ delivery: 'queued', queuedInput });
    expect(queueState.get(queued.id)).toEqual({ queue_ready: 0, related_action_id: recovery.id });
    expect(await turnRequests()).toStrictEqual([
      { clientUserMessageId: `${earlier.id}:turn` },
      { clientUserMessageId: `${refused.id}:turn` },
    ]);
  });
});

test('a Codex send interrupted by transport loss stays fenced until its exact late rejection', async () => {
  await withClaudeRuntime(async (fixture) => {
    const { createThread, envelope, nativeCalls, receipt, submit, thread, turnRequests } =
      await actionsOf(fixture);
    const { threadId } = await createThread('unconfirmed-send');
    const nativeId = (await thread(threadId))!.nativeId!;
    const message = envelope({
      kind: 'message',
      threadId,
      input: { kind: 'text', text: 'Input with an unconfirmed result' },
    });
    const savedTurns = {
      threadTurns: { [nativeId]: [] },
      threadStatuses: { [nativeId]: { type: 'idle' } },
    };
    await writeFixtureControl(fixture.root, 'control.json', {
      ...savedTurns,
      disconnectTurnActionId: `${message.id}:turn`,
    });
    await submit(message);
    await expect.poll(async () => (await receipt(message.id))?.delivery).toBe('uncertain');
    using database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
    const slot = database.prepare('SELECT pending_action_id FROM agent_hq_thread WHERE id = ?');
    expect(slot.get(threadId)?.pending_action_id).toBe(message.id);
    const recovery = envelope({
      kind: 'thread-recover',
      threadId,
      recovery: { kind: 'resume' },
      operatorConfirmation: 'Recover without repeating input',
    });
    const rejectLate = async (phase: 'name' | 'turn') => {
      await writeFixtureControl(fixture.root, 'control.json', {
        ...savedTurns,
        emitOnce: true,
        emitRequests: [
          {
            id: `${message.id}:${phase}`,
            error: { code: -32602, message: 'Synthetic delayed input rejection' },
          },
        ],
      });
      expect(await fixture.runtime.request({ kind: 'usage', provider: 'codex' })).toMatchObject({
        kind: 'usage',
      });
    };
    await rejectLate('name');
    expect(await receipt(message.id)).toMatchObject({ phase: 'turn', delivery: 'uncertain' });
    expect(slot.get(threadId)?.pending_action_id).toBe(message.id);
    expect(await submit(recovery)).toMatchObject({
      phase: null,
      delivery: 'failed',
      failure: 'state-conflict',
    });
    expect((await nativeCalls()).filter(({ method }) => method === 'thread/resume')).toStrictEqual(
      [],
    );
    await rejectLate('turn');
    await expect.poll(async () => (await receipt(message.id))?.delivery).toBe('failed');
    expect(await receipt(message.id)).toMatchObject({
      phase: 'turn',
      failure: 'agent-unavailable',
      nativeTurnId: null,
      completion: null,
    });
    expect(slot.get(threadId)?.pending_action_id).toBeNull();
    expect(await thread(threadId)).toMatchObject({
      nativeId,
      ownership: 'uncertain',
      state: 'unknown',
    });
    const retry = envelope(recovery.command);
    await submit(retry);
    await expect.poll(async () => (await receipt(retry.id))?.delivery).toBe('acknowledged');
    expect(await turnRequests()).toStrictEqual([{ clientUserMessageId: `${message.id}:turn` }]);
  });
});

test('a create records its create phase, then continues in its name phase once the session exists', async () => {
  await withClaudeRuntime(async (fixture) => {
    const { receipt, thread, storedPhase, createThread } = await actionsOf(fixture);
    const { action, admitted, threadId } = await createThread('phase-create');
    // admission records the phase the dispatch takes first
    expect(admitted).toMatchObject({ phase: 'create' });
    // the created session's naming is the action's next phase, which completes it
    expect(await receipt(action.id)).toMatchObject({
      phase: 'name',
      delivery: 'acknowledged',
    });
    expect(storedPhase(action.id)).toBe('name');
    expect(await thread(threadId)).toMatchObject({ name: 'phase-create', state: 'idle' });
  });
});

test('a rejected Codex resume remains recoverable in the same runtime without replaying input', async () => {
  await withClaudeRuntime(async (fixture) => {
    const { envelope, submit, receipt, thread, turnRequests, createThread } =
      await actionsOf(fixture);
    const { threadId } = await createThread('rejected-resume');
    const nativeId = (await thread(threadId))!.nativeId!;
    const control = { unsubscribeState: 'idle', threadTurns: { [nativeId]: [] } };
    await writeFixtureControl(fixture.root, 'control.json', control);
    const close = envelope({ kind: 'thread-close', threadId });
    await submit(close);
    await expect.poll(async () => (await receipt(close.id))?.delivery).toBe('acknowledged');
    expect(await thread(threadId)).toMatchObject({ state: 'inactive' });

    // another native observer keeps it loaded, so applying resume settings is refused
    const resume = envelope({
      kind: 'thread-resume',
      threadId,
      operatorConfirmation: 'Resume the existing conversation',
      settings: { model: 'model-0000', effort: 'native-effort', fast: false },
    });
    await submit(resume);
    await expect.poll(async () => (await receipt(resume.id))?.delivery).toBe('failed');
    expect(await receipt(resume.id)).toMatchObject({ failure: 'agent-unavailable' });
    expect(await thread(threadId)).toMatchObject({
      nativeId,
      ownership: 'uncertain',
      state: 'unknown',
      activeTurnId: null,
    });

    // a refused recovery must also release its own failed slot for an explicit later recovery
    await writeFixtureControl(fixture.root, 'control.json', { ...control, rejectResume: true });
    const refused = envelope({
      kind: 'thread-recover',
      threadId,
      recovery: { kind: 'resume' },
      operatorConfirmation: 'Recover only this known conversation',
    });
    await submit(refused);
    await expect.poll(async () => (await receipt(refused.id))?.delivery).toBe('failed');
    expect(await receipt(refused.id)).toMatchObject({ failure: 'agent-unavailable' });
    expect(await thread(threadId)).toMatchObject({ nativeId, ownership: 'uncertain' });

    await writeFixtureControl(fixture.root, 'control.json', control);
    const recovery = envelope({
      kind: 'thread-recover',
      threadId,
      recovery: { kind: 'resume' },
      operatorConfirmation: 'Recover only this known conversation',
    });
    await submit(recovery);
    await expect.poll(async () => (await receipt(recovery.id))?.delivery).toBe('acknowledged');
    expect(await thread(threadId)).toMatchObject({ nativeId, ownership: 'managed', state: 'idle' });
    expect(await turnRequests()).toStrictEqual([]);
    expect(await submit(resume)).toMatchObject({ delivery: 'failed' });
    expect(await thread(threadId)).toMatchObject({ ownership: 'managed', state: 'idle' });

    const message = envelope({
      kind: 'message',
      threadId,
      input: { kind: 'text', text: 'A new explicit message after recovery' },
    });
    await submit(message);
    await expect.poll(async () => (await receipt(message.id))?.completion).toBe('completed');
    expect(await turnRequests()).toStrictEqual([{ clientUserMessageId: `${message.id}:turn` }]);
  });
});

test('an unconfirmed Codex resume remains fenced instead of becoming retryable', async () => {
  await withClaudeRuntime(async (fixture) => {
    const { envelope, submit, receipt, thread, createThread } = await actionsOf(fixture);
    const { threadId } = await createThread('unconfirmed-resume');
    const close = envelope({ kind: 'thread-close', threadId });
    await submit(close);
    await expect.poll(async () => (await receipt(close.id))?.delivery).toBe('acknowledged');
    await writeFixtureControl(fixture.root, 'control.json', { malformedResume: true });
    const resume = envelope({
      kind: 'thread-resume',
      threadId,
      operatorConfirmation: 'Resume the existing conversation',
    });
    await submit(resume);
    await expect.poll(async () => (await receipt(resume.id))?.delivery).toBe('uncertain');
    expect(await thread(threadId)).toMatchObject({ ownership: 'uncertain', state: 'unknown' });
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      expect(
        database.prepare('SELECT pending_action_id FROM agent_hq_thread WHERE id = ?').get(threadId)
          ?.pending_action_id,
      ).toBe(resume.id);
    } finally {
      database.close();
    }
    const recovery = envelope({
      kind: 'thread-recover',
      threadId,
      recovery: { kind: 'resume' },
      operatorConfirmation: 'Do not repeat an unconfirmed native resume',
    });
    await expect(submit(recovery)).rejects.toThrow();
    expect(await receipt(recovery.id)).toBeNull();
    expect(await receipt(resume.id)).toMatchObject({ delivery: 'uncertain' });
  });
});

test("a message records its turn phase, and Codex receives the turn's input under the action and that phase", async () => {
  await withClaudeRuntime(async (fixture) => {
    const { envelope, submit, receipt, storedPhase, turnRequests, createThread } =
      await actionsOf(fixture);
    const { threadId } = await createThread('phase-turn');
    const message = envelope({
      kind: 'message',
      threadId,
      input: { kind: 'text', text: 'Summarize the phase column' },
    });
    expect(await submit(message)).toMatchObject({ phase: 'turn' });
    await expect.poll(async () => (await receipt(message.id))?.completion).toBe('completed');
    expect(storedPhase(message.id)).toBe('turn');
    expect(await turnRequests()).toStrictEqual([{ clientUserMessageId: `${message.id}:turn` }]);
  });
});

test('an interrupt records its interrupt phase and stops the running turn it names', async () => {
  await withClaudeRuntime(async (fixture) => {
    const { envelope, submit, receipt, thread, storedPhase, createThread } =
      await actionsOf(fixture);
    const { threadId } = await createThread('phase-interrupt');
    await writeFixtureControl(fixture.root, 'control.json', { holdTurn: true });
    await submit(
      envelope({ kind: 'message', threadId, input: { kind: 'text', text: 'Run until stopped' } }),
    );
    await expect.poll(async () => (await thread(threadId))?.state).toBe('running');
    const activeTurnId = (await thread(threadId))!.activeTurnId!;
    const interrupt = envelope({ kind: 'interrupt', threadId, expectedTurnId: activeTurnId });
    expect(await submit(interrupt)).toMatchObject({ phase: 'interrupt' });
    await expect.poll(async () => (await receipt(interrupt.id))?.delivery).toBe('acknowledged');
    expect(storedPhase(interrupt.id)).toBe('interrupt');
    await expect.poll(async () => (await thread(threadId))?.state).toBe('interrupted');
  });
});

test('a repeated action never sends its phase again, and the ledger refuses a second record of it or an unknown phase', async () => {
  await withClaudeRuntime(async (fixture) => {
    const { envelope, submit, receipt, turnRequests, createThread } = await actionsOf(fixture);
    const { threadId } = await createThread('phase-duplicate');
    const message = envelope({
      kind: 'message',
      threadId,
      input: { kind: 'text', text: 'Send this once' },
    });
    await submit(message);
    await expect.poll(async () => (await receipt(message.id))?.completion).toBe('completed');
    // the same action again returns its receipt without a second native turn
    expect(await submit(message)).toMatchObject({
      id: message.id,
      phase: 'turn',
      delivery: 'acknowledged',
    });
    expect(await turnRequests()).toStrictEqual([{ clientUserMessageId: `${message.id}:turn` }]);
    const database = new DatabaseSync(join(fixture.stateRoot, 'hq.sqlite'), { timeout: 5000 });
    try {
      // an action, its runtime and its phase name exactly one record
      expect(() =>
        database
          .prepare(
            "INSERT INTO agent_hq_action (id, digest, requested_runtime_epoch, runtime_epoch, kind, phase, delivery, created_at, updated_at) SELECT id, digest, requested_runtime_epoch, runtime_epoch, kind, phase, 'submitted', 0, 0 FROM agent_hq_action WHERE id = ?",
          )
          .run(message.id),
      ).toThrow('UNIQUE constraint failed: agent_hq_action.id');
      expect(() =>
        database
          .prepare("UPDATE agent_hq_action SET phase = 'rewind' WHERE id = ?")
          .run(message.id),
      ).toThrow('CHECK constraint failed');
    } finally {
      database.close();
    }
    expect(await receipt(message.id)).toMatchObject({ phase: 'turn', delivery: 'acknowledged' });
  });
});
