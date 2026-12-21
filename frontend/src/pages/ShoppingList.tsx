import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import { ShoppingCartIcon } from 'lucide-react'
import { CheckboxField } from '@/components/CheckboxField'
import { WeekPicker } from '@/components/WeekPicker'
import { Button } from '@/components/ui/button'
import { useLocale } from '@/hooks/useLocale'
import { usePersistedFlag } from '@/hooks/usePersistedFlag'
import { groupItemsByCategory, hideCheckedItems } from '@/lib/shoppingCategories'
import { formatIsoTimeOrDateTime, formatKroner, formatWeekId } from '@/lib/format'
import { formatLoadErrorMessage } from '@/lib/loadErrors'
import { isWeekId } from '@/lib/week-id'
import { AddItemForm } from './shopping-list/AddItemForm'
import { CategorySection } from './shopping-list/CategorySection'
import { CompleteTripDialog } from './shopping-list/CompleteTripDialog'
import { CompletedTrips, totalSpent } from './shopping-list/CompletedTrips'
import {
  buildShoppingListCsv,
  buildShoppingListTxt,
  downloadFile,
} from './shopping-list/exportShoppingList'
import { MoveToNextWeekDialog } from './shopping-list/MoveToNextWeekDialog'
import { useShoppingList } from './shopping-list/useShoppingList'
import { useShoppingWeek } from './shopping-list/useShoppingWeek'

const HIDE_CHECKED_KEY = 'shoppingList.hideChecked'

