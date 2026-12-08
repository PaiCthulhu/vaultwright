/**
 * The browser's `localStorage` and `sessionStorage` as a store for React's `useSyncExternalStore`.
 *
 * A component reads a key with `readStorage` as its snapshot and subscribes with `subscribeStorage`;
 * the server snapshot is the component's own (the server has no storage). A write made through
 * `writeStorage` reaches every subscriber in this tab, and the browser's `storage` event brings the
 * writes of other tabs. Subscribers are not told which key changed: each one reads its key again,
 * and an equal string is no change.
 */

export type StorageArea = 'local' | 'session'

const listeners = new Set<() => void>()

function storage(area: StorageArea): Storage {
  return area === 'local' ? window.localStorage : window.sessionStorage
}

export function subscribeStorage(onChange: () => void): () => void {
  listeners.add(onChange)
  window.addEventListener('storage', onChange)
  return () => {
    listeners.delete(onChange)
    window.removeEventListener('storage', onChange)
  }
}

export function readStorage(area: StorageArea, key: string): string | null {
  return storage(area).getItem(key)
}

export function writeStorage(area: StorageArea, key: string, value: string): void {
  storage(area).setItem(key, value)
  for (const listener of [...listeners]) listener()
}
