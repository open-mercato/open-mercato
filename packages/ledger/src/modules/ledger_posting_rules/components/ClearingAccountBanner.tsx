'use client'

import * as React from 'react'
import Link from 'next/link'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { unwrapSettingsResult } from '../lib/settingsResponse'

export function ClearingAccountBanner({ clearingAccountId }: { clearingAccountId?: string | null }) {
  const t = useT()
  const [fetched, setFetched] = React.useState<string | null | undefined>(undefined)

  React.useEffect(() => {
    if (clearingAccountId !== undefined) return
    let cancelled = false
    apiCall('/api/ledger_posting_rules/settings')
      .then((response) => {
        const settings = response.ok ? unwrapSettingsResult(response.result) : null
        if (!cancelled && settings) setFetched(settings.clearingAccountId)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [clearingAccountId])

  const value = clearingAccountId !== undefined ? clearingAccountId : fetched
  if (value === undefined || value) return null

  return (
    <Alert status="warning" className="mb-4">
      <AlertTitle>{t('ledger_posting_rules.banner.clearingAccountMissing.title', 'Clearing account not configured')}</AlertTitle>
      <AlertDescription>
        {t(
          'ledger_posting_rules.banner.clearingAccountMissing.body',
          'The posting rules configuration is incomplete until the clearing account is set. These rules are configuration for a future reclassification engine; saving them does not reclassify any postings yet.',
        )}{' '}
        <Link href="/backend/ledger_posting_rules/settings" className="underline">
          {t('ledger_posting_rules.banner.clearingAccountMissing.action', 'Open posting rules settings')}
        </Link>
      </AlertDescription>
    </Alert>
  )
}
