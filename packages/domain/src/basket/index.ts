import type {
  ActiveLineFor,
  ApplyLineOffer,
  CloseBasket,
  CreateBasket,
  FindLine,
  IsEditable,
  LoadSample,
  MarkReady,
  ScanItem,
  SetLineQuantity,
} from './api.js';

export * from './api.js';

/*
 * Placeholders: each export below has the name and type its implementation must keep. Replace
 * each one with the implementation, keeping the type annotation. Calling a placeholder throws.
 */
function notBuilt(name: string): () => never {
  return () => {
    throw new Error(`basket.${name} is not built yet.`);
  };
}

export const createBasket: CreateBasket = notBuilt('createBasket');
export const loadSample: LoadSample = notBuilt('loadSample');
export const scanItem: ScanItem = notBuilt('scanItem');
export const setLineQuantity: SetLineQuantity = notBuilt('setLineQuantity');
export const applyLineOffer: ApplyLineOffer = notBuilt('applyLineOffer');
export const markReady: MarkReady = notBuilt('markReady');
export const closeBasket: CloseBasket = notBuilt('closeBasket');
export const findLine: FindLine = notBuilt('findLine');
export const activeLineFor: ActiveLineFor = notBuilt('activeLineFor');
export const isEditable: IsEditable = notBuilt('isEditable');
