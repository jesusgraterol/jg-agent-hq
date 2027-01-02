// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expectToRejectCode } from 'jg-exception/testing';
import { createAgentHq } from 'jg-agent-hq';
import { HqResponseSchema, type IHqRequestInput, type IHqResponseOf } from 'jg-agent-hq/contracts';
import { expect, onTestFinished, test, vi } from 'vitest';

import { claudeRecord, withClaudeRuntime } from '../../../../scripts/test-support/index.js';
import { createStatements } from '../../../store/utilities.js';

import { ClaudeHistoryModel } from './history.model.js';

test('compacted history reads on past the compaction, without native API diagnostics, and keeps resume eligibility', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request, runtime }) => {
    const nativeId = randomUUID();
    const first = claudeRecord(workspaceRoot, nativeId, { text: 'Before compaction' });
    const boundary = {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: randomUUID(),
      parentUuid: null,
      logicalParentUuid: first.uuid,
      sessionId: nativeId,
      cwd: workspaceRoot,
      timestamp: '2026-10-22T00:00:00.000Z',
      isMeta: true,
    };
    const summary = {
      ...claudeRecord(workspaceRoot, nativeId, {
        parentUuid: boundary.uuid,
        text: 'Native compacted summary',
      }),
      isCompactSummary: true,
    };
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: summary.uuid,
      text: 'After compaction',
    });
    await writeFile(
      transcript(nativeId),
      [
        first,
        {
          type: 'api-request-blob',
          sessionId: nativeId,
          hash: 'native-diagnostic',
          message: { role: 'user', content: 'PRIVATE API DIAGNOSTIC' },
        },
        boundary,
        summary,
        answer,
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    // the boundary starts a new chain with no parent, and names the record it follows instead
    expect(
      items.kind === 'items' &&
        items.result.data.map((item) => [item.nativeId, item.kind, item.text, item.turnId]),
    ).toStrictEqual([
      [answer.uuid, 'agent-message', 'After compaction', first.uuid],
      [summary.uuid, 'notice', 'Native compacted summary', first.uuid],
      [first.uuid, 'user-message', 'Before compaction', first.uuid],
    ]);
    expect(JSON.stringify(items)).not.toContain('PRIVATE API DIAGNOSTIC');
    const status = await runtime.request({ kind: 'status' });
    if (status.kind !== 'status') throw new Error('Missing status');
    const id = randomUUID();
    await request({
      kind: 'action',
      action: {
        id,
        runtimeEpoch: status.result.runtimeEpoch,
        command: {
          kind: 'thread-adopt',
          provider: 'claude',
          nativeId,
          workspaceRoot,
          name: 'compacted-session',
          operatorConfirmation: 'Other controllers are closed.',
        },
      },
    });
    await expect
      .poll(() => request({ kind: 'receipt', actionId: id }))
      .toMatchObject({ kind: 'receipt', result: { delivery: 'acknowledged' } });
  });
});

// a compaction's boundary and the summary after it, as Claude Code 2.1.317 writes them
const compaction = (
  workspaceRoot: string,
  nativeId: string,
  logicalParentUuid: string,
  text: string,
) => {
  const boundary = {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: randomUUID(),
    parentUuid: null,
    logicalParentUuid,
    sessionId: nativeId,
    cwd: workspaceRoot,
    timestamp: '2026-11-03T11:25:00.000Z',
    isMeta: false,
  };
  const attachment = {
    type: 'attachment',
    uuid: randomUUID(),
    parentUuid: boundary.uuid,
    sessionId: nativeId,
    cwd: workspaceRoot,
    timestamp: '2026-11-03T11:25:01.000Z',
    attachment: { type: 'plan_mode_exit' },
  };
  const summary = {
    ...claudeRecord(workspaceRoot, nativeId, { parentUuid: attachment.uuid, text }),
    isCompactSummary: true,
  };
  return { boundary, attachment, summary };
};
const toLines = (records: object[]) => records.map((row) => JSON.stringify(row)).join('\n') + '\n';

test.each([
  ['text', 10],
  ['text', 11],
  ['files', 10],
  ['files', 11],
] as const)(
  'queued-command %s input keeps its source identity and running turn after projection %d',
  async (mode, oldVersion) => {
    await withClaudeRuntime(async ({ workspaceRoot, transcript, request, runtime, stateRoot }) => {
      const nativeId = randomUUID();
      const sourceUuid = randomUUID().toUpperCase();
      const text = 'Also inspect the attached example.';
      const first = claudeRecord(workspaceRoot, nativeId, { text: 'Keep working' });
      const content =
        mode === 'text'
          ? text
          : [
              { type: 'text', text },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0l0AAAAASUVORK5CYII=',
                },
              },
              { type: 'text', text: 'File /native-probe/notes.txt:\nSeparate attachment text' },
            ];
      const queued = {
        ...claudeRecord(workspaceRoot, nativeId, { parentUuid: first.uuid }),
        type: 'attachment',
        message: undefined,
        attachment: {
          type: 'queued_command',
          prompt: content,
          source_uuid: sourceUuid,
          delivery_id: randomUUID(),
          commandMode: 'prompt',
          hostsOwnTurn: true,
        },
      };
      const answer = claudeRecord(workspaceRoot, nativeId, {
        type: 'assistant',
        parentUuid: queued.uuid,
        text: 'Continuing with the steer',
      });
      await writeFile(transcript(nativeId), toLines([first, queued, answer]));
      const target = { provider: 'claude' as const, workspaceRoot, nativeId };
      const read = await request({ kind: 'items', ...target });
      expect(read.result.data.map((item) => [item.nativeId, item.kind, item.turnId])).toStrictEqual(
        [
          [answer.uuid, 'agent-message', first.uuid],
          [queued.uuid, 'user-message', first.uuid],
          [first.uuid, 'user-message', first.uuid],
        ],
      );
      const item = read.result.data[1]!;
      expect(item.provenance).toStrictEqual({
        origin: 'unknown',
        source: 'unknown',
        nativeInputId: sourceUuid,
        nativeInputSha256: createHash('sha256').update(text).digest('hex'),
        actionId: null,
        contentBoundary: 'untrusted',
        grantsAuthority: false,
      });
      const detail = await request({
        kind: 'item-detail',
        ...target,
        turnId: first.uuid,
        nativeItemId: queued.uuid,
      });
      expect(detail.result?.item).toStrictEqual(item);
      const evidence = await request({
        kind: 'session-evidence',
        ...target,
        kinds: ['user-message'],
      });
      expect(evidence.result.data[0]!.provenance).toStrictEqual(item.provenance);
      const firstPage = (await request({ kind: 'items', ...target, limit: 1 })).result;
      const secondPage = (
        await request({ kind: 'items', ...target, limit: 1, cursor: firstPage.nextCursor! })
      ).result;
      expect(secondPage.data).toStrictEqual([item]);
      if (mode === 'files') {
        const image = (
          await request({
            kind: 'item-image',
            ...target,
            turnId: first.uuid,
            nativeItemId: queued.uuid,
            index: 0,
          })
        ).result;
        expect(image).toStrictEqual({
          mediaType: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0l0AAAAASUVORK5CYII=',
        });
      }
      await runtime.close();
      const database = new DatabaseSync(join(stateRoot, 'hq.sqlite'));
      try {
        database
          .prepare(
            "UPDATE agent_hq_claude_file SET identity = ? || substr(identity, instr(identity, ':')) WHERE native_id = ?",
          )
          .run(String(oldVersion), nativeId);
        database
          .prepare('DELETE FROM agent_hq_claude_entry WHERE native_id = ? AND uuid = ?')
          .run(nativeId, queued.uuid);
      } finally {
        database.close();
      }
      const replacement = await createAgentHq({ stateRoot, allowedRoots: [workspaceRoot] });
      try {
        const rebuilt = (await replacement.request({ kind: 'items', ...target })).result;
        expect(rebuilt.data).toStrictEqual(read.result.data);
      } finally {
        await replacement.close();
      }
    });
  },
);

test('Claude command markup and plain text preserve the same native invocation and fingerprint', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const text = '/review   first line\n    last line\n';
    const plain = claudeRecord(workspaceRoot, nativeId, { text });
    const command = claudeRecord(workspaceRoot, nativeId, {
      parentUuid: plain.uuid,
      text: '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>  first line\n    last line\n</command-args>',
    });
    await writeFile(transcript(nativeId), toLines([plain, command]));
    const { result } = await request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot,
      nativeId,
    });
    const nativeInputSha256 = createHash('sha256').update(text).digest('hex');
    expect(result.data).toHaveLength(2);
    for (const item of result.data)
      expect(item).toMatchObject({
        kind: 'user-message',
        text,
        provenance: {
          nativeInputId: item.nativeId,
          nativeInputSha256,
          actionId: null,
          grantsAuthority: false,
        },
      });
  });
});

test.each([
  '<bash-input>echo quoted</bash-input>',
  '<command-message>quoted</command-message><command-name>/quoted</command-name>',
  '<task-notification>quoted</task-notification>',
])('a queued prompt keeps command-looking text and its original fingerprint: %s', async (text) => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID(),
      sourceUuid = randomUUID();
    const first = claudeRecord(workspaceRoot, nativeId);
    const queued = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: first.uuid }),
      type: 'attachment',
      message: undefined,
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        source_uuid: sourceUuid,
        prompt: text,
      },
    };
    await writeFile(transcript(nativeId), toLines([first, queued]));
    const target = { provider: 'claude' as const, workspaceRoot, nativeId };
    const item = (await request({ kind: 'items', ...target })).result.data[0]!;
    expect(item).toMatchObject({
      kind: 'user-message',
      nativeType: 'user',
      nativeId: queued.uuid,
      turnId: first.uuid,
      text,
      provenance: {
        nativeInputId: sourceUuid,
        nativeInputSha256: createHash('sha256').update(text).digest('hex'),
        origin: 'unknown',
        grantsAuthority: false,
      },
    });
    const detail = (
      await request({
        kind: 'item-detail',
        ...target,
        turnId: first.uuid,
        nativeItemId: queued.uuid,
      })
    ).result!;
    expect(detail.command).toBeNull();
    expect(detail.tool).toBeNull();
  });
});

test.each([
  'missing source',
  'invalid source',
  'empty prompt',
  'first image',
  'empty text',
  'invalid graph',
  'missing mode',
  'invalid mode',
])('malformed queued prompt fails closed: %s', async (scenario) => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const first = claudeRecord(workspaceRoot, nativeId);
    const attachment = {
      type: 'queued_command',
      commandMode:
        scenario === 'missing mode' ? undefined : scenario === 'invalid mode' ? 42 : 'prompt',
      source_uuid:
        scenario === 'missing source'
          ? undefined
          : scenario === 'invalid source'
            ? 'invalid'
            : randomUUID(),
      prompt:
        scenario === 'empty prompt'
          ? []
          : scenario === 'first image'
            ? [{ type: 'image' }, { type: 'text', text: 'Later text' }]
            : scenario === 'empty text'
              ? [{ type: 'text', text: '' }]
              : 'Exact steer',
    };
    const queued = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: first.uuid }),
      type: 'attachment',
      uuid: scenario === 'invalid graph' ? 'invalid' : randomUUID(),
      message: undefined,
      attachment,
    };
    await writeFile(transcript(nativeId), toLines([first, queued]));
    await expectToRejectCode(
      request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }),
      'JG_AGENT_HQ_CLIENT_AGENT_UNAVAILABLE',
    );
  });
});

test('a hidden meta attachment is not validated as a queued operator input', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const first = claudeRecord(workspaceRoot, nativeId);
    const hidden = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: first.uuid }),
      type: 'attachment',
      message: undefined,
      isMeta: true,
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        source_uuid: 'internal-metadata',
        prompt: [],
      },
    };
    await writeFile(transcript(nativeId), toLines([first, hidden]));
    const page = (await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }))
      .result;
    expect(page.data.map((item) => item.nativeId)).toStrictEqual([first.uuid]);
  });
});

test("a chat Claude Code moved into a new session reads from its summary, though its compaction names a record of the old session's transcript", async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    // the record before the compaction is the old session's, in another transcript
    const { boundary, attachment, summary } = compaction(
      workspaceRoot,
      nativeId,
      randomUUID(),
      'This session is being continued from a previous conversation.',
    );
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: summary.uuid,
      text: 'Continuing the cleanup',
    });
    await writeFile(transcript(nativeId), toLines([boundary, attachment, summary, answer]));
    const thread = await request({ kind: 'thread', provider: 'claude', workspaceRoot, nativeId });
    expect(thread.kind === 'thread' && thread.result.historyState).toBe('available');
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      items.kind === 'items' &&
        items.result.data.map((item) => [item.nativeId, item.kind, item.turnId]),
    ).toStrictEqual([
      [answer.uuid, 'agent-message', boundary.uuid],
      [summary.uuid, 'notice', boundary.uuid],
    ]);
  });
});

