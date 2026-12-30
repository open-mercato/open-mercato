"use client"

import * as React from 'react'
import { Share2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useCurrentUserId } from '@open-mercato/ui/backend/utils/useCurrentUserId'
import { Button } from '@open-mercato/ui/primitives/button'
import { RecordShareDialog } from '../../../components/RecordShareDialog'
import { RECORD_SHARES_SHARE_FEATURE, RECORD_SHARES_VIEW_FEATURE } from '../../../lib/recordShareContract'

export const DEAL_SHARE_ENTITY_ID = 'customers:customer_deal'
export const DEAL_SHARE_READ_FEATURE = 'customers.deals.view'
const EFFECTIVE_ACCESS_FEATURE = 'access_scopes.effective_access.view'

type DealShareContext = {
  resourceId?: string | null
  dealId?: string | null
}

type DealShareData = {
  deal?: { id?: string | null; title?: string | null; organizationId?: string | null } | null
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export default function DealShareActionWidget({ context, data }: { context?: DealShareContext; data?: DealShareData }) {
  const t = useT()
  const { payload } = useBackendChrome()
  const currentUserId = useCurrentUserId()
  const [open, setOpen] = React.useState(false)
  const granted = payload?.grantedFeatures
  const recordId = readString(context?.resourceId) ?? readString(context?.dealId) ?? readString(data?.deal?.id)
  if (!recordId || !hasFeature(granted, RECORD_SHARES_VIEW_FEATURE)) return null
  const canShare = hasFeature(granted, RECORD_SHARES_SHARE_FEATURE)
  const checker = hasFeature(granted, EFFECTIVE_ACCESS_FEATURE)
    ? { feature: DEAL_SHARE_READ_FEATURE, organizationId: readString(data?.deal?.organizationId) }
    : null
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="access-scopes-deal-share">
        <Share2 className="size-4" aria-hidden />
        {t('access_scopes.recordShares.action', 'Share')}
      </Button>
      {open ? (
        <RecordShareDialog
          open={open}
          onOpenChange={setOpen}
          entityId={DEAL_SHARE_ENTITY_ID}
          recordId={recordId}
          recordLabel={readString(data?.deal?.title)}
          canShare={canShare}
          currentUserId={currentUserId || null}
          checker={checker}
        />
      ) : null}
    </>
  )
}
