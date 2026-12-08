/**
 * A deep copy of plain data (objects, arrays and primitives), frozen at every level. The input is
 * never frozen or changed, so a caller's object stays its own.
 */
export function frozenCopy<T>(value: T): T {
  return copyOf(value) as T;
}

function copyOf(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return Object.freeze(items.map(copyOf));
  }
  if (typeof value === 'object' && value !== null) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = copyOf(item);
    }
    return Object.freeze(copy);
  }
  return value;
}
