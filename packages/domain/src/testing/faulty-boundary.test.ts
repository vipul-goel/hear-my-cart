import { describe, expect, it } from 'vitest';
import domainPackage from '../../package.json' with { type: 'json' };
import * as basket from '../basket/index.js';
import * as catalog from '../catalog/index.js';
import * as commands from '../commands/index.js';
import * as effects from '../effects.js';
import * as events from '../events/index.js';
import * as executor from '../executor/index.js';
import * as root from '../index.js';
import * as kernel from '../kernel/index.js';
import * as lane from '../lane/index.js';
import * as money from '../money/index.js';
import * as pairing from '../pairing/index.js';
import * as reconcile from '../reconcile/index.js';
import * as requests from '../requests/index.js';
import { createFaultyRegister } from './faulty.js';
import * as testing from './index.js';

/** Every production entry point of the package, by its path in the package's export map. */
const ENTRY_POINTS: Readonly<Record<string, object>> = {
  '.': root,
  './kernel': kernel,
  './money': money,
  './effects': effects,
  './catalog': catalog,
  './basket': basket,
  './commands': commands,
  './executor': executor,
  './requests': requests,
  './reconcile': reconcile,
  './pairing': pairing,
  './events': events,
  './lane': lane,
};

/** The modules the root entry point gathers, each as a namespace. */
const ROOT_MODULES = [
  'kernel',
  'money',
  'effects',
  'catalog',
  'basket',
  'commands',
  'executor',
  'requests',
  'reconcile',
  'pairing',
  'events',
  'lane',
];

/** How deep to follow properties from an entry point: entry, namespace, export, two levels in. */
const MAX_DEPTH = 4;

/**
 * Every value reachable from `value` through the own properties of objects, with its path.
 * Functions are not looked into.
 */
function reachable(
  value: unknown,
  path: string,
  depth = 0,
  seen = new Set<unknown>(),
): [string, unknown][] {
  const found: [string, unknown][] = [[path, value]];
  if (typeof value !== 'object' || value === null || seen.has(value) || depth >= MAX_DEPTH) {
    return found;
  }
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const child: unknown = Reflect.get(value, key);
    found.push(...reachable(child, `${path}.${String(key)}`, depth + 1, seen));
  }
  return found;
}

describe('the fault-injecting register stays in test support', () => {
  it('[T08] the testing entry point exports it', () => {
    expect(typeof createFaultyRegister).toBe('function');
    expect(testing.createFaultyRegister).toBe(createFaultyRegister);
  });

  it('[T08] no production entry point exposes it under any name, nor a testing namespace', () => {
    const testSupport = new Set<unknown>(
      Object.values(testing).filter((value) => typeof value === 'function'),
    );
    expect(testSupport.has(createFaultyRegister)).toBe(true);

    let checked = 0;
    for (const [name, entry] of Object.entries(ENTRY_POINTS)) {
      for (const [path, value] of reachable(entry, name)) {
        expect(testSupport.has(value), path).toBe(false);
        checked += 1;
      }
      expect(Object.keys(entry), name).not.toContain('testing');
      expect(Object.keys(entry), name).not.toContain('createFaultyRegister');
    }
    expect(checked).toBeGreaterThan(100);
    expect(Object.keys(root).sort()).toEqual([...ROOT_MODULES].sort());
  });

  it('[T08] the package has no other entry point, and only ./testing leads into test support', () => {
    const exportMap: Readonly<Record<string, string>> = domainPackage.exports;
    expect(Object.keys(exportMap).sort()).toEqual(
      [...Object.keys(ENTRY_POINTS), './testing'].sort(),
    );
    expect(exportMap['./testing']).toBe('./src/testing/index.ts');
    for (const [path, target] of Object.entries(exportMap)) {
      if (path !== './testing') expect(target.startsWith('./src/testing/'), path).toBe(false);
    }
  });
});
