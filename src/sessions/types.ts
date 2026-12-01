import type { IHqRequest, ISessionTerminal } from '../contracts/index.js';
import type { IClaudeBackgroundObservation } from '../providers/claude/background/index.js';

// what the latest `claude agents --json` run reported about each Claude session it listed
export type IClaudeSessions = {
  workspaceOf(nativeId: string): string | undefined;
  terminalOf(nativeId: string): ISessionTerminal | null;
  // the background tasks a Claude session runs, from its live window or its transcript
  backgroundOf(nativeId: string): IClaudeBackgroundObservation;
  // sessions with known or unresolved background activity
  backgroundSessions(): { provider: string; nativeId: string }[];
};

// reads of one native session
export type IHistoryRequest = Extract<
  IHqRequest,
  { kind: 'thread' | 'items' | 'item-detail' | 'item-image' | 'session-evidence' }
>;
