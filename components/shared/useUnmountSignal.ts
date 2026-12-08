'use client'

import { useCallback, useEffect, useRef } from 'react'

/**
 * Returns a getter for a signal that aborts when the component unmounts: a write waiting to be
 * resent after a 429 gives up, and nothing else is requested or put in state. The controller is
 * made in the effect, not during render: in StrictMode React mounts, unmounts and mounts again, and
 * one made during render would stay aborted. A call before the effect (rare) makes the controller,
 * and the effect adopts it.
 */
export function useUnmountSignal(): () => AbortSignal {
  const ref = useRef<AbortController | null>(null)
  useEffect(() => {
    const ctrl = ref.current && !ref.current.signal.aborted ? ref.current : new AbortController()
    ref.current = ctrl
    return () => ctrl.abort()
  }, [])
  return useCallback(() => (ref.current ??= new AbortController()).signal, [])
}
