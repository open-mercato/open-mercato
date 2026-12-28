import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { HelpTip } from '@open-mercato/ui/backend/HelpTip'
import { Button } from '@open-mercato/ui/primitives/button'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'

type LastContactedFactProps = {
  variant: 'header' | 'highlight'
  value: string | null | undefined
  unavailable?: boolean
  onRetry?: () => void
}

export function LastContactedFact({ variant, value, unavailable, onRetry }: LastContactedFactProps) {
  const translate = useT()
  const locale = useLocale()
  if (value === undefined) return null

  const label = translate('customers.lastContacted.label', 'Last contacted')
  const heading = (
    <span className="inline-flex items-center gap-1">
      {label}
      <HelpTip
        title={label}
        body={translate('customers.lastContacted.help', 'Latest completed call, email or meeting you can see')}
      />
    </span>
  )
  const content = unavailable ? (
    <span className="inline-flex items-center gap-2">
      {translate('customers.lastContacted.unavailable', "Couldn't refresh")}
      <Button type="button" size="sm" variant="outline" onClick={onRetry} disabled={!onRetry}>
        {translate('customers.lastContacted.retry', 'Retry')}
      </Button>
    </span>
  ) : formatDisplayDate(value, locale) ?? '—'

  if (variant === 'highlight') {
    return (
      <div className="rounded-lg border border-border p-4">
        <p className="text-xs text-muted-foreground">{heading}</p>
        <p className="break-words text-sm text-foreground">{content}</p>
      </div>
    )
  }

  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{heading}</dt>
      <dd className="mt-1 text-sm text-foreground">{content}</dd>
    </div>
  )
}
