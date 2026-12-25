import type { Basket, RequestCard, RequestId, ServerEvent } from '@hear-my-cart/contracts';

/*
 * What a register's screen shows, from the frames of its socket alone and by the rules of the
 * register protocol (packages/contracts/src/register.ts). Where the page would reconnect because a
 * frame does not fit, the screen keeps a note instead, which fails the test at its end.
 */

/** A frame of one type. */
export type FrameOf<T extends ServerEvent['type']> = Extract<ServerEvent, { readonly type: T }>;

/** The screen of one tab. */
export class RegisterScreen {
  basket: Basket | null = null;
  pairing: FrameOf<'PairingState'> | null = null;
  offer: FrameOf<'PairingOffer'> | null = null;
  sessionExpiresAt: number | null = null;
  /** One card per request ID, oldest first. */
  readonly cards = new Map<RequestId, RequestCard>();
  /** What did not fit: a delta that does not chain, a total that is not the sum of the lines. */
  readonly problems: string[] = [];
  #fresh = true;

  /** A new connection: its first snapshot replaces everything. */
  connecting(): void {
    this.#fresh = true;
  }

  receive(frame: ServerEvent): void {
    switch (frame.type) {
      case 'Snapshot':
        // A later snapshot of the generation held tells the source's health and nothing else, at
        // the revision held or above; one of an earlier generation tells nothing.
        if (
          !this.#fresh &&
          this.basket !== null &&
          frame.basket.generation <= this.basket.generation
        ) {
          const { generation, revision, sourceHealth } = frame.basket;
          if (generation === this.basket.generation && revision >= this.basket.revision) {
            this.basket = { ...this.basket, sourceHealth };
          }
          return;
        }
        if (this.#fresh) {
          this.cards.clear();
          this.sessionExpiresAt = null;
        }
        this.#fresh = false;
        this.basket = frame.basket;
        this.pairing = null;
        this.offer = null;
        this.#checkSum(frame.basket);
        return;
      case 'Delta':
        this.#apply(frame);
        return;
      case 'Card':
      case 'CardUpdate': {
        const { card } = frame;
        const held = this.cards.get(card.requestId);
        if (held === undefined || held.requestVersion <= card.requestVersion) {
          this.cards.set(card.requestId, card);
        }
        return;
      }
      case 'PairingState':
        if (frame.generation !== this.basket?.generation) return;
        this.pairing = frame;
        if (frame.status !== 'confirmed') this.offer = null;
        return;
      case 'PairingOffer':
        if (frame.generation === this.basket?.generation) this.offer = frame;
        return;
      case 'SessionWarning':
        this.sessionExpiresAt = frame.expiresAt;
        return;
      case 'Ack':
      case 'Error':
        return;
    }
  }

  #apply(delta: FrameOf<'Delta'>): void {
    const held = this.basket;
    if (held !== null && delta.generation < held.generation) return;
    if (
      held === null ||
      delta.basketId !== held.id ||
      delta.generation !== held.generation ||
      delta.fromRevision !== held.revision
    ) {
      this.problems.push(
        `a delta from revision ${String(delta.fromRevision)} does not follow revision ` +
          String(held?.revision ?? 'none'),
      );
      return;
    }
    const changed = new Map(delta.lines.map((line) => [line.lineId, line] as const));
    const known = new Set(held.lines.map(({ lineId }) => lineId));
    this.basket = {
      ...held,
      lines: [
        ...held.lines.map((line) => changed.get(line.lineId) ?? line),
        ...delta.lines.filter(({ lineId }) => !known.has(lineId)),
      ],
      revision: delta.revision,
      totalPaise: delta.totalPaise,
      state: delta.state,
    };
    this.#checkSum(this.basket);
  }

  #checkSum({ lines, totalPaise }: Basket): void {
    const sum = lines.reduce((total, line) => total + line.extendedNetPaise, 0);
    if (sum !== totalPaise) this.problems.push('a total that is not the sum of the lines');
  }
}
