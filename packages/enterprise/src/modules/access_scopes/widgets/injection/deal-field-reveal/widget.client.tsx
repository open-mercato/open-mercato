"use client"

import * as React from 'react'
import { Eye } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { FieldRevealDialog, readProtectedFields } from '../../../components/FieldRevealDialog'

export const DEAL_FIELD_REVEAL_ENTITY_ID = 'customers:customer_deal'

type DealRevealContext = {
  resourceId?: string | null
  dealId?: string | null
}

type DealRevealData = {
  deal?: Record<string, unknown> | null
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export default function DealFieldRevealWidget({ context, data }: { context?: DealRevealContext; data?: DealRevealData }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const deal = data?.deal ?? null
  const fields = React.useMemo(() => readProtectedFields(deal), [deal])
  const recordId = readString(context?.resourceId) ?? readString(context?.dealId) ?? readString(deal?.id)
  if (!recordId || fields.length === 0) return null
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="access-scopes-deal-field-reveal">
        <Eye className="size-4" aria-hidden />
        {t('access_scopes.fieldReveal.action', 'Protected fields')}
      </Button>
      {open ? (
        <FieldRevealDialog
          key={`${DEAL_FIELD_REVEAL_ENTITY_ID}:${recordId}`}
          open={open}
          onOpenChange={setOpen}
          entityId={DEAL_FIELD_REVEAL_ENTITY_ID}
          recordId={recordId}
          fields={fields}
        />
      ) : null}
    </>
  )
}
