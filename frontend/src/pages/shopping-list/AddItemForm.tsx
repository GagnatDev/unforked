import { useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { PlusIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

type AddItemFormProps = {
  onAdd: (name: string) => Promise<boolean>
  adding: boolean
}

/**
 * Free-form "add item" input for things no recipe asked for (coffee, soap, …).
 * The input keeps focus after each add so several items can be typed in a row.
 */
export function AddItemForm({ onAdd, adding }: AddItemFormProps) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed || adding) return
    if (await onAdd(trimmed)) setName('')
    inputRef.current?.focus()
  }

  return (
    <form onSubmit={submit} className="flex gap-2">
      <Input
        ref={inputRef}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t('shoppingList.addItemPlaceholder')}
        aria-label={t('shoppingList.addItem')}
        className="h-11 flex-1 rounded-full bg-card"
      />
      <Button
        type="submit"
        size="lg"
        className="h-11 rounded-full px-4"
        disabled={adding || !name.trim()}
        // Keep focus (and the on-screen keyboard) in the input when tapping the button.
        onMouseDown={(e) => e.preventDefault()}
      >
        <PlusIcon data-icon="inline-start" />
        {t('shoppingList.addItem')}
      </Button>
    </form>
  )
}
