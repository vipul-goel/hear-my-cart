/**
 * The five guarded register commands. The rules are in `api.ts`.
 *
 * Choices this implementation makes where the contract leaves room:
 * - `applyCommand` adds one guard of its own, the basket generation, and leaves every other guard
 *   and every amount to the basket module: it hands over only the fields the operation names, so
 *   anything else a command object carries (a price, a discount, a total, a relative change) is
 *   never read.
 * - A refusal is the basket module's reason as it is. The basket module refuses a line edit, a
 *   scan, an addition or a sample load only with reasons a command can have; `notScanning` or
 *   `notReady` from one of them would be a programming mistake and is thrown.
 * - A command of any other type is a programming mistake and is thrown.
 * - The result, its effects and every effect part are frozen. The events are the basket module's
 *   drafts, published as they are, in their order; the `reviewWithdrawn` announcement comes after
 *   them, so the call hears it once the change is on the bus.
 */
import type { Basket } from '@hear-my-cart/contracts';
import {
  addItem,
  applyLineOffer,
  loadSample,
  scanItem,
  setLineQuantity,
  type BasketChange,
  type BasketRefusal,
} from '../basket/index.js';
import type { Catalog } from '../catalog/api.js';
import type { AnnounceEffect, DomainContext, Effect, PublishEffect } from '../effects.js';
import { err, ok, type Result } from '../kernel/index.js';
import type {
  ApplyCommand,
  ClassifyRejection,
  CommandApplied,
  CommandRejection,
  RegisterCommand,
} from './api.js';

/** The basket module's refusal as a command rejection. */
function asRejection(refusal: BasketRefusal): CommandRejection {
  if (refusal === 'notScanning' || refusal === 'notReady') {
    throw new Error(`A register command changes no basket state, so ${refusal} cannot refuse it.`);
  }
  return refusal;
}

/** Runs the basket operation the command names, with only the fields that operation takes. */
function operate(
  basket: Basket,
  command: RegisterCommand,
  catalog: Catalog,
  ctx: DomainContext,
): Result<BasketChange, BasketRefusal> {
  switch (command.type) {
    case 'LoadSample':
      return loadSample(basket, catalog, command.commandId, ctx.ids);
    case 'Scan':
      return scanItem(basket, catalog, command.sku, command.commandId, ctx.ids);
    case 'SetQuantity':
      return setLineQuantity(
        basket,
        {
          lineId: command.lineId,
          expectedLineVersion: command.expectedLineVersion,
          absoluteQuantity: command.absoluteQuantity,
        },
        command.commandId,
      );
    case 'ApplyRiceOffer':
      return applyLineOffer(
        basket,
        catalog,
        { lineId: command.lineId, expectedLineVersion: command.expectedLineVersion },
        command.commandId,
      );
    case 'AddItem':
      return addItem(
        basket,
        catalog,
        { sku: command.sku, variant: command.variant, quantity: command.absoluteQuantity },
        command.commandId,
        ctx.ids,
      );
    default:
      throw new Error(
        'A register command is LoadSample, Scan, SetQuantity, ApplyRiceOffer or AddItem.',
      );
  }
}

/** One `publish` per event in order, then `reviewWithdrawn` when a READY basket went back to SCANNING. */
function effectsOf(before: Basket, change: BasketChange): readonly Effect[] {
  const effects: Effect[] = change.events.map((event) =>
    Object.freeze<PublishEffect>({ type: 'publish', event }),
  );
  if (before.state === 'READY' && change.basket.state === 'SCANNING') {
    effects.push(
      Object.freeze<AnnounceEffect>({
        type: 'announce',
        to: Object.freeze({
          kind: 'basket',
          basketId: change.basket.id,
          generation: change.basket.generation,
        }),
        announcement: Object.freeze({ kind: 'reviewWithdrawn' }),
      }),
    );
  }
  return Object.freeze(effects);
}

export const applyCommand: ApplyCommand = (basket, command, catalog, ctx) => {
  if (command.basketId !== basket.id || command.generation !== basket.generation) {
    return err('staleGeneration');
  }
  const result = operate(basket, command, catalog, ctx);
  if (!result.ok) return err(asRejection(result.error));
  const applied: CommandApplied = {
    basket: result.value.basket,
    effects: effectsOf(basket, result.value),
  };
  return ok(Object.freeze(applied));
};

export const classifyRejection: ClassifyRejection = (rejection) => {
  switch (rejection) {
    // `itemOnBill`: the item of an addition came on the bill first, so the bill changed under the
    // request, as it does when a bound line changes or is removed.
    case 'lineChanged':
    case 'lineRemoved':
    case 'itemOnBill':
      return 'lineChanged';
    case 'staleGeneration':
    case 'basketClosed':
      return 'basketClosed';
    case 'quantityOutOfRange':
      return 'quantityOutOfRange';
    case 'offerNotApplicable':
      return 'offerNotApplicable';
    default:
      return 'registerRejected';
  }
};
