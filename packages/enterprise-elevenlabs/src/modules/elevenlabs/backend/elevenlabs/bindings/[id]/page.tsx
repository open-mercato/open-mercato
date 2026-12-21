'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { ErrorMessage, LoadingMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { AgentMirrorPanel } from '../../../../components/AgentMirrorPanel'
import { DriftBanner } from '../../../../components/DriftBanner'
import { ProvisioningPanel } from '../../../../components/ProvisioningPanel'
import { RecentConversationsPanel } from '../../../../components/RecentConversationsPanel'
import { TestCallPanel } from '../../../../components/TestCallPanel'
import { useCanManageBindings } from '../../../../components/useCanManageBindings'
import { buildBindingFields, buildBindingGroups, toBindingPayload, type BindingFormValues } from '../../../../components/bindingForm'
import type { BindingItem, BindingListResponse } from '../../../../components/types'

const INTEGRATION_HREF = '/backend/integrations/elevenlabs'

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'not_found' }
  | { kind: 'ready'; binding: BindingItem }

export default function BindingDetailPage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const router = useRouter()
  const bindingId = params?.id ?? null
  const { canManageBindings } = useCanManageBindings()
  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })

  const load = React.useCallback(async () => {
    if (!bindingId) {
      setState({ kind: 'not_found' })
      return
    }
    const response = await apiCall<BindingListResponse>(`/api/elevenlabs/bindings?id=${encodeURIComponent(bindingId)}`)
    if (!response.ok || !response.result) {
      setState(response.status === 400 ? { kind: 'not_found' } : { kind: 'error' })
      return
    }
    const binding = response.result.items[0]
    setState(binding ? { kind: 'ready', binding } : { kind: 'not_found' })
  }, [bindingId])

  React.useEffect(() => { void load() }, [load])

  const binding = state.kind === 'ready' ? state.binding : null
  const fields = React.useMemo(
    () => buildBindingFields(t, { keyEditable: false, maxDurationHint: binding?.mirror?.maxDurationSeconds ?? null }),
    [binding?.mirror?.maxDurationSeconds, t],
  )
  const groups = React.useMemo(() => buildBindingGroups(t), [t])
  const initialValues = React.useMemo<Partial<BindingFormValues> | undefined>(() => (
    binding
      ? {
          id: binding.id,
          updatedAt: binding.updatedAt,
          name: binding.name,
          key: binding.key,
          maxDurationSeconds: binding.maxDurationSeconds,
          ringTimeoutSeconds: binding.ringTimeoutSeconds,
          writeSubjectNote: binding.writeSubjectNote !== false,
          allowedTools: binding.allowedTools,
          variableMapping: binding.variableMapping,
        }
      : undefined
  ), [binding])

  if (state.kind === 'loading') {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('elevenlabs.detail.loading', 'Loading binding…')} />
        </PageBody>
      </Page>
    )
  }
  if (state.kind === 'error') {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={t('elevenlabs.detail.loadFailed', 'Could not load the binding.')} />
        </PageBody>
      </Page>
    )
  }
  if (state.kind === 'not_found' || !binding) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('elevenlabs.detail.notFound', 'Binding not found.')}
            backHref={INTEGRATION_HREF}
            backLabel={t('elevenlabs.wizard.backToIntegration', 'Back to ElevenLabs')}
          />
        </PageBody>
      </Page>
    )
  }

  const provisioned = Object.keys(binding.provisionedTools).length > 0

  return (
    <Page>
      <PageBody>
        <div className="space-y-6" data-testid="elevenlabs-binding-detail">
          <DriftBanner
            bindingId={binding.id}
            bindingUpdatedAt={binding.updatedAt}
            canManage={canManageBindings}
            onRefreshed={load}
          />
          <CrudForm<BindingFormValues>
            title={binding.name}
            backHref={INTEGRATION_HREF}
            cancelHref={INTEGRATION_HREF}
            fields={fields}
            groups={groups}
            initialValues={initialValues}
            submitLabel={t('elevenlabs.detail.save', 'Save')}
            deleteVisible={canManageBindings}
            onSubmit={async (values) => {
              await updateCrud('elevenlabs/bindings', { id: binding.id, ...toBindingPayload(values) }, {
                errorMessage: t('elevenlabs.detail.saveFailed', 'Could not save the binding.'),
              })
              flash(
                provisioned
                  ? t('elevenlabs.detail.savedReprovision', 'Saved. Re-provision to push tool changes to ElevenLabs.')
                  : t('elevenlabs.detail.saved', 'Binding saved.'),
                'success',
              )
              await load()
            }}
            onDelete={async () => {
              await deleteCrud('elevenlabs/bindings', binding.id, {
                errorMessage: provisioned
                  ? t('elevenlabs.errors.bindingProvisioned', 'Remove the provisioned tools from the ElevenLabs agent before deleting this binding.')
                  : t('elevenlabs.detail.deleteFailed', 'Could not delete the binding.'),
              })
              flash(t('elevenlabs.detail.deleted', 'Binding deleted.'), 'success')
              router.push(INTEGRATION_HREF)
            }}
          />
          <section className="space-y-3 rounded-lg border p-4">
            <h2 className="text-base font-semibold">{t('elevenlabs.detail.toolsTitle', 'Provisioned tools')}</h2>
            <ProvisioningPanel
              bindingId={binding.id}
              provisionedTools={binding.provisionedTools}
              pendingToolRemovals={binding.pendingToolRemovals ?? []}
              bindingUpdatedAt={binding.updatedAt}
              canManage={canManageBindings}
              onChanged={load}
            />
          </section>
          <section className="space-y-3 rounded-lg border p-4">
            <h2 className="text-base font-semibold">{t('elevenlabs.detail.testCallTitle', 'Test call')}</h2>
            <TestCallPanel bindingId={binding.id} disabled={!binding.isActive} />
          </section>
          <section className="space-y-3 rounded-lg border p-4">
            <h2 className="text-base font-semibold">{t('elevenlabs.detail.mirrorTitle', 'ElevenLabs agent')}</h2>
            <AgentMirrorPanel mirror={binding.mirror ?? null} />
          </section>
          <section className="space-y-3 rounded-lg border p-4" data-testid="elevenlabs-binding-conversations">
            <h2 className="text-base font-semibold">{t('elevenlabs.detail.conversationsTitle', 'Recent conversations')}</h2>
            <RecentConversationsPanel
              filter={{ bindingId: binding.id }}
              emptyTitle={t('elevenlabs.detail.conversationsEmpty', 'No conversations with this agent yet.')}
            />
          </section>
        </div>
      </PageBody>
    </Page>
  )
}