test('a compaction whose boundary names a record written after it reads from the boundary on, without looping', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'Before compaction' });
    const before = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: prompt.uuid,
      text: 'Answered before compaction',
    });
    // Claude Code named, as the record before the boundary, a prompt that follows the summary
    const later = randomUUID();
    const { boundary, attachment, summary } = compaction(
      workspaceRoot,
      nativeId,
      later,
      'This session is being continued from a previous conversation.',
    );
    const resumed = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: summary.uuid,
      text: 'Resumed after compaction',
    });
    const next = claudeRecord(workspaceRoot, nativeId, {
      uuid: later,
      parentUuid: resumed.uuid,
      text: 'The next prompt',
    });
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: next.uuid,
      text: 'The next answer',
    });
    await writeFile(
      transcript(nativeId),
      toLines([prompt, before, boundary, attachment, summary, resumed, next, answer]),
    );
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      items.kind === 'items' &&
        items.result.data.map((item) => [item.nativeId, item.kind, item.turnId]),
    ).toStrictEqual([
      [answer.uuid, 'agent-message', next.uuid],
      [next.uuid, 'user-message', next.uuid],
      [resumed.uuid, 'agent-message', boundary.uuid],
      [summary.uuid, 'notice', boundary.uuid],
    ]);
  });
});

test('empty discovery and byte-limited indexing/pages return honest boundaries', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const empty = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
    });
    expect(empty.kind === 'threads' && empty.result).toStrictEqual({
      data: [],
      nextCursor: null,
      unavailable: [],
    });
    const nativeId = randomUUID();
    let parentUuid: string | null = null;
    const records = [];
    for (let index = 0; index < 6; index += 1) {
      const record = claudeRecord(workspaceRoot, nativeId, {
        parentUuid,
        text: 'a'.repeat(900_000),
      });
      records.push(record);
      parentUuid = record.uuid;
    }
    await writeFile(
      transcript(nativeId),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const first = await request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      limit: 128,
    });
    if (first.kind !== 'items') throw new Error('wrong response');
    // the page byte budget holds four of the six newest records
    expect(first.result.data.map((item) => item.nativeId)).toStrictEqual(
      records
        .slice(2)
        .reverse()
        .map((record) => record.uuid),
    );
    const last = await request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      limit: 128,
      cursor: first.result.nextCursor!,
    });
    expect(last.kind === 'items' && last.result.data.map((item) => item.nativeId)).toStrictEqual(
      records
        .slice(0, 2)
        .reverse()
        .map((record) => record.uuid),
    );
    expect(last.kind === 'items' && last.result.nextCursor).toBeNull();
  });
});

test.each(['another session', 'an excluded folder'])(
  'native API metadata from %s cannot bypass history boundaries',
  async (scenario) => {
    await withClaudeRuntime(async ({ workspaceRoot, root, transcript, request }) => {
      const nativeId = randomUUID();
      const first = claudeRecord(workspaceRoot, nativeId);
      const metadata = {
        type: 'api-request-blob',
        sessionId: scenario === 'another session' ? randomUUID() : nativeId,
        cwd: scenario === 'an excluded folder' ? join(root, '_backup', 'work') : workspaceRoot,
        message: { role: 'user', content: 'Diagnostic' },
      };
      await writeFile(
        transcript(nativeId),
        [first, metadata].map((row) => JSON.stringify(row)).join('\n') + '\n',
      );
      await expect(
        request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }),
      ).rejects.toThrow('Coding agent is unavailable');
    });
  },
);

test('native files are paged by chain position with truthful unknown execution states and searchable native titles', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const first = claudeRecord(workspaceRoot, nativeId, { text: 'first question' });
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: first.uuid,
      text: 'first answer',
    });
    const second = claudeRecord(workspaceRoot, nativeId, {
      parentUuid: answer.uuid,
      text: 'second question',
    });
    const last = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: second.uuid,
      text: 'second answer',
    });
    await writeFile(
      transcript(nativeId),
      [
        ...[first, answer, second, last],
        { type: 'custom-title', sessionId: nativeId, customTitle: 'Review cache' },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    const threads = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
      search: 'cache',
    });
    expect(
      threads.kind === 'threads' &&
        threads.result.data.map((thread) => [
          thread.nativeId,
          thread.name,
          thread.nativeState,
          thread.historyState,
        ]),
    ).toStrictEqual([[nativeId, 'Review cache', 'unknown', 'available']]);
    const initial = await request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      limit: 2,
    });
    if (initial.kind !== 'items') throw new Error('wrong response');
    expect(initial.result.data.map((item) => item.text)).toStrictEqual([
      'second answer',
      'second question',
    ]);
    expect(initial.result.nextCursor).not.toBeNull();
    const final = HqResponseSchema.parse(
      await request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
        limit: 2,
        cursor: initial.result.nextCursor!,
      }),
    );
    if (final.kind !== 'items') throw new Error('wrong response');
    expect(final.result.data.map((item) => item.text)).toStrictEqual([
      'first answer',
      'first question',
    ]);
    expect(final.result.nextCursor).toBeNull();
    const selected = await request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      turnId: second.uuid,
    });
    expect(
      selected.kind === 'items' && selected.result.data.map((item) => item.nativeId),
    ).toStrictEqual([last.uuid, second.uuid]);
    await appendFile(
      transcript(nativeId),
      JSON.stringify({ type: 'custom-title', sessionId: nativeId, customTitle: 'Updated title' }) +
        '\n',
    );
    const renamed = await request({ kind: 'thread', provider: 'claude', workspaceRoot, nativeId });
    expect(renamed.kind === 'thread' && renamed.result.name).toBe('Updated title');
    expect(renamed.kind === 'thread' && renamed.result.updatedAt).toBe(
      Math.trunc((await stat(transcript(nativeId))).mtimeMs),
    );
    await expect(
      request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
        turnId: first.uuid,
        limit: 2,
        cursor: initial.result.nextCursor!,
      }),
    ).rejects.toThrow('Request is invalid');
  });
});

test('sessions list by last activity, newest first, and their cursor continues in that order', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    // the session started first was the last one active
    const [earlier, later] = [randomUUID(), randomUUID()];
    const started = { [earlier]: '2026-10-19T10:00:00.000Z', [later]: '2026-10-19T12:00:00.000Z' };
    const active = { [earlier]: '2026-10-21T09:00:00.000Z', [later]: '2026-10-20T09:00:00.000Z' };
    for (const nativeId of [earlier, later]) {
      await writeFile(
        transcript(nativeId),
        `${JSON.stringify(claudeRecord(workspaceRoot, nativeId, { timestamp: started[nativeId] }))}\n`,
      );
      const at = new Date(active[nativeId]!);
      await utimes(transcript(nativeId), at, at);
    }
    const first = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
      limit: 1,
    });
    if (first.kind !== 'threads') throw new Error('wrong response');
    expect(first.result.data.map((thread) => [thread.nativeId, thread.updatedAt])).toStrictEqual([
      [earlier, Date.parse(active[earlier]!)],
    ]);
    const next = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
      limit: 1,
      cursor: first.result.nextCursor!,
    });
    if (next.kind !== 'threads') throw new Error('wrong response');
    expect(next.result.data.map((thread) => thread.nativeId)).toStrictEqual([later]);
    expect(next.result.nextCursor).toBeNull();
    // a thread cursor continues only its own list: not another search, an item page or a tampered copy
    const cursor = first.result.nextCursor!;
    for (const command of [
      {
        kind: 'threads',
        providers: ['claude'],
        workspaceRoots: [workspaceRoot],
        limit: 1,
        search: 'other',
        cursor,
      },
      { kind: 'items', provider: 'claude', workspaceRoot, nativeId: earlier, limit: 1, cursor },
      {
        kind: 'threads',
        providers: ['claude'],
        workspaceRoots: [workspaceRoot],
        limit: 1,
        cursor: `${cursor.slice(0, 8)}${cursor[8] === 'A' ? 'B' : 'A'}${cursor.slice(9)}`,
      },
    ] satisfies IHqRequestInput[])
      await expect(request(command)).rejects.toThrow('Request is invalid');
  });
});

test('sessions last active at the same moment continue by native ID, each listed once', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const [first, second, earlier] = [randomUUID(), randomUUID(), randomUUID()];
    const active = {
      [first]: '2026-10-21T09:00:00.000Z',
      [second]: '2026-10-21T09:00:00.000Z',
      [earlier]: '2026-10-20T09:00:00.000Z',
    };
    for (const nativeId of [first, second, earlier]) {
      await writeFile(
        transcript(nativeId),
        `${JSON.stringify(claudeRecord(workspaceRoot, nativeId))}\n`,
      );
      const at = new Date(active[nativeId]!);
      await utimes(transcript(nativeId), at, at);
    }
    const listed: string[] = [];
    let cursor: string | null = null;
    for (let index = 0; index < 3; index += 1) {
      // annotated, since the cursor the loop reassigns from it shapes the command
      const page: IHqResponseOf<'threads'> = await request({
        kind: 'threads',
        providers: ['claude'],
        workspaceRoots: [workspaceRoot],
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      listed.push(...page.result.data.map((thread) => thread.nativeId));
      cursor = page.result.nextCursor;
    }
    // equal activity falls back to the native ID, newest order descending
    expect(listed).toStrictEqual([...[first, second].sort().reverse(), earlier]);
    expect(cursor).toBeNull();
  });
});

test('the thread list seeks its last-activity index instead of sorting transcripts', async () => {
  await withClaudeRuntime(async ({ stateRoot, runtime }) => {
    await runtime.close();
    const database = new DatabaseSync(join(stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      for (const after of ['', 'AND (updated_at, native_id) < (?, ?)']) {
        const plan = JSON.stringify(
          database
            .prepare(
              `EXPLAIN QUERY PLAN SELECT native_id FROM agent_hq_claude_file
              WHERE workspace_root = ? AND workspace_state = 'matching' ${after}
              AND (? IS NULL OR instr(lower(coalesce(name, '')), lower(?)) > 0)
              ORDER BY updated_at DESC, native_id DESC LIMIT ?`,
            )
            .all('/workspace', ...(after ? [100, 'native'] : []), null, null, 51),
        );
        expect(plan).toContain('agent_hq_idx_cf__workspace_root_updated_at_native_id_desc');
        expect(plan).not.toContain('TEMP B-TREE');
      }
    } finally {
      database.close();
    }
  });
});

test('incomplete tails are retained, appends advance, and changed chain revisions reject stale continuations', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const first = claudeRecord(workspaceRoot, nativeId);
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: first.uuid,
      text: 'original answer',
    });
    const next = claudeRecord(workspaceRoot, nativeId, {
      parentUuid: answer.uuid,
      text: 'appended question',
    });
    const text = JSON.stringify(next);
    await writeFile(
      transcript(nativeId),
      `${JSON.stringify(first)}\n${JSON.stringify(answer)}\n${text.slice(0, 32)}`,
    );
    const partial = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      partial.kind === 'items' && partial.result.data.map((item) => item.nativeId),
    ).toStrictEqual([answer.uuid, first.uuid]);
    await appendFile(transcript(nativeId), text.slice(32) + '\n');
    const appended = await request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      limit: 2,
    });
    if (appended.kind !== 'items') throw new Error('wrong response');
    expect(appended.result.nextCursor).not.toBeNull();
    const alternate = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: first.uuid,
      text: 'revised branch',
    });
    await appendFile(transcript(nativeId), JSON.stringify(alternate) + '\n');
    await expect(
      request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
        limit: 2,
        cursor: appended.result.nextCursor!,
      }),
    ).rejects.toThrow('Request is invalid');
    const branch = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(branch.kind === 'items' && branch.result.data.map((item) => item.text)).toStrictEqual([
      'revised branch',
      'Example native message',
    ]);
  });
});

