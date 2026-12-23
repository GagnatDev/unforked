import { type DependencyList, useEffect, useState } from 'react'

import { mapAsyncCatchError } from '@/lib/loadErrors'

function isAbortError(e: unknown): boolean {
  if (e instanceof DOMException && e.name === 'AbortError') return true
  if (
    typeof e === 'object' &&
    e !== null &&
    'name' in e &&
    (e as { name: string }).name === 'AbortError'
  ) {
    return true
  }
  return false
}

export type UseAsyncOptions = {
  /** When false, the factory is not run and loading/error/data are cleared. */
  enabled?: boolean
  /**
   * When true, previous `data` is kept until the next request succeeds (no empty flash).
   * Use for refetch flows where the UI should stay populated while loading.
   */
  keepPreviousData?: boolean
}

export type UseAsyncResult<T> = {
  data: T | null
  loading: boolean
  error: string | null
  errorStatus: number | null
}

/**
 * Runs an async factory when dependencies change and cancels the previous run via
 * {@link AbortSignal}. Use this for page-level data loading instead of one-off
 * `useEffect` + `cancelled` flags.
 */
export function useAsync<T>(
  factory: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList,
  options?: UseAsyncOptions,
): UseAsyncResult<T> {
  const enabled = options?.enabled ?? true
  const keepPreviousData = options?.keepPreviousData ?? false
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(() => enabled)
  const [error, setError] = useState<string | null>(null)
  const [errorStatus, setErrorStatus] = useState<number | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: the caller-supplied deps array is the contract
  useEffect(() => {
    if (!enabled) {
      setData(null)
      setError(null)
      setErrorStatus(null)
      setLoading(false)
      return
    }

    const ac = new AbortController()
    const { signal } = ac

    setLoading(true)
    setError(null)
    setErrorStatus(null)
    if (!keepPreviousData) {
      setData(null)
    }

    factory(signal)
      .then((value) => {
        if (signal.aborted) return
        setData(value)
      })
      .catch((e) => {
        if (signal.aborted || isAbortError(e)) return
        setError(mapAsyncCatchError(e))
        setErrorStatus(typeof e?.status === 'number' ? e.status : null)
      })
      .finally(() => {
        if (signal.aborted) return
        setLoading(false)
      })

    return () => {
      ac.abort()
    }
  }, [enabled, keepPreviousData, ...deps])

  return { data, loading, error, errorStatus }
}
