import { type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import { holdUnsavedWork } from '@/lib/unsavedWork'
import { getLocalRecipe } from '@/local/db'
import { pullRecipe } from '@/local/pullDemand'
import { useBackgroundPull } from '@/local/useBackgroundPull'
import { useLocal } from '@/local/useLocal'
import type { Ingredient, RecipeDoc } from '@/types'

const emptyDoc: RecipeDoc = {
  name: '',
  description: '',
  sourceUrl: null,
  sourceName: null,
  ingredients: [],
  steps: [],
  servings: 4,
  tags: [],
  photo: null,
}

export function useRecipeFormState(id: string | undefined) {
  const [doc, setDocState] = useState<RecipeDoc>(emptyDoc)
  const [submitError, setSubmitError] = useState<string | null>(null)
  /** Once the user edits, background store updates must not clobber the form. */
  const editedRef = useRef(false)
  /**
   * A draft lives only in this component's state, so silent re-auth must not
   * reload the page out from under it. Held from the first edit until the form
   * is left or reset; re-auth takes that release as its break.
   */
  const unsavedHold = useRef<(() => void) | null>(null)
  const releaseUnsaved = useCallback(() => {
    unsavedHold.current?.()
    unsavedHold.current = null
  }, [])
  useEffect(() => releaseUnsaved, [releaseUnsaved])

  const { data: localRecipe, loading: localLoading } = useLocal(
    () => getLocalRecipe(id ?? ''),
    ['recipes'],
    [id],
    { enabled: !!id },
  )
  const { error: pullError } = useBackgroundPull(
    () => pullRecipe(id ?? ''),
    [id],
    { enabled: !!id },
  )

  const loading = localLoading
  // Never offer a blank replacement for an existing recipe we haven't read.
  const unavailable = !!id && localRecipe == null
  const error = submitError

  useEffect(() => {
    editedRef.current = false
    releaseUnsaved()
    if (!id) setDocState(emptyDoc)
  }, [id, releaseUnsaved])

  useEffect(() => {
    if (localRecipe && !editedRef.current) setDocState(localRecipe.doc)
  }, [localRecipe])

  const setDoc = useCallback((next: SetStateAction<RecipeDoc>) => {
    editedRef.current = true
    unsavedHold.current ??= holdUnsavedWork()
    setDocState(next)
  }, [])

  const update = useCallback((patch: Partial<RecipeDoc>) => {
    setDoc((d) => ({ ...d, ...patch }))
  }, [setDoc])

  const addIngredient = useCallback(() => {
    setDoc((d) => ({
      ...d,
      ingredients: [...d.ingredients, { name: '', quantity: '', unit: '' }],
    }))
  }, [setDoc])

  const updateIngredient = useCallback((i: number, patch: Partial<Ingredient>) => {
    setDoc((d) => ({
      ...d,
      ingredients: d.ingredients.map((ing, j) =>
        j === i ? { ...ing, ...patch } : ing
      ),
    }))
  }, [setDoc])

  const removeIngredient = useCallback((i: number) => {
    setDoc((d) => ({
      ...d,
      ingredients: d.ingredients.filter((_, j) => j !== i),
    }))
  }, [setDoc])

  const moveIngredient = useCallback((from: number, to: number) => {
    setDoc((d) => {
      const last = d.ingredients.length - 1
      if (from === to || from < 0 || to < 0 || from > last || to > last) return d
      const ingredients = [...d.ingredients]
      const [moved] = ingredients.splice(from, 1)
      ingredients.splice(to, 0, moved)
      return { ...d, ingredients }
    })
  }, [setDoc])

  const addStep = useCallback(() => {
    setDoc((d) => ({ ...d, steps: [...d.steps, ''] }))
  }, [setDoc])

  const updateStep = useCallback((i: number, value: string) => {
    setDoc((d) => ({
      ...d,
      steps: d.steps.map((s, j) => (j === i ? value : s)),
    }))
  }, [setDoc])

  const removeStep = useCallback((i: number) => {
    setDoc((d) => ({
      ...d,
      steps: d.steps.filter((_, j) => j !== i),
    }))
  }, [setDoc])

  return {
    doc,
    setDoc,
    loading,
    unavailable,
    pullError,
    error,
    setError: setSubmitError,
    releaseUnsaved,
    update,
    addIngredient,
    updateIngredient,
    removeIngredient,
    moveIngredient,
    addStep,
    updateStep,
    removeStep,
  }
}