test('parallel tool calls whose results finish out of order stay in the history, and a page cursor stays valid', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const target = { provider: 'claude', workspaceRoot, nativeId } as const;
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'Search three things' });
    const records: Record<string, unknown>[] = [prompt];
    // one response calls three tools, each block a record that follows the one before
    const calls = ['first', 'second', 'third'].map((query, index) => {
      const call = {
        ...claudeRecord(workspaceRoot, nativeId, {
          type: 'assistant',
          parentUuid: index === 0 ? prompt.uuid : (records.at(-1) as { uuid: string }).uuid,
        }),
        message: {
          id: 'msg_parallel',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: `toolu_${query}`, name: 'WebSearch', input: { query } },
          ],
        },
      };
      records.push(call);
      return call;
    });
    // Claude Code links each result to its own call, and the reply to the last result written
    const result = (index: number) => ({
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: calls[index]!.uuid }),
      sourceToolAssistantUUID: calls[index]!.uuid,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: `toolu_${['first', 'second', 'third'][index]}`,
            content: `found ${index}`,
          },
        ],
      },
    });
    const third = result(2);
    const first = result(0);
    const second = result(1);
    const write = (rows: Record<string, unknown>[]) =>
      appendFile(transcript(nativeId), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    await write([...records, third]);
    const page = await request({ kind: 'items', ...target, limit: 2 });
    if (page.kind !== 'items') throw new Error('wrong response');
    expect(page.result.data.map((item) => item.nativeId)).toStrictEqual([
      third.uuid,
      calls[2]!.uuid,
    ]);
    const reply = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: second.uuid,
      text: 'All three found',
    });
    await write([first, second, reply]);
    const items = await request({ kind: 'items', ...target });
    expect(items.kind === 'items' && items.result.data.map((item) => item.nativeId)).toStrictEqual(
      [reply, second, first, third, ...[...calls].reverse(), prompt].map((record) => record.uuid),
    );
    // the results came back without branching the chain, so the open page still reads on
    const older = await request({
      kind: 'items',
      ...target,
      limit: 2,
      cursor: page.result.nextCursor!,
    });
    expect(older.kind === 'items' && older.result.data.map((item) => item.nativeId)).toStrictEqual([
      calls[1]!.uuid,
      calls[0]!.uuid,
    ]);
    // the first call's result, now furthest from its call, still finds it and its tool's name
    const detail = await request({
      kind: 'item-detail',
      ...target,
      turnId: prompt.uuid,
      nativeItemId: first.uuid,
      blockIndex: 0,
    });
    expect(detail.kind === 'item-detail' && detail.result?.tool).toMatchObject({
      name: 'WebSearch',
      result: 'found 0',
    });
  });
});

test('reads over unchanged transcripts write nothing to SQLite, while an append and a removal are indexed', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, stateRoot, transcript, request }) => {
    const sessions = [randomUUID(), randomUUID()].map((nativeId) => {
      const question = claudeRecord(workspaceRoot, nativeId, { text: 'Unchanged question' });
      const answer = claudeRecord(workspaceRoot, nativeId, {
        type: 'assistant',
        parentUuid: question.uuid,
        text: 'Unchanged answer',
      });
      return { nativeId, question, answer };
    });
    for (const { nativeId, question, answer } of sessions)
      await writeFile(
        transcript(nativeId),
        `${JSON.stringify(question)}\n${JSON.stringify(answer)}\n`,
      );
    const listed = async () => {
      const threads = await request({
        kind: 'threads',
        providers: ['claude'],
        workspaceRoots: [workspaceRoot],
      });
      if (threads.kind !== 'threads') throw new Error('wrong response');
      return threads.result.data.map((thread) => thread.nativeId).sort();
    };
    // a discovery scan, then every read of one session, each of which inspects its transcript
    const readAll = async () => {
      expect(await listed()).toStrictEqual(sessions.map(({ nativeId }) => nativeId).sort());
      for (const { nativeId } of sessions)
        for (const kind of ['thread', 'items', 'session-evidence'] as const)
          expect(
            await request({ kind, provider: 'claude', workspaceRoot, nativeId }),
          ).toMatchObject({ kind });
    };
    await readAll();
    const database = new DatabaseSync(join(stateRoot, 'hq.sqlite'), { readOnly: true });
    try {
      // data_version changes whenever another connection commits a change to the database
      const readVersion = () => database.prepare('PRAGMA data_version').get()?.data_version;
      const indexed = readVersion();
      await readAll();
      expect(readVersion()).toBe(indexed);
      const [kept, removed] = sessions;
      const appended = claudeRecord(workspaceRoot, kept!.nativeId, {
        parentUuid: kept!.answer.uuid,
        text: 'Appended question',
      });
      await appendFile(transcript(kept!.nativeId), JSON.stringify(appended) + '\n');
      const items = await request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId: kept!.nativeId,
      });
      expect(items.kind === 'items' && items.result.data.map((item) => item.text)).toStrictEqual([
        'Appended question',
        'Unchanged answer',
        'Unchanged question',
      ]);
      expect(readVersion()).not.toBe(indexed);
      await rm(transcript(removed!.nativeId));
      expect(await listed()).toStrictEqual([kept!.nativeId]);
      expect({
        ...database
          .prepare(
            'SELECT (SELECT count(*) FROM agent_hq_claude_file WHERE native_id = ?) AS files, (SELECT count(*) FROM agent_hq_claude_entry WHERE native_id = ?) AS entries',
          )
          .get(removed!.nativeId, removed!.nativeId),
      }).toStrictEqual({ files: 0, entries: 0 });
    } finally {
      database.close();
    }
  });
});

test('hidden native records preserve turn grouping and repeated message identities replace their rendered content', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'prompt' });
    const hidden = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: prompt.uuid }),
      type: 'attachment',
      message: undefined,
    };
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: hidden.uuid,
      text: 'initial answer',
    });
    const tool = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: answer.uuid }),
      message: { role: 'user', content: [{ type: 'tool_result', content: 'command output' }] },
    };
    await writeFile(
      transcript(nativeId),
      [prompt, hidden, answer, tool].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const first = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      first.kind === 'items' &&
        first.result.data.map((item) => [item.text, item.turnId, item.kind]),
    ).toStrictEqual([
      ['', prompt.uuid, 'tool'],
      ['initial answer', prompt.uuid, 'agent-message'],
      ['prompt', prompt.uuid, 'user-message'],
    ]);
    expect(first.result.data[0]).toMatchObject({
      nativeId: tool.uuid,
      parts: [
        {
          role: 'result',
          blockIndex: 0,
          callId: null,
          preview: 'command output',
          outcome: 'succeeded',
        },
      ],
    });
    await appendFile(
      transcript(nativeId),
      JSON.stringify({ ...answer, message: { role: 'assistant', content: 'final answer' } }) + '\n',
    );
    const replaced = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      replaced.kind === 'items' && replaced.result.data.map((item) => [item.text, item.turnId]),
    ).toStrictEqual([
      ['final answer', prompt.uuid],
      ['prompt', prompt.uuid],
    ]);
  });
});

test('hidden records Claude Code writes before the records they follow keep the session and its turn', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const hidden = (parentUuid: string, type: string) => ({
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid }),
      type,
      message: undefined,
    });
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'prompt' });
    const first = hidden(prompt.uuid, 'attachment');
    const second = hidden(first.uuid, 'attachment');
    const third = hidden(second.uuid, 'system');
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: third.uuid,
      text: 'answer',
    });
    // each hidden record precedes its parent, as instructions attachments and scheduled tasks do
    await writeFile(
      transcript(nativeId),
      [prompt, third, second, first, answer].map((record) => JSON.stringify(record)).join('\n') +
        '\n',
    );
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      items.kind === 'items' && items.result.data.map((item) => [item.text, item.turnId]),
    ).toStrictEqual([
      ['answer', prompt.uuid],
      ['prompt', prompt.uuid],
    ]);
  });
});

test('a message sent while a turn ran shows in that turn as the input Claude Code names, and a queued task notification stays hidden', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const queued = (parentUuid: string, attachment: object) => ({
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid }),
      type: 'attachment',
      message: undefined,
      attachment,
    });
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'prompt' });
    const working = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: prompt.uuid,
      text: 'working',
    });
    const steerInput = randomUUID();
    // the shape Claude Code 2.1.319 writes for a message it takes in at a tool boundary
    const steer = queued(working.uuid, {
      type: 'queued_command',
      prompt: 'also check the docs',
      source_uuid: steerInput,
      delivery_id: randomUUID(),
      commandMode: 'prompt',
      hostsOwnTurn: true,
    });
    const blocksInput = randomUUID();
    const blocks = queued(steer.uuid, {
      type: 'queued_command',
      prompt: [{ type: 'text', text: 'and the tests' }],
      source_uuid: blocksInput,
      commandMode: 'prompt',
    });
    const notification = queued(blocks.uuid, {
      type: 'queued_command',
      prompt: '<task-notification>done</task-notification>',
      source_uuid: randomUUID(),
      commandMode: 'task-notification',
    });
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: notification.uuid,
      text: 'done',
    });
    await writeFile(
      transcript(nativeId),
      [prompt, working, steer, blocks, notification, answer]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      items.kind === 'items' &&
        items.result.data.map((item) => [
          item.nativeId,
          item.text,
          item.turnId,
          item.kind,
          item.nativeType,
          item.provenance.nativeInputId,
        ]),
    ).toStrictEqual([
      [answer.uuid, 'done', prompt.uuid, 'agent-message', 'assistant', null],
      [blocks.uuid, 'and the tests', prompt.uuid, 'user-message', 'user', blocksInput],
      [steer.uuid, 'also check the docs', prompt.uuid, 'user-message', 'user', steerInput],
      [working.uuid, 'working', prompt.uuid, 'agent-message', 'assistant', null],
      [prompt.uuid, 'prompt', prompt.uuid, 'user-message', 'user', prompt.uuid],
    ]);
    const detail = await request({
      kind: 'item-detail',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      turnId: prompt.uuid,
      nativeItemId: steer.uuid,
    });
    expect(
      detail.kind === 'item-detail' && [detail.result?.item.text, detail.result?.images],
    ).toStrictEqual(['also check the docs', []]);
  });
});

test('a message queued while a turn ran that Claude Code writes before its parent keeps the session and its turn, in file order', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'prompt' });
    const working = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: prompt.uuid,
      text: 'working',
    });
    const steer = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: working.uuid }),
      type: 'attachment',
      message: undefined,
      attachment: {
        type: 'queued_command',
        prompt: 'also check the docs',
        source_uuid: randomUUID(),
        commandMode: 'prompt',
      },
    };
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: steer.uuid,
      text: 'done',
    });
    await writeFile(
      transcript(nativeId),
      [prompt, steer, working, answer].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      items.kind === 'items' && items.result.data.map((item) => [item.text, item.turnId]),
    ).toStrictEqual([
      ['done', prompt.uuid],
      ['working', prompt.uuid],
      ['also check the docs', prompt.uuid],
      ['prompt', prompt.uuid],
    ]);
  });
});

test('a hidden record whose parent never appears keeps its session readable, and a message never does', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'prompt' });
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: prompt.uuid,
      text: 'answer',
    });
    const orphan = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: randomUUID() }),
      type: 'attachment',
      message: undefined,
    };
    await writeFile(
      transcript(nativeId),
      [prompt, answer, orphan].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(items.kind === 'items' && items.result.data.map((item) => item.text)).toStrictEqual([
      'answer',
      'prompt',
    ]);
    const unknownId = randomUUID();
    const reply = claudeRecord(workspaceRoot, unknownId, {
      type: 'assistant',
      parentUuid: randomUUID(),
    });
    await writeFile(
      transcript(unknownId),
      [claudeRecord(workspaceRoot, unknownId), reply].map((row) => JSON.stringify(row)).join('\n') +
        '\n',
    );
    await expect(
      request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId: unknownId }),
    ).rejects.toThrow('Coding agent is unavailable');
  });
});

test('a record over a mebibyte, such as a tool result holding images, keeps its session', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'prompt' });
    const tool = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: prompt.uuid }),
      message: { role: 'user', content: [{ type: 'tool_result', content: 'a'.repeat(4_194_304) }] },
    };
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: tool.uuid,
      text: 'answer',
    });
    await writeFile(
      transcript(nativeId),
      [prompt, tool, answer].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    // the large record fills a page of its own, past the budget either neighbor would leave
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (page.kind !== 'items') throw new Error('wrong response');
      pages.push(page.result.data.map((item) => item.kind));
      cursor = page.result.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(pages).toStrictEqual([['agent-message'], ['tool'], ['user-message']]);
    const evidence = await request({
      kind: 'session-evidence',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      kinds: ['agent-message'],
      limit: 1,
    });
    expect(evidence).toMatchObject({
      kind: 'session-evidence',
      result: { data: [{ text: 'answer' }] },
    });
  });
});