export default function ShoppingList() {
  const { t } = useTranslation()
  const locale = useLocale()
  // The viewed week lives in the URL (?week=) so push-notification deep links
  // land on the right list (design #104 D5/D6); without a valid param the page
  // picks the week itself — next week, or this week when next week is empty.
  const [searchParams, setSearchParams] = useSearchParams()
  const paramWeek = searchParams.get('week')
  const pinnedWeek = isWeekId(paramWeek) ? paramWeek : null
  const { weekId, resolving } = useShoppingWeek(pinnedWeek)
  const setWeekId = (week: string) => setSearchParams({ week }, { replace: true })
  const [hideChecked, setHideChecked] = usePersistedFlag(HIDE_CHECKED_KEY)
  const {
    items,
    trips,
    carryOvers,
    nextWeekId,
    loading,
    error,
    adding,
    status,
    approvedByEmail,
    approvedAt,
    readyByEmail,
    readyAt,
    toggleChecked,
    changeCategory,
    editItem,
    addItem,
    deleteItem,
    approve,
    markReady,
    reopen,
    completeTrip,
    undoTrip,
    setTripCost,
    moveRemainingToNextWeek,
  } = useShoppingList(weekId)
  const [completing, setCompleting] = useState(false)
  const [confirmingMove, setConfirmingMove] = useState(false)
  // Confirmation of the last move, shown only while its week is in view.
  const [moved, setMoved] = useState<{ fromWeek: string; toWeek: string; count: number } | null>(
    null,
  )

  const groups = items ? groupItemsByCategory(items) : []
  // Exports always cover the full list; only the rendered sections are filtered.
  const visibleGroups = hideChecked ? hideCheckedItems(groups) : groups

  const exportText = () => {
    downloadFile(
      `shopping-list-${weekId}.txt`,
      buildShoppingListTxt(t('shoppingList.exportTitle', { weekId }), groups, (group) =>
        t(`shoppingList.categories.${group.category}`),
      ),
      'text/plain',
    )
  }

  const exportCsv = () => {
    if (!items) return
    downloadFile(`shopping-list-${weekId}.csv`, buildShoppingListCsv(items), 'text/csv')
  }

  const total = items?.length ?? 0
  const checkedCount = items?.filter((item) => item.checked).length ?? 0
  const remainingCount = total - checkedCount
  const boughtCount = trips.reduce((sum, trip) => sum + trip.items.length, 0)
  const movedCount = carryOvers.reduce((sum, move) => sum + move.items.length, 0)
  const movedNotice = moved?.fromWeek === weekId ? moved : null

  const moveRemaining = () => {
    if (!nextWeekId) return
    const fromWeek = weekId
    void moveRemainingToNextWeek().then((count) => {
      if (count > 0) setMoved({ fromWeek, toWeek: nextWeekId, count })
    })
  }
  const spent = totalSpent(trips)
  const shopping = status === 'approved'
  const ready = status === 'ready'

  // "Shopping done" with something in the cart first asks what it came to —
  // the receipt is in hand right now. With nothing checked there is no trip
  // to price, only a claim to release, so it completes straight away.
  const shoppingDone = () => {
    if (checkedCount > 0) setCompleting(true)
    else completeTrip()
  }

  // The card's two actions follow the trip through its life. Primary: claim
  // the trip, then finish it. Secondary: before anything is in the cart, the
  // planner can say the list is complete ("Ready to shop") or take that back;
  // once ticking has started, "Shopping done" is a tap away even without a
  // claim — the quick top-up run is not a ceremony.
  const primaryAction = shopping
    ? { label: t('shoppingList.shoppingDone'), onClick: shoppingDone }
    : { label: t('shoppingList.goShopping'), onClick: approve }
  const secondaryAction = shopping
    ? { label: t('shoppingList.cancelTrip'), onClick: reopen }
    : checkedCount > 0
      ? { label: t('shoppingList.shoppingDone'), onClick: shoppingDone }
      : ready
        ? { label: t('shoppingList.backToEditing'), onClick: reopen }
        : { label: t('shoppingList.readyToShop'), onClick: markReady }

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div>
          <h1 className="mb-1">{t('shoppingList.title')}</h1>
          {(total > 0 || boughtCount > 0 || movedCount > 0) && (
            <p className="text-sm text-muted-foreground">
              {[
                total > 0 ? t('shoppingList.itemCount', { count: total }) : null,
                boughtCount > 0 ? t('shoppingList.boughtThisWeek', { count: boughtCount }) : null,
                movedCount > 0 ? t('shoppingList.movedToNextWeek', { count: movedCount }) : null,
                spent !== null ? t('shoppingList.spentThisWeek', { amount: formatKroner(spent, locale) }) : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </div>
        <WeekPicker value={weekId} onChange={setWeekId} locale={locale} />
      </div>

      {/* One green card carries the whole shared state of the trip: how far the
          list has got, and who — if anyone — is in the shop right now or has
          declared the list ready (design #104 D4). Every action goes through
          the optimistic outbox, so "Shopping done" works with no signal. */}
      {total > 0 && (
        <section
          role={shopping || ready ? 'status' : undefined}
          className="mb-5 flex flex-col gap-4 rounded-2xl bg-primary p-4 text-primary-foreground"
        >
          <div className="flex items-center gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary-foreground/15">
              <ShoppingCartIcon className="size-5" />
            </span>
            <p className="min-w-0 flex-1 font-semibold">{t('shoppingList.inCart')}</p>
            <span className="shrink-0 text-lg font-semibold tabular-nums">
              {t('shoppingList.progress', { checked: checkedCount, total })}
            </span>
          </div>

          {/* Who is out shopping (or who declared the list ready) reads as a
              second line, so a long name can never push the counter around. */}
          {shopping && (
            <p className="-mt-2 text-sm text-primary-foreground/85">
              {t('shoppingList.approvedBanner', {
                email: approvedByEmail ?? '',
                time: approvedAt ? formatIsoTimeOrDateTime(approvedAt, locale) : '',
              })}
            </p>
          )}
          {ready && (
            <p className="-mt-2 text-sm text-primary-foreground/85">
              {t('shoppingList.readyBanner', {
                email: readyByEmail ?? '',
                time: readyAt ? formatIsoTimeOrDateTime(readyAt, locale) : '',
              })}
            </p>
          )}

          <div
            className="h-1.5 overflow-hidden rounded-full bg-primary-foreground/25"
            role="progressbar"
            aria-valuenow={checkedCount}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-label={t('shoppingList.inCart')}
          >
            <div
              className="h-full rounded-full bg-primary-foreground transition-[width] duration-300 ease-out"
              style={{ width: `${total > 0 ? (checkedCount / total) * 100 : 0}%` }}
            />
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button
              onClick={primaryAction.onClick}
              className="h-11 w-full rounded-full bg-primary-foreground px-6 text-primary hover:bg-primary-foreground/90 sm:w-fit"
            >
              {primaryAction.label}
            </Button>
            <Button
              variant="ghost"
              onClick={secondaryAction.onClick}
              className="h-11 w-full rounded-full border border-primary-foreground/40 px-6 text-primary-foreground hover:bg-primary-foreground/10 hover:text-primary-foreground sm:w-fit"
            >
              {secondaryAction.label}
            </Button>
          </div>
        </section>
      )}

      {movedNotice && (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-muted px-4 py-3 text-sm"
        >
          <p className="min-w-0 flex-1">
            {t('shoppingList.movedNotice', {
              count: movedNotice.count,
              week: formatWeekId(movedNotice.toWeek, locale),
            })}
          </p>
          <Button
            variant="secondary"
            onClick={() => {
              setMoved(null)
              setWeekId(movedNotice.toWeek)
            }}
            className="h-9 rounded-full px-4"
          >
            {t('shoppingList.openNextWeek')}
          </Button>
        </div>
      )}

      {error && (
        <p role="status" className="mb-4 text-sm text-muted-foreground">
          {formatLoadErrorMessage(error, t)}
        </p>
      )}
      {resolving || (loading && !items) ? (
        <p>{t('shoppingList.loading')}</p>
      ) : (
        <div className="space-y-4">
          {groups.length > 0 ? (
            <>
              <CheckboxField
                label={t('shoppingList.hideChecked')}
                checked={hideChecked}
                onCheckedChange={setHideChecked}
              />
              {visibleGroups.length > 0 ? (
                visibleGroups.map((group) => (
                  <CategorySection
                    key={group.category}
                    group={group}
                    onToggle={toggleChecked}
                    onChangeCategory={changeCategory}
                    onEdit={editItem}
                    onDelete={deleteItem}
                  />
                ))
              ) : (
                <p>{t('shoppingList.allCheckedHidden')}</p>
              )}
            </>
          ) : (
            <p>
              {/* An empty open list means two different things: nothing planned
                  yet, or everything already bought on this week's trips. */}
              <Trans
                i18nKey={
                  trips.length > 0
                    ? 'shoppingList.allBought'
                    : carryOvers.length > 0
                      ? 'shoppingList.allMoved'
                      : 'shoppingList.noIngredients'
                }
                components={{ 1: <Link to="/meal-plan" /> }}
              />
            </p>
          )}
          {/* Add item sits at the end of the list, where you can see where the
              new row will land — not behind a button in the tab bar. */}
          <AddItemForm onAdd={addItem} adding={adding} />
          {groups.length > 0 && (
            <p className="flex flex-wrap gap-2">
              {/* Whatever didn't get bought this week can follow along to the
                  next one instead of being re-added by hand. */}
              {remainingCount > 0 && nextWeekId && (
                <Button
                  onClick={() => setConfirmingMove(true)}
                  variant="secondary"
                  className="h-10 rounded-full px-4"
                >
                  {t('shoppingList.moveRemaining')}
                </Button>
              )}
              <Button onClick={exportText} variant="secondary" className="h-10 rounded-full px-4">
                {t('shoppingList.exportTxt')}
              </Button>
              <Button onClick={exportCsv} variant="secondary" className="h-10 rounded-full px-4">
                {t('shoppingList.exportCsv')}
              </Button>
            </p>
          )}
          <CompletedTrips trips={trips} onUndo={undoTrip} onSetCost={setTripCost} />
        </div>
      )}
      <CompleteTripDialog
        open={completing}
        onOpenChange={setCompleting}
        itemCount={checkedCount}
        onComplete={completeTrip}
      />
      <MoveToNextWeekDialog
        open={confirmingMove}
        onOpenChange={setConfirmingMove}
        itemCount={remainingCount}
        nextWeekLabel={nextWeekId ? formatWeekId(nextWeekId, locale) : ''}
        onConfirm={moveRemaining}
      />
    </div>
  )
}
