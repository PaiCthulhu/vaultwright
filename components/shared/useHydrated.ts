'use client'

import { useSyncExternalStore } from 'react'

const noSubscribe = () => () => {}

/**
 * False on the server and during hydration, true afterwards. For what only the browser knows (the
 * theme, the local time zone) and so can't be in the server's HTML: rendering it right away would
 * be a hydration error. A component mounted after hydration gets true on its first render.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(noSubscribe, () => true, () => false)
}
