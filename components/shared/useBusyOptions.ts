'use client'

import { useCallback } from 'react'
import { useUnmountSignal } from '@/components/shared/useUnmountSignal'
import type { BusyOptions } from '@/lib/retry-busy'

/**
 * Returns a maker of the options for a write resent after a 429 (`BusyOptions`), tied to the
 * component: the wait gives up when it unmounts, and from then on `onWait` no longer reaches the
 * handler, so nothing goes into the state of a component that is gone. Each call takes the handler
 * of that request's wait notice.
 */
export function useBusyOptions(): (onWait: (waiting: boolean) => void) => Required<BusyOptions> {
  const unmounted = useUnmountSignal()
  return useCallback((onWait: (waiting: boolean) => void) => {
    const signal = unmounted()
    return {
      signal,
      onWait: w => {
        if (!signal.aborted) onWait(w)
      },
    }
  }, [unmounted])
}
