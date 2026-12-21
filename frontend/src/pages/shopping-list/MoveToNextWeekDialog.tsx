import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

type MoveToNextWeekDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** How many unchecked items are about to move. */
  itemCount: number
  /** The week they move to, as the week picker would label it. */
  nextWeekLabel: string
  onConfirm: () => void
}

/**
 * Confirms "Move remaining to next week": the items leave this week's list,
 * so it is said out loud before it happens — but it is one tap, since the
 * moved items stay editable (and deletable) on next week's list.
 */
export function MoveToNextWeekDialog({
  open,
  onOpenChange,
  itemCount,
  nextWeekLabel,
  onConfirm,
}: MoveToNextWeekDialogProps) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton>
        <DialogHeader>
          <DialogTitle>{t('shoppingList.moveDialog.title')}</DialogTitle>
          <DialogDescription>
            {t('shoppingList.moveDialog.description', { count: itemCount, week: nextWeekLabel })}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            className="h-11 rounded-full px-5"
          >
            {t('shoppingList.moveDialog.cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => {
              onConfirm()
              onOpenChange(false)
            }}
            className="h-11 rounded-full px-6"
          >
            {t('shoppingList.moveDialog.confirm', { count: itemCount })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
