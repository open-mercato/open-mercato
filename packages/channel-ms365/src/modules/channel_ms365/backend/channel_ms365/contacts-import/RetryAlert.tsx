import * as React from 'react'
import { RefreshCw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'

export type RetryAlertProps = {
  message: string
  retryAt: number
  onRetry: () => void
}

export function RetryAlert({ message, retryAt, onRetry }: RetryAlertProps) {
  const t = useT()
  const [waiting, setWaiting] = React.useState(() => retryAt > Date.now())

  React.useEffect(() => {
    const delay = retryAt - Date.now()
    if (delay <= 0) {
      setWaiting(false)
      return
    }
    setWaiting(true)
    const timer = setTimeout(() => setWaiting(false), delay)
    return () => clearTimeout(timer)
  }, [retryAt])

  return (
    <Alert
      status="warning"
      data-testid="contacts-import-retry"
      action={(
        <Button type="button" variant="outline" size="sm" disabled={waiting} onClick={onRetry}>
          <RefreshCw aria-hidden="true" />
          {t('channel_ms365.contactsImport.actions.retry', 'Try again')}
        </Button>
      )}
    >
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}