test('a 12 MiB message, such as one carrying files, reads its page, and a record over 32 MiB makes its session unavailable', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'a'.repeat(12_582_912) });
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: prompt.uuid,
      text: 'answer',
    });
    await writeFile(
      transcript(nativeId),
      [prompt, answer].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    // the large record fills a page of its own, past the budget its neighbor leaves
    const pages: unknown[][] = [];
    let cursor: string | undefined;
    do {
      const page = await request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (page.kind !== 'items') throw new Error('wrong response');
      pages.push(page.result.data.map((item) => [item.nativeId, item.kind, item.isTruncated]));
      cursor = page.result.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(pages).toStrictEqual([
      [[answer.uuid, 'agent-message', false]],
      [[prompt.uuid, 'user-message', true]],
    ]);
    const oversizedId = randomUUID();
    const oversized = claudeRecord(workspaceRoot, oversizedId, {
      text: 'a'.repeat(33_554_432),
    });
    await writeFile(transcript(oversizedId), JSON.stringify(oversized) + '\n');
    await expect(
      request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId: oversizedId }),
    ).rejects.toThrow('Coding agent is unavailable');
  });
});

// the indexed location of every entry of one session, in file order
const readEntries = (stateRoot: string, nativeId: string) => {
  const database = new DatabaseSync(join(stateRoot, 'hq.sqlite'), { readOnly: true });
  try {
    return database
      .prepare(
        'SELECT uuid, byte_offset, byte_length FROM agent_hq_claude_entry WHERE native_id = ? ORDER BY byte_offset',
      )
      .all(nativeId)
      .map((row) => ({ ...row }));
  } finally {
    database.close();
  }
};

// where each line of a transcript starts, and its length in bytes without the line end
const locate = (lines: string[]) => {
  let offset = 0;
  return lines.map((line) => {
    const location = { byte_offset: offset, byte_length: Buffer.byteLength(line) };
    offset += location.byte_length + 1;
    return location;
  });
};

test('records that end at, just past or across 64 KiB read chunks are indexed where they lie', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, stateRoot, request }) => {
    const nativeId = randomUUID();
    // a record whose line is exactly `length` bytes, padded through its text
    const sized = <T>(length: number, make: (text: string) => T): T =>
      make('x'.repeat(length - JSON.stringify(make('')).length));
    // its line end is the last byte of the first chunk
    const prompt = sized(65_535, (text) => claudeRecord(workspaceRoot, nativeId, { text }));
    // it fills the second chunk, and its line end is the first byte of the third
    const answer = sized(65_536, (text) =>
      claudeRecord(workspaceRoot, nativeId, { type: 'assistant', parentUuid: prompt.uuid, text }),
    );
    // a hidden record written before its parent, which spans the third to fifth chunks
    const questionUuid = randomUUID();
    const hidden = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: questionUuid }),
      type: 'attachment',
      message: undefined,
    };
    const questionStart = 131_073 + JSON.stringify(hidden).length + 1;
    const question = sized(270_000 - questionStart, (text) =>
      claudeRecord(workspaceRoot, nativeId, {
        uuid: questionUuid,
        parentUuid: answer.uuid,
        text,
      }),
    );
    // several records in the fifth chunk, after the one that spans into it
    const reply = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: hidden.uuid,
      text: 'reply',
    });
    const followUp = claudeRecord(workspaceRoot, nativeId, {
      parentUuid: reply.uuid,
      text: 'follow-up',
    });
    const last = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: followUp.uuid,
      text: 'last',
    });
    const records = [prompt, answer, hidden, question, reply, followUp, last];
    const lines = records.map((record) => JSON.stringify(record));
    const locations = locate(lines);
    expect(locations.slice(0, 4).map((location) => location.byte_offset)).toStrictEqual([
      0,
      65_536,
      131_073,
      questionStart,
    ]);
    expect(locations.at(-1)!.byte_offset + locations.at(-1)!.byte_length).toBeLessThan(327_680);
    await writeFile(transcript(nativeId), lines.join('\n') + '\n');
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      items.kind === 'items' && items.result.data.map((item) => [item.nativeId, item.turnId]),
    ).toStrictEqual([
      [last.uuid, followUp.uuid],
      [followUp.uuid, followUp.uuid],
      [reply.uuid, question.uuid],
      [question.uuid, question.uuid],
      [answer.uuid, prompt.uuid],
      [prompt.uuid, prompt.uuid],
    ]);
    expect(readEntries(stateRoot, nativeId)).toStrictEqual(
      records.map((record, index) => ({ uuid: record.uuid, ...locations[index] })),
    );
  });
});

test('a record unfinished at the end of one indexing call is indexed whole by the next, though larger than its budget', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, stateRoot, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'prompt' });
    const toolResult = (parentUuid: string) => ({
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid }),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', content: 'a'.repeat(24_000_000) }],
      },
    });
    // three results of about 24 MB, each larger than the 8 MiB one call indexes
    const results: ReturnType<typeof toolResult>[] = [];
    for (let index = 0; index < 3; index += 1)
      results.push(toolResult(results.at(-1)?.uuid ?? prompt.uuid));
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: results.at(-1)!.uuid,
      text: 'answer',
    });
    const records = [prompt, ...results, answer];
    const lines = records.map((record) => JSON.stringify(record));
    const locations = locate(lines);
    // the first result runs past the budget of the call that starts with the prompt
    expect(locations[1]!.byte_offset).toBeLessThan(8_388_608);
    expect(locations[1]!.byte_offset + locations[1]!.byte_length).toBeGreaterThan(8_388_608);
    expect(locations.slice(1, 4).every(({ byte_length }) => byte_length > 8_388_608)).toBe(true);
    await writeFile(transcript(nativeId), lines.join('\n') + '\n');
    // each large record fills a page of its own
    const pages: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (page.kind !== 'items') throw new Error('wrong response');
      pages.push(...page.result.data.map((item) => item.nativeId));
      cursor = page.result.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(pages).toStrictEqual(records.map((record) => record.uuid).reverse());
    expect(readEntries(stateRoot, nativeId)).toStrictEqual(
      records.map((record, index) => ({ uuid: record.uuid, ...locations[index] })),
    );
  });
});

// the new transcript bytes one store worker call indexes
const INDEXING_BUDGET_BYTES = 8_388_608;

/*
 * The worker's history model on its own SQLite database and a Claude configuration folder, both
 * removed when the test finishes, so each call's progress shows between calls.
 */
const withHistoryModel = async () => {
  const root = await mkdtemp(join(tmpdir(), 'jg-hq-indexing-'));
  const database = new DatabaseSync(join(root, 'hq.sqlite'));
  const model = new ClaudeHistoryModel(database, createStatements(database));
  onTestFinished(async () => {
    model.close();
    database.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  database.exec(await readFile(new URL('../../../store/schema.sql', import.meta.url), 'utf8'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  const workspaceRoot = join(root, 'workspace');
  const projectRoot = join(root, 'claude', 'projects', workspaceRoot.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(workspaceRoot);
  await mkdir(projectRoot, { recursive: true });
  // a chain of messages of about 64 KiB each, written as one transcript
  const writeTranscript = async (count: number) => {
    const nativeId = randomUUID();
    const records: ReturnType<typeof claudeRecord>[] = [];
    for (let index = 0; index < count; index += 1)
      records.push(
        claudeRecord(workspaceRoot, nativeId, {
          parentUuid: records.at(-1)?.uuid ?? null,
          type: index % 2 ? 'assistant' : 'user',
          text: `${index} ${'x'.repeat(65_536)}`,
        }),
      );
    await writeFile(
      join(projectRoot, `${nativeId}.jsonl`),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    return { nativeId, records };
  };
  // the transcript bytes the index holds, across every transcript
  const indexedBytes = (): number =>
    (
      database
        .prepare('SELECT coalesce(sum(byte_offset), 0) AS bytes FROM agent_hq_claude_file')
        .get() as { bytes: number }
    ).bytes;
  // reads until a call answers, recording each call's answer and the bytes it indexed
  const readIndexing = (command: Parameters<ClaudeHistoryModel['read']>[0]) => {
    const calls: { kind: string; bytes: number }[] = [];
    for (;;) {
      const before = indexedBytes();
      const result = model.read(command);
      calls.push({ kind: result.kind, bytes: indexedBytes() - before });
      if (result.kind !== 'indexing') return { calls, result };
    }
  };
  // lists the workspace's first page until a call answers, recording each call likewise
  const listIndexing = () => {
    const calls: { kind: string; bytes: number }[] = [];
    for (;;) {
      const before = indexedBytes();
      const result = model.list(workspaceRoot, { search: undefined, limit: 128, cursor: null });
      calls.push({
        kind: result === 'indexing' ? 'indexing' : 'threads',
        bytes: indexedBytes() - before,
      });
      if (result !== 'indexing') return { calls, result };
    }
  };
  // writes the records as one transcript, in order
  const writeRecords = (nativeId: string, records: object[]) =>
    writeFile(
      join(projectRoot, `${nativeId}.jsonl`),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
  return { model, workspaceRoot, writeTranscript, writeRecords, readIndexing, listIndexing };
};

test('a large transcript is indexed one budget per worker call, each earlier call reporting indexing', async () => {
  const { model, workspaceRoot, writeTranscript, readIndexing } = await withHistoryModel();
  // about 2.5 budgets of records
  const { nativeId, records } = await writeTranscript(320);
  const command = {
    kind: 'items',
    provider: 'claude',
    workspaceRoot,
    nativeId,
    limit: 128,
    textLimit: 65_536,
  } as const;
  const { calls, result } = readIndexing(command);
  expect(calls.length).toBeGreaterThanOrEqual(3);
  expect(calls.slice(0, -1).every((call) => call.kind === 'indexing')).toBe(true);
  expect(calls.at(-1)!.kind).toBe('items');
  for (const call of calls) {
    expect(call.bytes).toBeGreaterThan(0);
    expect(call.bytes).toBeLessThanOrEqual(INDEXING_BUDGET_BYTES);
  }
  // the history is complete and in order, newest first, once the last call indexed its end
  const items: [string, string, boolean][] = [];
  let page: ReturnType<ClaudeHistoryModel['read']> = result;
  for (;;) {
    if (page.kind !== 'items') throw new Error('wrong response');
    items.push(
      ...page.result.data.map((item): [string, string, boolean] => [
        item.nativeId,
        item.kind,
        item.isTruncated,
      ]),
    );
    if (page.result.nextCursor === null) break;
    page = model.read({ ...command, cursor: page.result.nextCursor });
  }
  expect(items).toStrictEqual(
    records
      .map((record): [string, string, boolean] => [
        record.uuid,
        record.type === 'user' ? 'user-message' : 'agent-message',
        true,
      ])
      .reverse(),
  );
  // a later read finds the index complete and indexes nothing
  expect(readIndexing(command).calls).toStrictEqual([{ kind: 'items', bytes: 0 }]);
});

test('a directory scan indexes its transcripts one budget per worker call before listing them', async () => {
  const { writeTranscript, listIndexing } = await withHistoryModel();
  // four transcripts of about 3 MiB, so a call's budget ends inside a transcript
  const transcripts = [];
  for (let index = 0; index < 4; index += 1) transcripts.push(await writeTranscript(48));
  const { calls, result } = listIndexing();
  expect(calls.length).toBeGreaterThanOrEqual(2);
  expect(calls.slice(0, -1).every((call) => call.kind === 'indexing')).toBe(true);
  for (const call of calls) expect(call.bytes).toBeLessThanOrEqual(INDEXING_BUDGET_BYTES);
  expect(result.data.map((thread) => thread.nativeId).sort()).toStrictEqual(
    transcripts.map((transcript) => transcript.nativeId).sort(),
  );
});

test('a hidden record and the parent that follows it across a call budget stay in one turn', async () => {
  const { workspaceRoot, writeRecords, readIndexing } = await withHistoryModel();
  const nativeId = randomUUID();
  const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'prompt' });
  // a turn of 64 KiB answers that runs up to just before the first call's budget
  const records: ReturnType<typeof claudeRecord>[] = [prompt];
  const answer = (text: string) =>
    claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: records.at(-1)!.uuid,
      text,
    });
  for (let index = 0; index < 120; index += 1) records.push(answer('x'.repeat(65_536)));
  const parentUuid = randomUUID();
  // a hidden record Claude Code writes a line before the record it follows
  const hidden = {
    ...claudeRecord(workspaceRoot, nativeId, { parentUuid }),
    type: 'attachment',
    message: undefined,
  };
  const used = records.reduce((bytes, record) => bytes + JSON.stringify(record).length + 1, 0);
  // the last answer's length puts the end of the hidden record's line 8 bytes before the budget
  const padding = INDEXING_BUDGET_BYTES - 8 - used - (JSON.stringify(hidden).length + 1);
  records.push(answer('x'.repeat(padding - JSON.stringify(answer('')).length - 1)));
  const parent = {
    ...claudeRecord(workspaceRoot, nativeId, {
      uuid: parentUuid,
      type: 'assistant',
      parentUuid: records.at(-1)!.uuid,
      text: 'the record the hidden one follows',
    }),
  };
  const reply = claudeRecord(workspaceRoot, nativeId, {
    type: 'assistant',
    parentUuid: hidden.uuid,
    text: 'reply',
  });
  const lines = [...records, hidden, parent, reply].map((record) => JSON.stringify(record));
  await writeRecords(nativeId, [...records, hidden, parent, reply]);
  // the hidden record's line, with its line end, ends 8 bytes before the budget, and its parent's
  // runs past it
  const hiddenEnd = lines.slice(0, -2).reduce((bytes, line) => bytes + line.length + 1, 0);
  expect(hiddenEnd).toBe(INDEXING_BUDGET_BYTES - 8);
  expect(hiddenEnd + lines.at(-2)!.length).toBeGreaterThan(INDEXING_BUDGET_BYTES);
  const command = {
    kind: 'items',
    provider: 'claude',
    workspaceRoot,
    nativeId,
    limit: 2,
    textLimit: 65_536,
  } as const;
  const { calls, result } = readIndexing(command);
  expect(calls.map((call) => call.kind)).toStrictEqual(['indexing', 'items']);
  if (result.kind !== 'items') throw new Error('wrong response');
  expect(result.result.data.map((item) => [item.nativeId, item.turnId])).toStrictEqual([
    [reply.uuid, prompt.uuid],
    [parent.uuid, prompt.uuid],
  ]);
});

test.each(['truncate', 'replace'])(
  'file identity(%s) -> stale continuations rejected',
  async (operation) => {
    await withClaudeRuntime(async ({ workspaceRoot, transcript, request, root }) => {
      const nativeId = randomUUID();
      const first = claudeRecord(workspaceRoot, nativeId);
      const second = claudeRecord(workspaceRoot, nativeId, {
        type: 'assistant',
        parentUuid: first.uuid,
      });
      await writeFile(
        transcript(nativeId),
        `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`,
      );
      const page = await request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
        limit: 1,
      });
      if (page.kind !== 'items') throw new Error('wrong response');
      const replacement =
        JSON.stringify(claudeRecord(workspaceRoot, nativeId, { text: 'fresh content' })) + '\n';
      if (operation === 'replace') {
        const path = join(root, 'replacement.jsonl');
        await writeFile(path, replacement);
        await rename(path, transcript(nativeId));
      } else await writeFile(transcript(nativeId), replacement);
      await expect(
        request({
          kind: 'items',
          provider: 'claude',
          workspaceRoot,
          nativeId,
          limit: 1,
          cursor: page.result.nextCursor!,
        }),
      ).rejects.toThrow('Request is invalid');
      const fresh = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
      expect(fresh.kind === 'items' && fresh.result.data.map((item) => item.text)).toStrictEqual([
        'fresh content',
      ]);
    });
  },
);

test.each([
  ['2.1.304', ['2.1.304', '2.1.304']],
  ['2.1.306', ['2.1.296', '2.1.299']],
  ['2.1.306', ['2.1.306', '2.1.306']],
  ['2.1.306', ['2.1.304', '2.1.306']],
  ['2.1.296', ['2.1.296', '2.1.309']],
  ['2.1.299', ['2.1.299', '9.0.0']],
  ['2.1.309', ['2.1.306', '2.1.309']],
  ['9.0.0', ['2.1.309', '9.0.0']],
])('compatible CLI %s reads and pages transcript labels %o', async (cliVersion, versions) => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request, control }) => {
    await control({ version: cliVersion });
    const nativeId = randomUUID();
    const question = {
      ...claudeRecord(workspaceRoot, nativeId, { text: 'qualified question' }),
      version: versions[0],
    };
    const answer = {
      ...claudeRecord(workspaceRoot, nativeId, {
        type: 'assistant',
        parentUuid: question.uuid,
        text: 'qualified answer',
      }),
      version: versions[1],
    };
    await writeFile(
      transcript(nativeId),
      [question, answer].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const threads = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
    });
    expect(
      threads.kind === 'threads' &&
        threads.result.data.map((thread) => [thread.nativeId, thread.historyState]),
    ).toStrictEqual([[nativeId, 'available']]);
    const first = await request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      limit: 1,
    });
    if (first.kind !== 'items') throw new Error('wrong response');
    expect(first.result.data.map((item) => [item.nativeId, item.text])).toStrictEqual([
      [answer.uuid, 'qualified answer'],
    ]);
    expect(first.result.nextCursor).not.toBeNull();
    const last = await request({
      kind: 'items',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      limit: 1,
      cursor: first.result.nextCursor!,
    });
    if (last.kind !== 'items') throw new Error('wrong response');
    expect(last.result.data.map((item) => [item.nativeId, item.text])).toStrictEqual([
      [question.uuid, 'qualified question'],
    ]);
    expect(last.result.nextCursor).toBeNull();
  });
});

