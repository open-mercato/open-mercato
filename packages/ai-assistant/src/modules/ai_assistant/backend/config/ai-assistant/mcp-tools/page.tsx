import * as React from 'react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { McpToolsPolicyPageClient } from './McpToolsPolicyPageClient'

export default async function McpToolsPolicyPage() {
  const { translate } = await resolveTranslations()
  return (
    <Page>
      <PageBody>
        <React.Suspense
          fallback={
            <LoadingMessage
              label={translate('ai_assistant.mcpPolicies.loading', 'Loading MCP tool policies...')}
            />
          }
        >
          <McpToolsPolicyPageClient />
        </React.Suspense>
      </PageBody>
    </Page>
  )
}
