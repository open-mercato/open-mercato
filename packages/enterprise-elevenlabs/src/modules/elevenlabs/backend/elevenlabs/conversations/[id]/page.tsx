'use client'

import * as React from 'react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { ConversationDetail } from '../../../../components/ConversationDetail'

export default function ConversationDetailPage({ params }: { params?: { id?: string } }) {
  return (
    <Page>
      <PageBody>
        <ConversationDetail conversationId={params?.id ?? null} />
      </PageBody>
    </Page>
  )
}