test('history qualification refreshes a rejected projection after runtime restart', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, stateRoot, runtime, request }) => {
    const nativeId = randomUUID();
    const path = transcript(nativeId);
    await writeFile(path, JSON.stringify(claudeRecord(workspaceRoot, nativeId)) + '\n');
    const initial = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(initial.kind === 'items' && initial.result.data.length).toBe(1);
    await runtime.close();
    const identity = await stat(path);
    const prefix = (await readFile(path)).subarray(0, 256);
    const fileIdentity = `${identity.dev}:${identity.ino}:${identity.birthtimeMs}:${createHash('sha256').update(prefix).digest('hex')}`;
    const database = new DatabaseSync(join(stateRoot, 'hq.sqlite'));
    try {
      database
        .prepare('UPDATE agent_hq_claude_file SET identity = ?, supported = -1 WHERE native_id = ?')
        .run(fileIdentity, nativeId);
    } finally {
      database.close();
    }
    const replacement = await createAgentHq({ stateRoot, allowedRoots: [workspaceRoot] });
    try {
      const refreshed = await replacement.request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
      });
      expect(
        refreshed.kind === 'items' && refreshed.result.data.map((item) => item.text),
      ).toStrictEqual(['Example native message']);
    } finally {
      await replacement.close();
    }
  });
});

test.each(['2.1.305', '9.0.0'])(
  'compatible transcript and CLI label %s remains usable alongside other transcript labels',
  async (version) => {
    await withClaudeRuntime(async ({ workspaceRoot, transcript, request, control }) => {
      const supportedId = randomUUID();
      const anotherId = randomUUID();
      await writeFile(
        transcript(supportedId),
        JSON.stringify(claudeRecord(workspaceRoot, supportedId)) + '\n',
      );
      await writeFile(
        transcript(anotherId),
        JSON.stringify({ ...claudeRecord(workspaceRoot, anotherId), version }) + '\n',
      );
      const threads = await request({
        kind: 'threads',
        providers: ['claude'],
        workspaceRoots: [workspaceRoot],
      });
      expect(
        threads.kind === 'threads' &&
          threads.result.data.find((thread) => thread.nativeId === anotherId)?.historyState,
      ).toBe('available');
      const another = await request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId: anotherId,
      });
      expect(another.kind === 'items' && another.result.data.length).toBe(1);
      const valid = await request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId: supportedId,
      });
      expect(valid.kind === 'items' && valid.result.data.length).toBe(1);
      await control({ version });
    });
    await withClaudeRuntime(async ({ workspaceRoot, request, control }) => {
      await control({ version });
      expect(
        await request({ kind: 'threads', providers: ['claude'], workspaceRoots: [workspaceRoot] }),
      ).toMatchObject({
        kind: 'threads',
        result: { data: [], nextCursor: null },
      });
    });
  },
);

test('additive fields and unknown ordered content remain explicit without inventing an agent response', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request, control }) => {
    await control({ version: 'next-development-build' });
    const nativeId = randomUUID();
    const question = {
      ...claudeRecord(workspaceRoot, nativeId),
      version: undefined,
      extension: { value: true },
    };
    const unknown = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: question.uuid }),
      type: 'future-native-content',
      version: 'next-development-build',
      message: { role: 'future-role', content: 'Uninterpreted content' },
    };
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: unknown.uuid,
      text: 'Known answer',
    });
    await writeFile(
      transcript(nativeId),
      [question, unknown, answer].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(
      items.kind === 'items' &&
        items.result.data.map((item) => [item.nativeId, item.kind, item.turnId, item.text]),
    ).toStrictEqual([
      [answer.uuid, 'agent-message', question.uuid, 'Known answer'],
      [unknown.uuid, 'unsupported', question.uuid, '[Unsupported native content]'],
      [question.uuid, 'user-message', question.uuid, 'Example native message'],
    ]);
  });
});

test.each(['user', 'future-content'])(
  'content without an ordering identity is unavailable: %s',
  async (type) => {
    await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
      const nativeId = randomUUID();
      const first = claudeRecord(workspaceRoot, nativeId);
      const unidentifiable = {
        ...claudeRecord(workspaceRoot, nativeId, { parentUuid: first.uuid }),
        type,
        uuid: undefined,
      };
      await writeFile(
        transcript(nativeId),
        [first, unidentifiable].map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
      await expect(
        request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }),
      ).rejects.toThrow('Coding agent is unavailable');
    });
  },
);

test('a malformed conversation record makes the file unavailable instead of silently hiding a native message', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const first = claudeRecord(workspaceRoot, nativeId);
    const malformed = {
      ...claudeRecord(workspaceRoot, nativeId, { type: 'assistant', parentUuid: first.uuid }),
      message: undefined,
    };
    await writeFile(
      transcript(nativeId),
      [first, malformed].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    await expect(
      request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }),
    ).rejects.toThrow('Coding agent is unavailable');
  });
});

test.each(['existing', 'removed'])(
  'a native transcript retains messages from a workspace subdirectory (%s)',
  async (state) => {
    await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
      const nativeId = randomUUID();
      const child = join(workspaceRoot, 'planning');
      await mkdir(child);
      if (state === 'removed') await rm(child, { recursive: true });
      const first = claudeRecord(workspaceRoot, nativeId);
      const next = {
        ...claudeRecord(child, nativeId, {
          type: 'assistant',
          parentUuid: first.uuid,
          text: 'Subdirectory response',
        }),
        version: '2.1.299',
      };
      await writeFile(
        transcript(nativeId),
        [first, next].map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
      const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
      expect(items.kind === 'items' && items.result.data.map((item) => item.text)).toStrictEqual([
        'Subdirectory response',
        'Example native message',
      ]);
    });
  },
);

test.each(['sibling', 'symlink', 'excluded', 'symlink-excluded'])(
  'native cwd %s cannot escape the selected workspace',
  async (state) => {
    await withClaudeRuntime(async ({ workspaceRoot, transcript, request, root }) => {
      const nativeId = randomUUID();
      let cwd = workspaceRoot + '-other';
      if (state === 'symlink' || state === 'symlink-excluded') {
        const target =
          state === 'symlink' ? join(root, 'foreign') : join(workspaceRoot, '_archive');
        await mkdir(target);
        const link = join(workspaceRoot, 'escape');
        await symlink(target, link);
        cwd = join(link, 'removed');
      } else if (state === 'excluded') cwd = join(workspaceRoot, '_archive');
      await writeFile(transcript(nativeId), JSON.stringify(claudeRecord(cwd, nativeId)) + '\n');
      const threads = await request({
        kind: 'threads',
        providers: ['claude'],
        workspaceRoots: [workspaceRoot],
      });
      expect(threads.kind === 'threads' && threads.result.data).toStrictEqual([]);
      await expect(
        request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }),
      ).rejects.toThrow('Coding agent is unavailable');
    });
  },
);

