import type {
  CommandRejectReason,
  LanePairingStatus,
  PairingVoidReason,
} from '@hear-my-cart/contracts';

import type {
  CommandDraft,
  PairingOfferView,
  PairingView,
  RegisterView,
} from '../../state/view.js';
import { editableBasket } from '../basket/access.js';
import { formatClockTime } from '../lane/session.js';

/*
 * The lane's pairing as the cashier sees it (docs/FEATURES.md sections 7.1 and 8, F01): the code
 * with its expiry while it is issued, a pending caller to accept or reject, and Issue new code after
 * any void. A code cannot be issued while a call is linked to the lane. The code's digits are shown
 * only in the pairing panel: nothing here puts them in a live region, the title, storage, an address
 * or the console.
 */

export type IssueCodeDraft = Extract<CommandDraft, { type: 'IssueCode' }>;
export type AcceptPairDraft = Extract<CommandDraft, { type: 'AcceptPair' }>;
export type RejectPairDraft = Extract<CommandDraft, { type: 'RejectPair' }>;

/** Where the lane's pairing stands, in words; a void code is worded with its reason. */
export const PAIRING_STATUS_WORDS: Readonly<Record<LanePairingStatus, string>> = {
  idle: 'No code has been issued for this lane.',
  issued: 'A code is ready. Read it to the caller. It works once.',
  reserved: 'A caller entered the code and is hearing the store and lane read back.',
  confirmed: 'A caller confirmed the store and lane and is waiting for you to accept.',
  linked: 'A call is linked to this lane.',
  void: 'The code is void.',
};

/** Why a code became void, in words. */
export const VOID_REASON_WORDS: Readonly<Record<PairingVoidReason, string>> = {
  expired: 'it was not used within 90 seconds',
  shopperRejected: 'the caller rejected the store and lane',
  cashierRejected: 'you rejected the pending caller',
  notAccepted: 'the pending caller was not accepted in time',
  abandoned: 'the caller hung up before pairing completed',
  laneReset: 'the lane was reset',
};

/** Said before the server has sent the lane's pairing state. */
export const NO_PAIRING_TEXT = 'Pairing is available once the lane connects.';

/** Said under Issue new code while a call is linked, when the button is off. */
export const LINKED_NOTE = 'A new code cannot be issued while a call is linked to this lane.';

/** The pairing state in words: the status, and for a void code its reason. */
export function pairingStatusText(pairing: PairingView | null): string {
  if (pairing === null) return NO_PAIRING_TEXT;
  if (pairing.status === 'void' && pairing.voidReason !== null) {
    return `The code is void: ${VOID_REASON_WORDS[pairing.voidReason]}.`;
  }
  return PAIRING_STATUS_WORDS[pairing.status];
}

/**
 * The class of the status line after Accept caller or Reject caller. The section gets shorter with
 * either press; by this class the stylesheet keeps room at its foot, so that no scan button comes
 * to lie where the pressed button was. Undefined in every other state.
 */
export function pairingRoomClass(
  pairing: PairingView | null,
): 'pairing-linked' | 'pairing-rejected' | undefined {
  if (pairing?.status === 'linked') return 'pairing-linked';
  if (pairing?.status === 'void' && pairing.voidReason === 'cashierRejected') {
    return 'pairing-rejected';
  }
  return undefined;
}

/** The code's six digits while it is issued; otherwise null. */
export function issuedCode(pairing: PairingView | null): string | null {
  return pairing?.status === 'issued' ? pairing.code : null;
}

/** A code as the panel shows it: each digit apart, so that a screen reader reads single digits. */
export function spacedDigits(code: string): string {
  return code.split('').join(' ');
}

/**
 * A time the server sent, on this browser's clock: the server's time less the server's clock
 * offset. Null when that is outside the range of dates.
 */
export function browserTimeOf(serverTime: number, serverClockOffsetMs: number): Date | null {
  const time = new Date(serverTime - serverClockOffsetMs);
  return Number.isNaN(time.getTime()) ? null : time;
}

/** When the issued code stops being accepted, on this browser's clock; null while none is issued. */
export function codeValidUntil(view: RegisterView): Date | null {
  const { pairing } = view;
  if (pairing?.status !== 'issued' || pairing.codeExpiresAt === null) return null;
  return browserTimeOf(pairing.codeExpiresAt, view.serverClockOffsetMs);
}

/** The time by which the cashier must accept the pending caller, on this browser's clock. */
export function acceptDeadline(offer: PairingOfferView, serverClockOffsetMs: number): Date | null {
  return browserTimeOf(offer.expiresAt, serverClockOffsetMs);
}

