import * as React from 'react'
import Link from 'next/link'
import { cookies } from 'next/headers'
import type { AwilixContainer } from 'awilix'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Button } from '@open-mercato/ui/primitives/button'
import { callerHasAuthorFeature } from '../../../../lib/authoring/agentDefinitionValidation'
import { isReservedCustomAgentId } from '../../../../lib/sdk/agentDefinitionSource'
import { AgentDefinitionEditorClient } from '../../../../components/authoring/AgentDefinitionEditorClient'

export default async function EditAgentDefinitionPage({
  params,
}: {
  params: Promise<{ id?: string }> | { id?: string }
}) {
  const resolvedParams = await Promise.resolve(params)
  let agentId = ''
  if (resolvedParams?.id) {
    try {
      agentId = decodeURIComponent(resolvedParams.id)
    } catch {
      agentId = ''
    }
  }
  const { translate } = await resolveTranslations()

  if (!agentId || !isReservedCustomAgentId(agentId)) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={translate('agent_orchestrator.authoring.notFound', 'Agent definition not found')} />
        </PageBody>
      </Page>
    )
  }

  const auth = await getStaffAuthForServerRender()
  if (!auth || !auth.tenantId) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={translate('agent_orchestrator.authoring.forbidden', 'You do not have permission to author agents.')} />
        </PageBody>
      </Page>
    )
  }

  const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
  const scope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: { cookies: await cookies() },
  })
  const selectedOrgId = scope?.selectedId ?? null
  if (!selectedOrgId) {
    return (
      <Page>
        <PageBody>
          <EmptyState
            title={translate('agent_orchestrator.authoring.selectOrganizationTitle', 'Select an organization')}
            description={translate(
              'agent_orchestrator.authoring.selectOrganizationRequired',
              'UI-defined agents belong to a single organization. Choose an organization in the top bar switcher to create or edit an agent.',
            )}
            actions={
              <Button asChild variant="outline" size="sm">
                <Link href="/backend/agents">
                  {translate('agent_orchestrator.authoring.backToAgents', 'Back to Agents')}
                </Link>
              </Button>
            }
          />
        </PageBody>
      </Page>
    )
  }

  const canAuthor = await callerHasAuthorFeature({
    container,
    auth,
    tenantId: auth.tenantId,
    organizationId: selectedOrgId,
  })
  if (!canAuthor) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={translate('agent_orchestrator.authoring.forbidden', 'You do not have permission to author agents.')} />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <React.Suspense
          fallback={
            <LoadingMessage label={translate('agent_orchestrator.authoring.loading', 'Loading agent editor…')} />
          }
        >
          <AgentDefinitionEditorClient mode="edit" agentId={agentId} />
        </React.Suspense>
      </PageBody>
    </Page>
  )
}
