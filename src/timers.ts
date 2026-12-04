/** Timer handle type that works on Node and Workers (where timers are plain numbers). */
export type Timer = ReturnType<typeof setTimeout>;

/** Lets a Node process exit even while this timer is pending. No-op on runtimes without unref. */
export function unref<T>(t: T): T {
  (t as { unref?: () => void }).unref?.();
  return t;
}