test('a session that moves into a sibling folder and back is listed and read whole', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'Start in the checkout' });
    const moved = claudeRecord(`${workspaceRoot}--task-worktree`, nativeId, {
      type: 'assistant',
      parentUuid: prompt.uuid,
      text: 'Work in the task worktree',
    });
    const back = claudeRecord(workspaceRoot, nativeId, {
      parentUuid: moved.uuid,
      text: 'Back in the checkout',
    });
    await writeFile(
      transcript(nativeId),
      [prompt, moved, back].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const threads = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
    });
    expect(
      threads.kind === 'threads' &&
        threads.result.data.map((thread) => [thread.nativeId, thread.historyState]),
    ).toStrictEqual([[nativeId, 'available']]);
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(items.kind === 'items' && items.result.data.map((item) => item.text)).toStrictEqual([
      'Back in the checkout',
      'Work in the task worktree',
      'Start in the checkout',
    ]);
    const detail = await request({
      kind: 'item-detail',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      turnId: prompt.uuid,
      nativeItemId: moved.uuid,
    });
    expect(detail.kind === 'item-detail' && detail.result?.item.text).toBe(
      'Work in the task worktree',
    );
    const evidence = await request({
      kind: 'session-evidence',
      provider: 'claude',
      workspaceRoot,
      nativeId,
      kinds: ['agent-message'],
    });
    expect(evidence).toMatchObject({
      kind: 'session-evidence',
      result: { data: [{ text: 'Work in the task worktree' }] },
    });
  });
});

test('a session that starts in a sibling folder is listed and read once a record runs inside the workspace', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const first = claudeRecord(`${workspaceRoot}--task-worktree`, nativeId, {
      text: 'Start in the task worktree',
    });
    await writeFile(transcript(nativeId), JSON.stringify(first) + '\n');
    const before = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
    });
    expect(before.kind === 'threads' && before.result.data).toStrictEqual([]);
    await expect(
      request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }),
    ).rejects.toThrow('Coding agent is unavailable');
    const next = claudeRecord(workspaceRoot, nativeId, {
      parentUuid: first.uuid,
      text: 'Continue in the checkout',
      timestamp: '2026-10-19T12:01:00.000Z',
    });
    await appendFile(transcript(nativeId), JSON.stringify(next) + '\n');
    const after = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
    });
    expect(
      after.kind === 'threads' && after.result.data.map((thread) => thread.nativeId),
    ).toStrictEqual([nativeId]);
    const items = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(items.kind === 'items' && items.result.data.map((item) => item.text)).toStrictEqual([
      'Continue in the checkout',
      'Start in the task worktree',
    ]);
  });
});

test.each(['another session', 'an excluded folder'])(
  'a record from %s keeps a session unavailable after records inside the workspace',
  async (scenario) => {
    await withClaudeRuntime(async ({ workspaceRoot, root, transcript, request }) => {
      const nativeId = randomUUID();
      const first = claudeRecord(workspaceRoot, nativeId);
      const intruder =
        scenario === 'another session'
          ? claudeRecord(workspaceRoot, randomUUID(), { type: 'assistant', parentUuid: first.uuid })
          : claudeRecord(join(root, '_backup', 'work'), nativeId, {
              type: 'assistant',
              parentUuid: first.uuid,
            });
      await writeFile(
        transcript(nativeId),
        [first, intruder].map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
      const threads = await request({
        kind: 'threads',
        providers: ['claude'],
        workspaceRoots: [workspaceRoot],
      });
      expect(threads.kind === 'threads' && threads.result.data).toStrictEqual([]);
      await expect(
        request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }),
      ).rejects.toThrow('Coding agent is unavailable');
    });
  },
);

test('a transcript the previous projection marked foreign is indexed again and read whole', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, stateRoot, runtime, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'Start in the checkout' });
    const moved = claudeRecord(`${workspaceRoot}--task-worktree`, nativeId, {
      type: 'assistant',
      parentUuid: prompt.uuid,
      text: 'Work in the task worktree',
    });
    await writeFile(
      transcript(nativeId),
      [prompt, moved].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const initial = await request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId });
    expect(initial.kind === 'items' && initial.result.data.length).toBe(2);
    await runtime.close();
    // projection version 5 rejected the sibling record for good
    const database = new DatabaseSync(join(stateRoot, 'hq.sqlite'));
    try {
      database
        .prepare(
          `UPDATE agent_hq_claude_file SET identity = '5' || substr(identity, instr(identity, ':')),
          supported = -1, workspace_state = 'foreign' WHERE native_id = ?`,
        )
        .run(nativeId);
    } finally {
      database.close();
    }
    const replacement = await createAgentHq({ stateRoot, allowedRoots: [workspaceRoot] });
    try {
      const refreshed = await replacement.request({
        kind: 'items',
        provider: 'claude',
        workspaceRoot,
        nativeId,
      });
      expect(
        refreshed.kind === 'items' && refreshed.result.data.map((item) => item.text),
      ).toStrictEqual(['Work in the task worktree', 'Start in the checkout']);
    } finally {
      await replacement.close();
    }
  });
});

test('workspace authorization, excluded subtrees, links and malformed native identity fail closed', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, projectRoot, transcript, request, root }) => {
    const supportedId = randomUUID();
    const linkedId = randomUUID();
    const foreignId = randomUUID();
    await writeFile(
      transcript(supportedId),
      JSON.stringify(claudeRecord(workspaceRoot, supportedId)) + '\n',
    );
    const secretPath = join(root, 'foreign.jsonl');
    await writeFile(secretPath, JSON.stringify(claudeRecord(workspaceRoot, linkedId)) + '\n');
    await symlink(secretPath, transcript(linkedId));
    await writeFile(
      transcript(foreignId),
      [
        { type: 'custom-title', sessionId: foreignId, customTitle: 'Private foreign title' },
        claudeRecord(join(root, 'foreign'), foreignId),
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    for (const name of ['_archive', '_archives', '_backup', '_backups']) {
      const excluded = join(projectRoot, name);
      await mkdir(excluded);
      await writeFile(join(excluded, `${randomUUID()}.jsonl`), 'unsupported content\n');
    }
    const threads = await request({
      kind: 'threads',
      providers: ['claude'],
      workspaceRoots: [workspaceRoot],
    });
    expect(
      threads.kind === 'threads' && threads.result.data.map((thread) => thread.nativeId).sort(),
    ).toStrictEqual([supportedId]);
    expect(JSON.stringify(threads)).not.toContain('Private foreign title');
    for (const nativeId of [linkedId, foreignId, '../escape']) {
      await expect(
        request({ kind: 'items', provider: 'claude', workspaceRoot, nativeId }),
      ).rejects.toThrow('Coding agent is unavailable');
    }
    await expect(
      request({ kind: 'items', provider: 'claude', workspaceRoot: root, nativeId: supportedId }),
    ).rejects.toThrow('Access is denied');
  });
});

test(
  '1,024 equal-time native sessions use bounded seek pages and do not skip concurrent newer inserts',
  { timeout: 30_000 },
  async () => {
    await withClaudeRuntime(async ({ root, workspaceRoot, transcript, request }) => {
      const ids: string[] = [];
      // every session was last active at the same moment, so only native IDs order them
      const activity = new Date('2026-10-19T12:00:00.000Z');
      const staged = join(root, 'fixed-session.jsonl');
      for (let index = 0; index < 1024; index += 1) {
        const nativeId = randomUUID();
        ids.push(nativeId);
        await writeFile(staged, JSON.stringify(claudeRecord(workspaceRoot, nativeId)) + '\n');
        // publish the fixed timestamp atomically, before startup indexing can observe the file
        await utimes(staged, activity, activity);
        await rename(staged, transcript(nativeId));
      }
      ids.sort().reverse();
      let cursor: string | undefined;
      const seen: string[] = [];
      do {
        const page = await request({
          kind: 'threads',
          providers: ['claude'],
          workspaceRoots: [workspaceRoot],
          limit: 128,
          cursor,
        });
        if (page.kind !== 'threads') throw new Error('wrong response');
        expect(page.result.data.length).toBeLessThanOrEqual(128);
        seen.push(...page.result.data.map((thread) => thread.nativeId));
        cursor = page.result.nextCursor ?? undefined;
        if (seen.length === 128) {
          const newer = randomUUID();
          await writeFile(
            transcript(newer),
            JSON.stringify(
              claudeRecord(workspaceRoot, newer, { timestamp: '2026-10-20T12:00:00.000Z' }),
            ) + '\n',
          );
        }
      } while (cursor);
      expect(seen).toStrictEqual(ids);
    });
  },
);

test(
  '1,024-message native histories remain on disk and public pages truncate text without splitting Unicode',
  { timeout: 15_000 },
  async () => {
    await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
      const nativeId = randomUUID();
      let parentUuid: string | null = null;
      const records: ReturnType<typeof claudeRecord>[] = [];
      for (let index = 0; index < 1024; index += 1) {
        const record = claudeRecord(workspaceRoot, nativeId, {
          parentUuid,
          type: index % 2 === 0 ? 'user' : 'assistant',
          text: index === 0 ? 'a'.repeat(65_535) + '😀suffix' : `Native message ${index}`,
        });
        records.push(record);
        parentUuid = record.uuid;
      }
      await writeFile(
        transcript(nativeId),
        records.map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
      let cursor: string | undefined;
      const seen: string[] = [];
      do {
        const page = await request({
          kind: 'items',
          provider: 'claude',
          workspaceRoot,
          nativeId,
          limit: 128,
          cursor,
        });
        if (page.kind !== 'items') throw new Error('wrong response');
        expect(page.result.data.length).toBeLessThanOrEqual(128);
        const oldest = page.result.data.find((item) => item.nativeId === records[0]!.uuid);
        if (oldest) {
          expect(oldest.text).toBe('a'.repeat(65_535));
          expect(oldest.isTruncated).toBe(true);
        }
        seen.push(...page.result.data.map((item) => item.nativeId));
        cursor = page.result.nextCursor ?? undefined;
      } while (cursor);
      // newest first, each page continuing toward older items until the oldest
      expect(seen).toStrictEqual(records.map((record) => record.uuid).reverse());
    });
  },
);

test('items cut text at their text limit on a code-point boundary, and read one item within its turn', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'abc😀def' });
    const hidden = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: prompt.uuid }),
      type: 'attachment',
      message: undefined,
    };
    const answer = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: hidden.uuid,
      text: 'x'.repeat(100),
    });
    const next = claudeRecord(workspaceRoot, nativeId, { parentUuid: answer.uuid, text: 'next' });
    const reply = claudeRecord(workspaceRoot, nativeId, {
      type: 'assistant',
      parentUuid: next.uuid,
      text: 'reply',
    });
    await writeFile(
      transcript(nativeId),
      [prompt, hidden, answer, next, reply].map((record) => JSON.stringify(record)).join('\n') +
        '\n',
    );
    const target = { kind: 'items', provider: 'claude', workspaceRoot, nativeId } as const;
    const cut = await request({ ...target, textLimit: 4 });
    // the emoji's surrogate pair would straddle the limit, so its text stops before it
    expect(
      cut.kind === 'items' && cut.result.data.map((item) => [item.text, item.isTruncated]),
    ).toStrictEqual([
      ['repl', true],
      ['next', false],
      ['xxxx', true],
      ['abc', true],
    ]);
    const one = await request({
      ...target,
      nativeItemId: answer.uuid,
      turnId: prompt.uuid,
      textLimit: 10,
    });
    expect(one.kind === 'items' && one.result).toMatchObject({
      data: [
        { nativeId: answer.uuid, turnId: prompt.uuid, text: 'x'.repeat(10), isTruncated: true },
      ],
      nextCursor: null,
    });
    expect(one.kind === 'items' && one.result.data).toHaveLength(1);
    // a hidden item, an unknown one, and one outside the given turn read as an empty page
    for (const [nativeItemId, turnId] of [
      [hidden.uuid, prompt.uuid],
      [randomUUID(), prompt.uuid],
      [answer.uuid, next.uuid],
    ] as const) {
      const empty = await request({ ...target, nativeItemId, turnId });
      expect(empty.kind === 'items' && empty.result).toMatchObject({ data: [], nextCursor: null });
    }
    // one item is read only within its turn, and without a cursor
    await expect(request({ ...target, nativeItemId: answer.uuid })).rejects.toThrow(
      'The HQ request is invalid',
    );
    const page = await request({ ...target, limit: 1 });
    if (page.kind !== 'items') throw new Error('wrong response');
    await expect(
      request({
        ...target,
        nativeItemId: answer.uuid,
        turnId: prompt.uuid,
        cursor: page.result.nextCursor!,
      }),
    ).rejects.toThrow('The HQ request is invalid');
  });
});

