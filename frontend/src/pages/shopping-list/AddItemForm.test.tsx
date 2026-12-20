import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { AddItemForm } from './AddItemForm'

afterEach(() => {
  cleanup()
})

describe('AddItemForm', () => {
  const label = () => i18n.t('shoppingList.addItem')

  it('clears the input and keeps it focused after adding an item', async () => {
    const onAdd = vi.fn().mockResolvedValue(true)
    render(<AddItemForm onAdd={onAdd} adding={false} />)
    const input = screen.getByRole('textbox', { name: label() })

    fireEvent.change(input, { target: { value: 'Coffee' } })
    fireEvent.click(screen.getByRole('button', { name: label() }))

    await waitFor(() => expect((input as HTMLInputElement).value).toBe(''))
    expect(onAdd).toHaveBeenCalledWith('Coffee')
    expect(document.activeElement).toBe(input)
  })

  it('keeps the text and focus when adding fails', async () => {
    const onAdd = vi.fn().mockResolvedValue(false)
    render(<AddItemForm onAdd={onAdd} adding={false} />)
    const input = screen.getByRole('textbox', { name: label() })

    fireEvent.change(input, { target: { value: 'Soap' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => expect(onAdd).toHaveBeenCalledWith('Soap'))
    expect((input as HTMLInputElement).value).toBe('Soap')
    await waitFor(() => expect(document.activeElement).toBe(input))
  })
})
