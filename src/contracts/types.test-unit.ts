import {
  HqRequestSchema,
  MAX_PAGE_SIZE,
  UsageSnapshotSchema,
  type IUsageSnapshot,
} from 'jg-agent-hq/contracts';
import { expect, test } from 'vitest';

test.each([
  [0, true],
  [4, true],
  [-1, false],
  [0.5, false],
  ['0', false],
  [null, false],
] as const)('item-detail index %s -> %s', (blockIndex, accepted) => {
  expect(
    HqRequestSchema.safeParse({
      kind: 'item-detail',
      provider: 'claude',
      workspaceRoot: '/workspace',
      nativeId: 'thread',
      turnId: 'turn',
      nativeItemId: 'record',
      blockIndex,
    }).success,
  ).toBe(accepted);
});

const minimal: IUsageSnapshot = {
  provider: 'codex',
  source: 'native',
  state: 'available',
  observedAt: 1_000,
  ordinaryUsageAllowed: null,
  windows: [
    {
      id: 'custom:primary',
      bucket: 'custom',
      label: null,
      window: 'primary',
      usedPercent: 25,
      remainingPercent: 75,
      durationMinutes: null,
      resetsAt: null,
    },
  ],
};

test('observations without optional metadata remain valid without injecting required properties', () => {
  expect(UsageSnapshotSchema.parse(minimal)).toStrictEqual(minimal);
});

test('usage retains exact credit strings and scoped meters while accepting additive metadata', () => {
  const snapshot = {
    ...minimal,
    credits: [
      { bucket: 'custom', hasCredits: true, isUnlimited: false, balance: '0.29000000000000001' },
    ],
    resetCredits: { availableCount: 0 },
    windows: minimal.windows.map((window) => ({
      ...window,
      period: 'seven-day',
      nativeKind: 'weekly_model',
      group: 'weekly',
      scope: { model: { id: null, displayName: 'Model' }, surface: 'code' },
    })),
  };
  expect(UsageSnapshotSchema.parse({ ...snapshot, futureProperty: true })).toStrictEqual(snapshot);
});

test.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN])(
  'usage rejects invalid reset availability %s',
  (availableCount) => {
    expect(
      UsageSnapshotSchema.safeParse({ ...minimal, resetCredits: { availableCount } }).success,
    ).toBe(false);
  },
);

test('credit inventories and new native strings retain explicit public bounds', () => {
  const credit = { bucket: 'custom', hasCredits: false, isUnlimited: false, balance: '0' };
  expect(
    UsageSnapshotSchema.safeParse({ ...minimal, credits: Array(MAX_PAGE_SIZE).fill(credit) })
      .success,
  ).toBe(true);
  expect(
    UsageSnapshotSchema.safeParse({ ...minimal, credits: Array(MAX_PAGE_SIZE + 1).fill(credit) })
      .success,
  ).toBe(false);
  expect(
    UsageSnapshotSchema.safeParse({
      ...minimal,
      credits: [{ ...credit, balance: '1'.repeat(257) }],
    }).success,
  ).toBe(false);
});

test.each([
  ['a folder', { provider: 'claude', workspaceRoot: '/work' }, true],
  [
    'a session',
    { provider: 'codex', workspaceRoot: '/work', threadId: '0b5e2c4a-7b84-4d6c-9a52-3f1d6a8e9c10' },
    true,
  ],
  [
    'a session without its folder',
    { provider: 'codex', threadId: '0b5e2c4a-7b84-4d6c-9a52-3f1d6a8e9c10' },
    false,
  ],
  ['a folder without its provider', { workspaceRoot: '/work' }, false],
])('skills request for %s -> %s', (_label, target, isAccepted) => {
  expect(HqRequestSchema.safeParse({ kind: 'skills', ...target }).success).toBe(isAccepted);
});