test('Claude preserves empty and absent bodies, input escaping, image addresses and code point boundaries', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request, runtime }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'Check results' });
    const command = 'echo "é"\necho "é"';
    const input = { query: 'path\\to\\file\n"🧪"'.repeat(2) };
    const exact = 'x'.repeat(65_534) + '😀';
    const png = { type: 'image', source: { type: 'base64', data: 'iVBORw0KGgo=' } };
    const bodies = [
      undefined,
      '',
      exact,
      '😀' + 'x'.repeat(65_535),
      undefined,
      '',
      exact,
      '😀' + 'x'.repeat(65_535),
      [png],
      [png],
    ];
    const calls = {
      ...claudeRecord(workspaceRoot, nativeId, { type: 'assistant', parentUuid: prompt.uuid }),
      message: {
        role: 'assistant',
        content: bodies.map((_, i) => ({
          type: 'tool_use',
          id: 'call-' + i,
          name: i < 4 ? 'Bash' : 'Lookup',
          input: i < 4 ? { command } : input,
        })),
      },
    };
    const results = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: calls.uuid }),
      message: {
        role: 'user',
        content: bodies.map((content, i) => ({
          type: 'tool_result',
          tool_use_id: 'call-' + i,
          content,
        })),
      },
    };
    await writeFile(
      transcript(nativeId),
      [prompt, calls, results].map((record) => JSON.stringify(record) + '\n').join(''),
    );
    for (const [blockIndex, expected] of [
      [0, { command: { command, output: null, isOutputStartCut: false } }],
      [1, { command: { command, output: '', isOutputStartCut: false } }],
      [2, { command: { command, output: exact, isOutputStartCut: false } }],
      [3, { command: { command, output: 'x'.repeat(65_535), isOutputStartCut: true } }],
      [4, { tool: { result: null, isResultStartCut: false } }],
      [5, { tool: { result: '', isResultStartCut: false } }],
      [6, { tool: { result: exact, isResultStartCut: false } }],
      [7, { tool: { result: 'x'.repeat(65_535), isResultStartCut: true } }],
      [8, { images: [{ index: 0 }] }],
      [9, { images: [{ index: 1 }] }],
    ] as const) {
      const selection = {
        kind: 'item-detail',
        provider: 'claude',
        workspaceRoot,
        nativeId,
        turnId: prompt.uuid,
        nativeItemId: results.uuid,
        blockIndex,
      } as const;
      for (const response of [await request(selection), await runtime.request(selection)])
        expect(response.result).toMatchObject({ blockIndex, ...expected });
      if (blockIndex === 4)
        expect(
          (await request({ ...selection, nativeItemId: calls.uuid })).result?.tool?.input,
        ).toBe(JSON.stringify(input));
    }
  });
});

test('each original Claude block has its own detail across reverse results and a page boundary', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request, runtime }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'Check both' });
    const calls = {
      ...claudeRecord(workspaceRoot, nativeId, { type: 'assistant', parentUuid: prompt.uuid }),
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking both commands.' },
          { type: 'thinking', thinking: 'private' },
          {
            type: 'tool_use',
            name: 'Bash',
            id: 'a',
            input: { command: "printf '😀\\n'", description: 'Print the sample' },
          },
          { type: 'text', text: 'Then run tests.' },
          {
            type: 'tool_use',
            name: 'Bash',
            id: 'b',
            input: { command: 'pnpm test', description: 'Run tests' },
          },
        ],
      },
    };
    const results = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: calls.uuid }),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'failed\n' },
          { type: 'tool_result', tool_use_id: 'a', content: '😀\n' },
        ],
      },
      toolUseResult: { stdout: 'not attributable', stderr: '' },
    };
    await writeFile(
      transcript(nativeId),
      [prompt, calls, results].map((record) => JSON.stringify(record) + '\n').join(''),
    );
    const target = { provider: 'claude', nativeId, workspaceRoot } as const;
    const page = await request({ kind: 'items', ...target, limit: 1 });
    expect(page.result.data).toMatchObject([
      {
        nativeId: results.uuid,
        turnId: prompt.uuid,
        text: '',
        parts: [
          { role: 'result', blockIndex: 0, callId: 'b', outcome: 'failed', preview: 'failed\n' },
          { role: 'result', blockIndex: 1, callId: 'a', outcome: 'succeeded', preview: '😀\n' },
        ],
      },
    ]);
    const older = await request({
      kind: 'items',
      ...target,
      limit: 1,
      cursor: page.result.nextCursor!,
    });
    expect(older.result.data).toMatchObject([
      {
        nativeId: calls.uuid,
        text: '',
        parts: [
          { kind: 'text', blockIndex: 0, text: 'Checking both commands.' },
          { kind: 'command', blockIndex: 2, callId: 'a', label: 'Print the sample' },
          { kind: 'text', blockIndex: 3, text: 'Then run tests.' },
          { kind: 'command', blockIndex: 4, callId: 'b', label: 'Run tests' },
        ],
      },
    ]);
    expect(JSON.stringify(older.result.data)).not.toContain('private');
    const select = (nativeItemId: string, blockIndex?: number, turnId = prompt.uuid) => ({
      kind: 'item-detail' as const,
      ...target,
      nativeItemId,
      turnId,
      ...(blockIndex === undefined ? {} : { blockIndex }),
    });
    for (const [record, index, callId, command, output] of [
      [calls, 2, 'a', "printf '😀\\n'", null],
      [calls, 4, 'b', 'pnpm test', null],
      [results, 0, 'b', 'pnpm test', 'failed\n'],
      [results, 1, 'a', "printf '😀\\n'", '😀\n'],
    ] as const) {
      const selection = select(record.uuid, index);
      const detail = (await request(selection)).result;
      expect(detail).toMatchObject({
        blockIndex: index,
        command: { command, output, isOutputStartCut: false },
        item: { nativeId: record.uuid, parts: [{ blockIndex: index, callId }] },
      });
      expect(detail?.item.parts).toHaveLength(1);
      expect(await runtime.request(selection)).toMatchObject({ result: detail });
    }
    for (const selection of [
      select(calls.uuid),
      select(calls.uuid, 0),
      select(calls.uuid, 1),
      select(calls.uuid, 5),
      select(results.uuid, 2),
      select(calls.uuid, 2, results.uuid),
      select(prompt.uuid, 0),
    ])
      expect((await request(selection)).result).toBeNull();
  });
});

test('an item detail pairs each result with its call: Bash output, edits, writes, MCP tools, shell commands and images', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const records: ({ uuid: string } & Record<string, unknown>)[] = [];
    const add = (
      type: 'user' | 'assistant',
      content: unknown,
      extra: Record<string, unknown> = {},
    ) => {
      const record: { uuid: string } & Record<string, unknown> = {
        ...claudeRecord(workspaceRoot, nativeId, { type, parentUuid: records.at(-1)?.uuid }),
        message: { role: type, content },
        ...extra,
      };
      records.push(record);
      return record;
    };
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const gif = Buffer.from('GIF89a\u0001\u0000\u0001\u0000');
    const base64 = (data: string) => ({ type: 'base64', media_type: 'image/png', data });
    const prompt = add('user', [
      { type: 'text', text: 'Look at these' },
      { type: 'image', source: base64(png.toString('base64')) },
      { type: 'image', source: base64(Buffer.from('not an image').toString('base64')) },
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
    ]);
    // two parallel calls, then their results, so the Bash result's call is two records up
    const bash = add('assistant', [
      { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'ls -la' } },
    ]);
    const edit = add('assistant', [
      { type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: { file_path: 'a.ts' } },
    ]);
    const output = `${'x'.repeat(70_000)}the end`;
    const listed = add('user', [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'x' }], {
      toolUseResult: { stdout: output, stderr: 'warning', interrupted: false },
    });
    const edited = add(
      'user',
      [{ type: 'tool_result', tool_use_id: 'toolu_edit', content: 'The file was updated' }],
      {
        toolUseResult: {
          filePath: join(workspaceRoot, 'a.ts'),
          structuredPatch: [
            { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] },
          ],
        },
      },
    );
    add('assistant', [
      { type: 'tool_use', id: 'toolu_write', name: 'Write', input: { file_path: 'b.ts' } },
    ]);
    const written = add(
      'user',
      [{ type: 'tool_result', tool_use_id: 'toolu_write', content: 'File created' }],
      {
        toolUseResult: {
          type: 'create',
          filePath: join(workspaceRoot, 'b.ts'),
          content: 'one\ntwo\n',
          structuredPatch: [],
        },
      },
    );
    const search = add('assistant', [
      { type: 'tool_use', id: 'toolu_mcp', name: 'mcp__docs__search', input: { query: 'zod' } },
    ]);
    const found = add('user', [
      {
        type: 'tool_result',
        tool_use_id: 'toolu_mcp',
        content: [
          { type: 'text', text: 'Found' },
          { type: 'image', source: { ...base64(gif.toString('base64')), media_type: 'image/gif' } },
        ],
      },
    ]);
    const shell = add('user', '<bash-input>git status</bash-input>');
    const status = add('user', '<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>');
    await writeFile(
      transcript(nativeId),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const target = { provider: 'claude', workspaceRoot, nativeId } as const;
    const detail = async (record: { uuid: string }) => {
      const response = await request({
        kind: 'item-detail',
        ...target,
        turnId: prompt.uuid,
        nativeItemId: record.uuid,
        ...(record === prompt ? {} : { blockIndex: 0 }),
      });
      if (response.kind !== 'item-detail' || !response.result) throw new Error('missing detail');
      const { item, blockIndex, ...parts } = response.result;
      expect(blockIndex).toBe(record === prompt ? undefined : 0);
      return { nativeId: item.nativeId, ...parts };
    };
    const none = { command: null, tool: null, files: [], images: [] };
    const command = (text: string | null, out: string | null, isOutputStartCut = false) => ({
      command: text,
      output: out,
      isOutputStartCut,
      exitCode: null,
      durationMs: null,
    });
    const tool = (extra: Record<string, unknown>) => ({
      server: null,
      name: null,
      input: null,
      result: null,
      isResultStartCut: false,
      ...extra,
    });
    expect(await detail(prompt)).toStrictEqual({
      nativeId: prompt.uuid,
      ...none,
      images: [
        { index: 0, mediaType: 'image/png', byteCount: png.length },
        { index: 1, mediaType: null, byteCount: 12 },
        { index: 2, mediaType: null, byteCount: null },
      ],
    });
    expect(await detail(bash)).toStrictEqual({
      nativeId: bash.uuid,
      ...none,
      command: command('ls -la', null),
    });
    // the result keeps the output's last 65,536 code units, stdout then stderr
    const kept = `${output}\nwarning`.slice(-65_536);
    expect(await detail(listed)).toStrictEqual({
      nativeId: listed.uuid,
      ...none,
      command: command('ls -la', kept, true),
    });
    expect(await detail(edit)).toStrictEqual({
      nativeId: edit.uuid,
      ...none,
      tool: tool({ name: 'Edit', input: '{"file_path":"a.ts"}' }),
    });
    expect(await detail(edited)).toStrictEqual({
      nativeId: edited.uuid,
      ...none,
      tool: tool({ name: 'Edit', result: 'The file was updated' }),
      files: [
        {
          path: join(workspaceRoot, 'a.ts'),
          added: 1,
          removed: 1,
          diff: '@@ -1,1 +1,1 @@\n-old\n+new',
        },
      ],
    });
    expect(await detail(written)).toStrictEqual({
      nativeId: written.uuid,
      ...none,
      tool: tool({ name: 'Write', result: 'File created' }),
      files: [
        {
          path: join(workspaceRoot, 'b.ts'),
          added: 2,
          removed: 0,
          diff: '@@ -0,0 +1,2 @@\n+one\n+two',
        },
      ],
    });
    expect(await detail(search)).toStrictEqual({
      nativeId: search.uuid,
      ...none,
      tool: tool({ server: 'docs', name: 'search', input: '{"query":"zod"}' }),
    });
    expect(await detail(found)).toStrictEqual({
      nativeId: found.uuid,
      ...none,
      tool: tool({ server: 'docs', name: 'search', result: 'Found' }),
      images: [{ index: 0, mediaType: 'image/gif', byteCount: gif.length }],
    });
    expect(await detail(shell)).toStrictEqual({
      nativeId: shell.uuid,
      ...none,
      command: command('git status', null),
    });
    expect(await detail(status)).toStrictEqual({
      nativeId: status.uuid,
      ...none,
      command: command('git status', 'clean'),
    });
    // the item is the one an items read of that item returns
    const one = await request({
      kind: 'items',
      ...target,
      turnId: prompt.uuid,
      nativeItemId: listed.uuid,
    });
    const read = await request({
      kind: 'item-detail',
      ...target,
      turnId: prompt.uuid,
      nativeItemId: listed.uuid,
      blockIndex: 0,
    });
    expect(read.kind === 'item-detail' && read.result?.item).toStrictEqual(
      one.kind === 'items' && one.result.data[0],
    );
  });
});

