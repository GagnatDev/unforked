import { useCallback, useEffect, useState } from 'react'
import { readStored, removeStored, writeStored } from '@/lib/storage'

export type StepChecklist = {
  checkedSteps: boolean[]
  toggleStep: (idx: number) => void
  resetProgress: () => void
}

/**
 * Persists per-step completion for a recipe's steps under `storageKey`.
 * When `storageKey` is null or there are no steps, nothing is read/written from storage.
 */
export function useStepChecklist(steps: string[], storageKey: string | null): StepChecklist {
  const [checkedSteps, setCheckedSteps] = useState<boolean[]>([])

  // Stable across fresh `[]` references with the same step text (avoids hydrate effect loops in tests).
  const stepsKey = steps.join('\u0000')

  // biome-ignore lint/correctness/useExhaustiveDependencies: `steps` is tracked via stepsKey to avoid unstable [] identity loops
  useEffect(() => {
    if (!storageKey || steps.length === 0) {
      setCheckedSteps(steps.map(() => false))
      return
    }
    const raw = readStored(storageKey)
    if (!raw) {
      setCheckedSteps(steps.map(() => false))
      return
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) {
        setCheckedSteps(steps.map(() => false))
        return
      }
      const next = steps.map((_, i) => Boolean(parsed[i]))
      setCheckedSteps(next)
    } catch {
      // Corrupt JSON: start over rather than trusting it.
      setCheckedSteps(steps.map(() => false))
    }
  }, [storageKey, stepsKey])

  useEffect(() => {
    if (!storageKey) return
    writeStored(storageKey, JSON.stringify(checkedSteps))
  }, [storageKey, checkedSteps])

  const toggleStep = useCallback((idx: number) => {
    setCheckedSteps((prev) => prev.map((v, i) => (i === idx ? !v : v)))
  }, [])

  const resetProgress = useCallback(() => {
    setCheckedSteps(steps.map(() => false))
    if (storageKey) removeStored(storageKey)
  }, [steps, storageKey])

  return { checkedSteps, toggleStep, resetProgress }
}
