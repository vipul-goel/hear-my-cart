import { describe, expect, it } from 'vitest';

import { DTMF_KEYS } from '../types.js';
import { observedShapeOf } from './index.js';
import { MAX_FIELD_NAMES } from './observed.js';

const EMPTY = { reportedType: null, fieldNames: [] };

describe('[F08] the reported type', () => {
  it('[F08] is the own type when it is 1 to 32 ASCII letters, and null otherwise', () => {
    const cases: [unknown, string | null][] = [
      ['dtmf', 'dtmf'],
      ['sendDigits', 'sendDigits'],
      ['a'.repeat(32), 'a'.repeat(32)],
      ['a'.repeat(33), null],
      ['', null],
      ['dtmf5', null],
      ['5', null],
      ['*', null],
      ['#', null],
      ['send-digits', null],
      ['send_digits', null],
      [' dtmf', null],
      ['café', null],
      ['ａ', null],
      [5, null],
      [null, null],
      [true, null],
      [{}, null],
      [['dtmf'], null],
    ];
    for (const [type, expected] of cases) {
      expect(observedShapeOf({ type }).reportedType, JSON.stringify(type)).toBe(expected);
    }
    expect(observedShapeOf({ name: 'x' }).reportedType).toBeNull();
  });

  it('[F08] never takes an inherited type', () => {
    const parent = Object.create(null, { type: { value: 'dtmf' } }) as object;
    const inherits = Object.create(parent) as object;
    expect(observedShapeOf(inherits)).toEqual(EMPTY);
    const withoutOwn = Object.create(null) as Record<string, unknown>;
    withoutOwn.name = 'n';
    expect(observedShapeOf(withoutOwn)).toEqual({ reportedType: null, fieldNames: ['name'] });
    // Even a type planted on Object.prototype is not read.
    Object.defineProperty(Object.prototype, 'type', {
      value: 'planted',
      configurable: true,
      enumerable: true,
      writable: true,
    });
    try {
      expect(observedShapeOf({ name: 'n' })).toEqual({ reportedType: null, fieldNames: ['name'] });
    } finally {
      delete (Object.prototype as Record<string, unknown>).type;
    }
  });
});

describe('[F08] the field names', () => {
  it('[F08] keeps own names of 1 to 40 ASCII letters, sorted in code-unit order', () => {
    const value = {
      zeta: 1,
      Alpha: 2,
      alpha: 3,
      B: 4,
      ['a'.repeat(40)]: 5,
      ['b'.repeat(41)]: 6,
      digit5: 7,
      'field-name': 8,
      field_name: 9,
      'two words': 10,
      '': 11,
      café: 12,
      ['ａ']: 13,
    };
    expect(observedShapeOf(value).fieldNames).toEqual([
      'Alpha',
      'B',
      'a'.repeat(40),
      'alpha',
      'zeta',
    ]);
  });

  it('[F08] keeps at most 32 names: the first 32 after sorting', () => {
    const names = Array.from({ length: 40 }, (_, index) =>
      String.fromCharCode(97 + (index % 26)).repeat(1 + Math.floor(index / 26)),
    );
    const value = Object.fromEntries(names.map((name) => [name, true]));
    const expected = [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    expect(observedShapeOf(value).fieldNames).toEqual(expected.slice(0, MAX_FIELD_NAMES));
    expect(observedShapeOf(value).fieldNames).toHaveLength(32);
  });

  it('[F08] leaves out __proto__ and keeps constructor and toString as plain names', () => {
    const value = JSON.parse('{"__proto__":1,"constructor":2,"toString":3,"type":"x"}') as unknown;
    expect(observedShapeOf(value)).toEqual({
      reportedType: 'x',
      fieldNames: ['constructor', 'toString', 'type'],
    });
  });

  it('[F08] accepts an object with no prototype', () => {
    const value = Object.create(null) as Record<string, unknown>;
    value.type = 'info';
    value.name = 'n';
    expect(observedShapeOf(value)).toEqual({ reportedType: 'info', fieldNames: ['name', 'type'] });
  });
});

describe('[F08] anything that is not a plain object', () => {
  it('[F08] has an empty shape', () => {
    class Message {
      readonly type = 'dtmf';
    }
    const values: unknown[] = [
      undefined,
      null,
      5,
      'dtmf',
      true,
      Symbol('x'),
      [],
      [{ type: 'dtmf' }],
      Object.assign([], { type: 'dtmf' }),
      new Map([['type', 'dtmf']]),
      new Date(0),
      new Message(),
      () => 'dtmf',
      Object.create({ type: 'dtmf' }),
    ];
    for (const value of values) expect(observedShapeOf(value)).toEqual(EMPTY);
  });
});

describe('[F08] the shape reads names only', () => {
  it('[F08] never runs a getter, a proxy trap or any other value code', () => {
    let calls = 0;
    const value = {};
    Object.defineProperty(value, 'type', {
      enumerable: true,
      get() {
        calls += 1;
        return 'dtmf';
      },
    });
    Object.defineProperty(value, 'other', {
      enumerable: true,
      get() {
        calls += 1;
        throw new Error('read');
      },
    });
    expect(observedShapeOf(value)).toEqual({ reportedType: null, fieldNames: ['other', 'type'] });

    const handler: ProxyHandler<object> = new Proxy(
      {},
      {
        get() {
          return () => {
            calls += 1;
            throw new Error('trap');
          };
        },
      },
    );
    expect(observedShapeOf(new Proxy({ type: 'dtmf' }, handler))).toEqual(EMPTY);
    expect(calls).toBe(0);
  });

  it('[F08] never copies a value other than the type', () => {
    const shape = observedShapeOf({ type: 'thing', name: 'markervalue', count: 5, list: ['x'] });
    expect(JSON.stringify(shape)).not.toContain('markervalue');
    expect(shape).toEqual({ reportedType: 'thing', fieldNames: ['count', 'list', 'name', 'type'] });
  });

  it('[F08] returns a frozen shape with a frozen list', () => {
    for (const value of [{ type: 'a', b: 1 }, null, []]) {
      const shape = observedShapeOf(value);
      expect(Object.isFrozen(shape)).toBe(true);
      expect(Object.isFrozen(shape.fieldNames)).toBe(true);
    }
  });
});

describe('[T12][T15] a shape can never hold a keypad character', () => {
  it('[T12][T15] holds no digit, star or hash whatever the keys and the type', () => {
    const keypad = [...DTMF_KEYS, '５', '٥'];
    const names = [
      ...keypad,
      ...keypad.map((key) => `digit${key}`),
      ...keypad.map((key) => `${key}${key}`),
      ...keypad.map((key) => `key ${key}`),
      'digit',
      'type',
    ];
    for (const key of keypad) {
      for (const type of [key, `dtmf${key}`, 'dtmf', `${key}dtmf`]) {
        const value = Object.fromEntries(names.map((name) => [name, key]));
        value.type = type;
        const text = JSON.stringify(observedShapeOf(value));
        expect(text, `${key} ${type}`).not.toMatch(/[\p{Nd}*#]/u);
      }
    }
  });
});