/** What Issue code sends: null unless the lane is live, the basket is not CLOSED and no code is open. */
export function issueCodeCommand(view: RegisterView): IssueCodeDraft | null {
  const basket = editableBasket(view);
  const status = view.pairing?.status;
  if (basket === null || (status !== 'idle' && status !== 'void')) return null;
  return { type: 'IssueCode', generation: basket.generation };
}

/** The Issue button as the panel shows it. */
export interface IssueButton {
  readonly text: 'Issue code' | 'Issue new code';
  /** What it sends; null while it is off. */
  readonly command: IssueCodeDraft | null;
  /** True while a call is linked to the lane, which is why the button is off. */
  readonly linked: boolean;
}

/**
 * The Issue button: "Issue code" before any code, "Issue new code" after a void, and "Issue new
 * code", off, while a call is linked. Null while a code is open (issued, reserved or confirmed) and
 * before the pairing state arrives.
 */
export function issueButton(view: RegisterView): IssueButton | null {
  switch (view.pairing?.status) {
    case 'idle':
      return { text: 'Issue code', command: issueCodeCommand(view), linked: false };
    case 'void':
      return { text: 'Issue new code', command: issueCodeCommand(view), linked: false };
    case 'linked':
      return { text: 'Issue new code', command: null, linked: true };
    default:
      return null;
  }
}

/** What Accept sends: the standing offer, while the lane is live. Null otherwise. */
export function acceptPairCommand(view: RegisterView): AcceptPairDraft | null {
  const offer = view.pairingOffer;
  if (view.phase !== 'live' || offer === null) return null;
  return { type: 'AcceptPair', generation: offer.generation, offerId: offer.offerId };
}

/** What Reject sends: the standing offer, while the lane is live. Null otherwise. */
export function rejectPairCommand(view: RegisterView): RejectPairDraft | null {
  const offer = view.pairingOffer;
  if (view.phase !== 'live' || offer === null) return null;
  return { type: 'RejectPair', generation: offer.generation, offerId: offer.offerId };
}

/**
 * The live announcement of a pending caller (docs/EDGE_CASES.md EC-A11Y-09). It never carries the
 * code: the offer has none, and nothing else is read.
 */
export function pendingCallerAnnouncement(
  offer: PairingOfferView,
  serverClockOffsetMs: number,
): string {
  const deadline = acceptDeadline(offer, serverClockOffsetMs);
  const by = deadline === null ? '' : ` by ${formatClockTime(deadline)}`;
  return `A caller is waiting to pair with this lane. Accept or reject the caller in the Pairing section${by}.`;
}

/** The commands of the pairing panel. */
export type PairingCommandType = 'IssueCode' | 'AcceptPair' | 'RejectPair';

const PAIRING_COMMAND_WORDS: Readonly<Record<PairingCommandType, string>> = {
  IssueCode: 'Issue code',
  AcceptPair: 'Accept caller',
  RejectPair: 'Reject caller',
};

/** Why the register refused a pairing command, in words. */
const REASON_WORDS: Readonly<Record<CommandRejectReason, string>> = {
  callLinked: 'a call is linked to this lane',
  requestSettling: 'an approved request from the last call is still being settled',
  basketClosed: 'the basket is closed, and Reset starts a new one',
  staleGeneration: 'this basket was already replaced by a new one',
  staleVersion: 'the pairing changed before the register received it',
  notFound: 'the register could not find that caller or code',
  notAllowed: 'the register does not allow it now',
  requestOpen: 'a request is still open',
  outOfRange: 'a value was outside the allowed range',
  unknownItem: 'the register does not know what it named',
  alreadyApplied: 'it was already done',
  rateLimited: 'too many actions came in a short time; wait a moment and try again',
  sessionExpired: 'the session has expired',
};

/** A refused pairing command, with the register's reason. */
export interface PairingRefusal {
  readonly command: PairingCommandType;
  readonly reason: CommandRejectReason;
}

function isPairingType(type: CommandDraft['type']): type is PairingCommandType {
  return type === 'IssueCode' || type === 'AcceptPair' || type === 'RejectPair';
}

/**
 * The refusal of the latest pairing command this browser sent, or null when that command was
 * applied, has no answer yet, or none was sent.
 */
export function latestPairingRefusal(view: RegisterView): PairingRefusal | null {
  for (let index = view.recent.length - 1; index >= 0; index -= 1) {
    const sent = view.recent[index];
    if (sent === undefined || !isPairingType(sent.command.type)) continue;
    const { result } = sent;
    if (result === null || result.outcome !== 'rejected') return null;
    return { command: sent.command.type, reason: result.reason };
  }
  return null;
}

/** A refusal in words, for example "Issue code was refused: a call is linked to this lane." */
export function pairingRefusalText(refusal: PairingRefusal): string {
  return `${PAIRING_COMMAND_WORDS[refusal.command]} was refused: ${REASON_WORDS[refusal.reason]}.`;
}
