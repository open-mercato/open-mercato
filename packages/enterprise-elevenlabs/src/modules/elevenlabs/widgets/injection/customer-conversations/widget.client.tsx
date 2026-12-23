'use client'

import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { RecentConversationsPanel } from '../../../components/RecentConversationsPanel'

export type CustomerRecordContext = { resourceKind?: string | null; resourceId?: string | null }
export type CustomerRecordData = { id?: string | null }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function resolveCustomerRecordId(
  context: CustomerRecordContext | null | undefined,
  data: CustomerRecordData | null | undefined,
): string | null {
  const candidate = (typeof context?.resourceId === 'string' && context.resourceId) || (typeof data?.id === 'string' && data.id) || null
  return candidate && UUID_RE.test(candidate) ? candidate : null
}

/**
 * "Voice conversations" tab on the customer person / company detail page: the record's recent ElevenLabs
 * conversations with status and outcome, an expandable transcript per recorded call, and a link to the
 * conversation detail (transcript, tool calls).
 * The record comes from the host page's injection context, never from configuration.
 */
export default function CustomerConversationsWidget({ context, data }: InjectionWidgetComponentProps<CustomerRecordContext, CustomerRecordData>) {
  const t = useT()
  const recordId = resolveCustomerRecordId(context, data)
  if (!recordId) return null
  return (
    <div className="space-y-3" data-testid="elevenlabs-customer-conversations">
      <RecentConversationsPanel
        filter={{ subjectId: recordId }}
        showBinding
        expandableTranscripts
        emptyTitle={t('elevenlabs.customerWidget.empty', 'No voice conversations with this customer yet.')}
        emptyDescription={t('elevenlabs.customerWidget.emptyDescription', 'Conversations started by a voice agent appear here with their outcome and transcript.')}
      />
    </div>
  )
}
