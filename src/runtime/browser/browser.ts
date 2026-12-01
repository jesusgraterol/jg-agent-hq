import { z } from 'zod';

import {
  BrowserActionSchema,
  type IBrowserAction,
  type IBrowserReceipt,
} from '../../contracts/index.js';
import type { IStore } from '../../store/index.js';
import { HQ_ERRORS } from '../../errors/index.js';

const OperatorSchema = z.string().min(1).max(256);
const ReceiptLookupSchema = z.object({ id: z.uuid(), operatorId: OperatorSchema });

/** Serializes host admission and owns effects independently of an HTTP connection. */
export const createBrowserActions = (store: IStore) => {
  const pending = new Set<Promise<IBrowserReceipt>>();
  let isClosing = false;
  const read = async (
    id: string,
    operatorId: string,
    select: 'getAction' | 'getActionStatus',
  ): Promise<IBrowserReceipt | null> => {
    const parsed = ReceiptLookupSchema.safeParse({ id, operatorId });
    if (!parsed.success)
      throw HQ_ERRORS.create('requestInvalid', { data: { kind: 'invalid-request' } });
    const receipt = await store.call('browser', 'get', parsed.data.id, parsed.data.operatorId);
    if (receipt?.kind === 'native')
      receipt.native = await store.call('reads', select, receipt.nativeActionId);
    return receipt;
  };
  const perform = (
    input: IBrowserAction,
    operatorId: string,
    execute: (action: IBrowserAction, nativeActionId: string) => Promise<void>,
  ): Promise<IBrowserReceipt> => {
    if (isClosing || pending.size >= 32)
      return Promise.reject(
        HQ_ERRORS.create('actionConflict', {
          data: { kind: 'state-conflict' },
        }),
      );
    const task = (async () => {
      const action = BrowserActionSchema.safeParse(input);
      if (!action.success || !OperatorSchema.safeParse(operatorId).success)
        throw HQ_ERRORS.create('requestInvalid', { data: { kind: 'invalid-request' } });
      const admission = await store.call('browser', 'admit', action.data, operatorId);
      if (admission.isNew) {
        try {
          await execute(action.data, admission.receipt.nativeActionId);
          await store.call('browser', 'settle', action.data.id, operatorId, 'acknowledged');
        } catch (cause) {
          // effects may have committed before an error; only reconciliation can establish their outcome
          await store.call('browser', 'settle', action.data.id, operatorId, 'uncertain');
          throw cause;
        }
      }
      return (await read(action.data.id, operatorId, 'getAction'))!;
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task)).catch(() => undefined);
    return task;
  };
  return {
    read: (id: string, operatorId: string) => read(id, operatorId, 'getAction'),
    readStatus: (id: string, operatorId: string) => read(id, operatorId, 'getActionStatus'),
    perform,
    close: async () => {
      isClosing = true;
      await Promise.allSettled([...pending]);
    },
  };
};
