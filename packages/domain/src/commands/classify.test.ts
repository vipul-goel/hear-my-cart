import { FAILED_REASONS, FailedReasonSchema } from '@hear-my-cart/contracts';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { BASKET_REFUSALS } from '../basket/index.js';
import {
  COMMAND_REJECTIONS,
  classifyRejection,
  type CommandRejection,
  type RejectionClass,
} from './index.js';

/** The mapping the commands contract states, written out so the test checks the code against it. */
const STATED: Record<CommandRejection, RejectionClass> = {
  staleGeneration: 'basketClosed',
  basketClosed: 'basketClosed',
  notAtRevisionZero: 'registerRejected',
  emptySample: 'registerRejected',
  unknownItem: 'registerRejected',
  itemOnBill: 'lineChanged',
  lineNotFound: 'registerRejected',
  lineChanged: 'lineChanged',
  lineRemoved: 'lineChanged',
  quantityOutOfRange: 'quantityOutOfRange',
  noChange: 'registerRejected',
  offerNotApplicable: 'offerNotApplicable',
  amountUnsafe: 'registerRejected',
};

describe('classifyRejection', () => {
  it('[T09] maps every command rejection as the contract states', () => {
    for (const rejection of COMMAND_REJECTIONS) {
      expect(classifyRejection(rejection), rejection).toBe(STATED[rejection]);
    }
    expect(Object.keys(STATED).sort()).toEqual([...COMMAND_REJECTIONS].sort());
  });

  it('[T09] the rejection list is staleGeneration, then the basket refusals less the state changes', () => {
    expect(COMMAND_REJECTIONS).toEqual([
      'staleGeneration',
      ...BASKET_REFUSALS.filter((refusal) => refusal !== 'notScanning' && refusal !== 'notReady'),
    ]);
    expect(new Set(COMMAND_REJECTIONS).size).toBe(COMMAND_REJECTIONS.length);
    expectTypeOf<(typeof COMMAND_REJECTIONS)[number]>().toEqualTypeOf<CommandRejection>();
  });

  it('[T09] a class is lineChanged or a failed reason of the contracts, and each one is reachable', () => {
    const classes = COMMAND_REJECTIONS.map(classifyRejection);
    for (const value of classes) {
      expect(value === 'lineChanged' || FailedReasonSchema.safeParse(value).success).toBe(true);
    }
    expect(new Set(classes)).toEqual(new Set(['lineChanged', ...FAILED_REASONS]));
  });

  it('[T09] only a changed or removed line, or an item that came on the bill before its addition, reads as the line having changed', () => {
    const lineChanges = COMMAND_REJECTIONS.filter(
      (rejection) => classifyRejection(rejection) === 'lineChanged',
    );
    expect(lineChanges).toEqual(['itemOnBill', 'lineChanged', 'lineRemoved']);
  });
});
