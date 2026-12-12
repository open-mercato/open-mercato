'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Button } from '@open-mercato/ui/primitives/button'

export function DataExitLoadError({ label, onRetry }: { label: string; onRetry: () => void }) {
  const t = useT()
  return (
    <ErrorMessage
      label={label}
      action={
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          {t('data_exit.actions.retry', 'Retry')}
        </Button>
      }
    />
  )
}
