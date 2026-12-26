/**
 * Cordis may return a new proxy on every method read. Compare the installed
 * data property itself and restore its exact descriptor (or inheritance).
 * If a later plugin captured our wrapper, retire it in place as well: it
 * must never call back into a disposed service or a closed storage domain.
 */
export function installServiceGuard<Key extends string, Args extends unknown[], Result>(
  service: Record<Key, (...args: Args) => Result>,
  key: Key,
  guard: (...args: Args) => Result,
): () => void {
  const own = Object.getOwnPropertyDescriptor(service, key)
  const original = service[key]
  let current = guard
  function wrapper(this: unknown, ...args: Args): Result {
    return current.apply(this, args)
  }
  service[key] = wrapper
  return () => {
    current = original
    if (Object.getOwnPropertyDescriptor(service, key)?.value !== wrapper) return
    if (own) Object.defineProperty(service, key, own)
    else Reflect.deleteProperty(service, key)
  }
}
