import { inspect } from 'node:util';

/** What a secret shows when it is printed, serialised or inspected by accident. */
export const SECRET_PLACEHOLDER = '[secret]';

/**
 * A sensitive configuration value. The value is held in a private field and leaves the object only
 * through `reveal()`. String conversion, `JSON.stringify` and `util.inspect` all show the
 * placeholder, so a configuration object that is logged, printed or serialised by mistake does not
 * carry the value with it.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
    Object.freeze(this);
  }

  /** The value itself. Call this only where the value is used, never to log or print it. */
  reveal(): string {
    return this.#value;
  }

  /** The length of the value, for checks that must not see the value. */
  get length(): number {
    return this.#value.length;
  }

  toString(): string {
    return SECRET_PLACEHOLDER;
  }

  toJSON(): string {
    return SECRET_PLACEHOLDER;
  }

  [Symbol.toPrimitive](): string {
    return SECRET_PLACEHOLDER;
  }

  [inspect.custom](): string {
    return SECRET_PLACEHOLDER;
  }
}