test('an item image is a base64 image a record holds, in its message or a tool result, and nothing else', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request, runtime }) => {
    const nativeId = randomUUID();
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const gif = Buffer.from('GIF89a\u0001\u0000\u0001\u0000');
    const base64 = (data: Buffer) => ({
      type: 'base64',
      media_type: 'image/png',
      data: data.toString('base64'),
    });
    const prompt = {
      ...claudeRecord(workspaceRoot, nativeId),
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          { type: 'image', source: base64(png) },
          { type: 'image', source: base64(Buffer.from('not an image')) },
          { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
        ],
      },
    };
    const call = {
      ...claudeRecord(workspaceRoot, nativeId, { type: 'assistant', parentUuid: prompt.uuid }),
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_shot', name: 'Screenshot', input: {} }],
      },
    };
    const shot = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: call.uuid }),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_shot',
            content: [{ type: 'image', source: base64(gif) }],
          },
        ],
      },
    };
    // a meta record holds an image the CLI doesn't show
    const hidden = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: shot.uuid }),
      isMeta: true,
      message: { role: 'user', content: [{ type: 'image', source: base64(png) }] },
    };
    await writeFile(
      transcript(nativeId),
      [prompt, call, shot, hidden].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const image = (record: { uuid: string }, index: number) => ({
      kind: 'item-image' as const,
      provider: 'claude' as const,
      workspaceRoot,
      nativeId,
      turnId: prompt.uuid,
      nativeItemId: record.uuid,
      index,
    });
    expect(await request(image(prompt, 0))).toStrictEqual({
      kind: 'item-image',
      result: { mediaType: 'image/png', data: png.toString('base64') },
    });
    expect(await request(image(shot, 0))).toStrictEqual({
      kind: 'item-image',
      result: { mediaType: 'image/gif', data: gif.toString('base64') },
    });
    // a non-image, a URL, an index past the item's images, a hidden record and another turn
    for (const [record, index] of [
      [prompt, 1],
      [prompt, 2],
      [prompt, 3],
      [call, 0],
      [hidden, 0],
    ] as const)
      await expectToRejectCode(
        request(image(record, index)),
        'JG_AGENT_HQ_CLIENT_IMAGE_UNAVAILABLE',
        'Image is unavailable.',
      );
    await expectToRejectCode(
      request({ ...image(prompt, 0), turnId: randomUUID() }),
      'JG_AGENT_HQ_CLIENT_IMAGE_UNAVAILABLE',
    );
    // in process, the runtime throws its own code
    await expectToRejectCode(
      runtime.request(image(prompt, 1)),
      'JG_AGENT_HQ_IMAGE_UNAVAILABLE',
      'The HQ image is unavailable',
    );
  });
});

test('an item detail is null for an unknown or hidden item, or one read in another turn', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const prompt = claudeRecord(workspaceRoot, nativeId, { text: 'First' });
    const hidden = {
      ...claudeRecord(workspaceRoot, nativeId, { parentUuid: prompt.uuid }),
      type: 'attachment',
      message: undefined,
    };
    const next = claudeRecord(workspaceRoot, nativeId, { parentUuid: hidden.uuid, text: 'Next' });
    await writeFile(
      transcript(nativeId),
      [prompt, hidden, next].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    for (const [nativeItemId, turnId] of [
      [randomUUID(), prompt.uuid],
      [hidden.uuid, prompt.uuid],
      [prompt.uuid, next.uuid],
    ] as const)
      expect(
        await request({
          kind: 'item-detail',
          provider: 'claude',
          workspaceRoot,
          nativeId,
          turnId,
          nativeItemId,
        }),
      ).toStrictEqual({ kind: 'item-detail', result: null });
  });
});

test('the index stores what the CLI shows: hidden thinking and notifications, presented kinds, and turns started by the operator', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const nativeId = randomUUID();
    const records: ({ uuid: string } & Record<string, unknown>)[] = [];
    const add = (
      type: 'user' | 'assistant',
      content: unknown,
      extra: Record<string, unknown> = {},
    ) => {
      const record: { uuid: string } & Record<string, unknown> = {
        ...claudeRecord(workspaceRoot, nativeId, { type, parentUuid: records.at(-1)?.uuid }),
        message: { role: type, content },
        ...extra,
      };
      records.push(record);
      return record;
    };
    const prompt = add('user', 'Fix the login');
    const thinking = add('assistant', [{ type: 'thinking', thinking: 'private', signature: 's' }]);
    const answer = add('assistant', [{ type: 'text', text: 'Looking' }]);
    const edit = add('assistant', [
      { type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: { file_path: 'a.ts' } },
    ]);
    const edited = add(
      'user',
      [{ type: 'tool_result', tool_use_id: 'toolu_edit', content: 'ok' }],
      {
        toolUseResult: {
          filePath: join(workspaceRoot, 'a.ts'),
          structuredPatch: [
            { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] },
          ],
        },
      },
    );
    const write = add('assistant', [
      { type: 'tool_use', id: 'toolu_write', name: 'Write', input: { file_path: 'b.ts' } },
    ]);
    const written = add(
      'user',
      [{ type: 'tool_result', tool_use_id: 'toolu_write', content: 'created' }],
      {
        toolUseResult: {
          type: 'create',
          filePath: join(workspaceRoot, 'b.ts'),
          content: 'one\ntwo\n',
          structuredPatch: [],
        },
      },
    );
    const notification = add(
      'user',
      '<task-notification>\n<task-id>t</task-id>\n</task-notification>',
    );
    const noted = add('assistant', [{ type: 'text', text: 'Noted' }]);
    const summary = add('user', 'Summary of the earlier conversation', { isCompactSummary: true });
    const command = add(
      'user',
      '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>main</command-args>',
    );
    const output = add('user', '<local-command-stdout>Reviewed</local-command-stdout>');
    const shell = add('user', '<bash-input> ls</bash-input>');
    const listing = add('user', '<bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>');
    const interrupted = add('user', [
      { type: 'text', text: '[Request interrupted by user for tool use]' },
    ]);
    await writeFile(
      transcript(nativeId),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const target = { provider: 'claude', workspaceRoot, nativeId } as const;
    const shown = (
      record: { uuid: string },
      turn: { uuid: string },
      kind: string,
      text: string,
      extra: { callId?: string; outcome?: string; files?: unknown[] } = {},
    ) => ({
      id: record.uuid,
      turnId: turn.uuid,
      kind,
      text,
      callId: extra.callId ?? null,
      outcome: extra.outcome ?? null,
      files: extra.files ?? [],
    });
    const all = await request({ kind: 'items', ...target });
    if (all.kind !== 'items') throw new Error('wrong response');
    expect(
      all.result.data.map(({ nativeId: id, turnId, kind, text, parts }) => {
        const part = parts.find((p) => p.kind !== 'text');
        if (part) expect(text).toBe('');
        return {
          id,
          turnId,
          kind,
          text: part?.command ?? (part?.role === 'call' ? part.label : part?.preview) ?? text,
          callId: part?.callId ?? null,
          outcome: part?.outcome ?? null,
          files: part?.files ?? [],
        };
      }),
    ).toStrictEqual([
      shown(interrupted, command, 'notice', '[Request interrupted by user for tool use]'),
      shown(listing, command, 'command', 'a.ts', { callId: shell.uuid }),
      shown(shell, command, 'command', 'ls', { callId: shell.uuid }),
      shown(output, command, 'notice', 'Reviewed'),
      shown(command, command, 'user-message', '/review main'),
      shown(summary, prompt, 'notice', 'Summary of the earlier conversation'),
      shown(noted, prompt, 'agent-message', 'Noted'),
      shown(written, prompt, 'file-change', `${join(workspaceRoot, 'b.ts')}\none\ntwo\n`, {
        callId: 'toolu_write',
        outcome: 'succeeded',
        files: [{ path: join(workspaceRoot, 'b.ts'), added: 2, removed: 0 }],
      }),
      shown(write, prompt, 'tool', 'Write b.ts', { callId: 'toolu_write' }),
      shown(
        edited,
        prompt,
        'file-change',
        `${join(workspaceRoot, 'a.ts')}\n@@ -1,1 +1,1 @@\n-old\n+new`,
        {
          callId: 'toolu_edit',
          outcome: 'succeeded',
          files: [{ path: join(workspaceRoot, 'a.ts'), added: 1, removed: 1 }],
        },
      ),
      shown(edit, prompt, 'tool', 'Edit a.ts', { callId: 'toolu_edit' }),
      shown(answer, prompt, 'agent-message', 'Looking'),
      shown(prompt, prompt, 'user-message', 'Fix the login'),
    ]);
    expect(JSON.stringify(all)).not.toContain(thinking.uuid);
    expect(JSON.stringify(all)).not.toContain(notification.uuid);
    // a page past a hidden notification still fills its limit
    const first = await request({ kind: 'items', ...target, limit: 6 });
    if (first.kind !== 'items') throw new Error('wrong response');
    const second = await request({
      kind: 'items',
      ...target,
      limit: 6,
      cursor: first.result.nextCursor!,
    });
    expect(
      second.kind === 'items' && second.result.data.map((item) => item.nativeId),
    ).toStrictEqual([noted, written, write, edited, edit, answer].map((record) => record.uuid));
    // evidence filters on the same presented kinds
    for (const [kinds, ids] of [
      [['notice'], [interrupted.uuid, output.uuid, summary.uuid]],
      [['file-change'], [written.uuid, edited.uuid]],
      [['command'], [listing.uuid, shell.uuid]],
    ] as const) {
      const evidence = await request({ kind: 'session-evidence', ...target, kinds: [...kinds] });
      if (evidence.kind !== 'session-evidence') throw new Error('wrong response');
      expect(evidence.result.data.map((item) => [item.reference.itemId, item.text])).toStrictEqual(
        ids.map((id) => {
          const record = all.result.data.find((item) => item.nativeId === id)!;
          const part = record.parts.find((p) => p.kind !== 'text');
          return [id, part?.command ?? part?.preview ?? record.text];
        }),
      );
    }
  });
});

test('a transcript Claude Code moved into a new session names it in its summary, read again only once it changes', async () => {
  await withClaudeRuntime(async ({ workspaceRoot, transcript, request }) => {
    const [old, next] = [randomUUID(), randomUUID()];
    const prompt = claudeRecord(workspaceRoot, old, { text: 'Before the move' });
    const moved = {
      type: 'continued-in',
      timestamp: '2026-11-03T11:25:59.088Z',
      sessionId: old,
      continuedInSessionId: next,
    };
    await writeFile(
      transcript(old),
      [prompt, moved, { type: 'ephemeral' }, { type: 'cost-state' }]
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join(''),
    );
    await writeFile(
      transcript(next),
      `${JSON.stringify(claudeRecord(workspaceRoot, next, { text: 'After the move' }))}\n`,
    );
    const listed = async () => {
      const response = await request({
        kind: 'threads',
        providers: ['claude'],
        workspaceRoots: [workspaceRoot],
      });
      if (response.kind !== 'threads') throw new Error('Missing Claude sessions');
      return new Map(response.result.data.map((thread) => [thread.nativeId, thread.continuedIn]));
    };
    const read = async (nativeId: string) => {
      const response = await request({
        kind: 'thread',
        provider: 'claude',
        workspaceRoot,
        nativeId,
      });
      if (response.kind !== 'thread') throw new Error('Missing Claude session');
      return response.result.continuedIn;
    };
    expect(await listed()).toStrictEqual(
      new Map([
        [old, next],
        [next, null],
      ]),
    );
    expect(await read(old)).toBe(next);
    // an unchanged transcript keeps its answer, even once the new transcript is gone
    await rm(transcript(next));
    expect(await read(old)).toBe(next);
    // once it changes, it is read again
    await appendFile(transcript(old), `${JSON.stringify({ type: 'cost-state' })}\n`);
    expect(await read(old)).toBeNull();
  });
});
