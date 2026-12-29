'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, ArrowRight, Phone } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { Button } from '@open-mercato/ui/primitives/button'
import { StepIndicator, type StepIndicatorStep } from '@open-mercato/ui/primitives/step-indicator'
import { AgentMirrorPanel } from '../../../../components/AgentMirrorPanel'
import { ProvisioningPanel } from '../../../../components/ProvisioningPanel'
import { TestCallPanel } from '../../../../components/TestCallPanel'
import {
  buildBindingFields,
  buildBindingGroups,
  slugifyBindingKey,
  toBindingPayload,
  type BindingFormValues,
} from '../../../../components/bindingForm'
import { describeApiError } from '../../../../components/messages'
import type {
  AgentMirror,
  ApiErrorBody,
  BindingItem,
  BindingListResponse,
  RemoteAgentItem,
  RemoteAgentPage,
  SecurityPosture,
} from '../../../../components/types'

const INTEGRATION_HREF = '/backend/integrations/elevenlabs'
const STEP_IDS = ['agent', 'review', 'settings', 'variables', 'provision'] as const
type StepId = (typeof STEP_IDS)[number]

type RemoteAgentDetail = { ok: boolean; mirror: AgentMirror; security: SecurityPosture }

function AgentPicker({ onPick }: { onPick: (agent: RemoteAgentItem) => void }) {
  const t = useT()
  const [search, setSearch] = React.useState('')
  const [items, setItems] = React.useState<RemoteAgentItem[]>([])
  const [cursor, setCursor] = React.useState<string | null>(null)
  const [hasMore, setHasMore] = React.useState(false)
  const [loading, setLoading] = React.useState(true)
  const [errorText, setErrorText] = React.useState<string | null>(null)

  const load = React.useCallback(async (append: boolean, nextCursor: string | null) => {
    setLoading(true)
    setErrorText(null)
    try {
      const params = new URLSearchParams()
      if (search.trim()) params.set('search', search.trim())
      if (nextCursor) params.set('cursor', nextCursor)
      const response = await apiCall<RemoteAgentPage & ApiErrorBody>(`/api/elevenlabs/remote/agents?${params.toString()}`)
      if (!response.ok || !response.result) {
        setErrorText(describeApiError(response.result, t, 'elevenlabs.wizard.agentsFailed', 'Could not load agents from ElevenLabs.'))
        return
      }
      const page = response.result
      setItems((previous) => (append ? [...previous, ...page.items] : page.items))
      setCursor(page.nextCursor)
      setHasMore(page.hasMore)
    } finally {
      setLoading(false)
    }
  }, [search, t])

  React.useEffect(() => {
    const handle = setTimeout(() => { void load(false, null) }, 250)
    return () => clearTimeout(handle)
  }, [load])

  const columns = React.useMemo<ColumnDef<RemoteAgentItem>[]>(() => [
    {
      accessorKey: 'name',
      header: t('elevenlabs.wizard.columns.name', 'Agent'),
      cell: ({ row }) => row.original.name ?? row.original.agentId,
      meta: { truncate: true, maxWidth: '20rem' },
    },
    {
      accessorKey: 'agentId',
      header: t('elevenlabs.wizard.columns.agentId', 'Agent ID'),
      cell: ({ row }) => <code className="text-xs">{row.original.agentId}</code>,
    },
    {
      accessorKey: 'lastCallAt',
      header: t('elevenlabs.wizard.columns.lastCall', 'Last call'),
      cell: ({ row }) => (row.original.lastCallAt ? new Date(row.original.lastCallAt).toLocaleString() : '—'),
    },
  ], [t])

  return (
    <div className="space-y-3" data-testid="elevenlabs-agent-picker">
      {errorText ? <ErrorMessage label={errorText} /> : null}
      <DataTable<RemoteAgentItem>
        embedded
        title={t('elevenlabs.wizard.pickTitle', 'Choose an ElevenLabs agent')}
        columns={columns}
        data={items}
        isLoading={loading && items.length === 0}
        searchValue={search}
        onSearchChange={setSearch}
        emptyState={t('elevenlabs.wizard.noAgents', 'No agents found in this ElevenLabs workspace.')}
        onRowClick={(row) => onPick(row)}
      />
      {hasMore ? (
        <Button type="button" variant="outline" onClick={() => void load(true, cursor)} disabled={loading}>
          {t('elevenlabs.wizard.loadMore', 'Load more')}
        </Button>
      ) : null}
    </div>
  )
}

export default function ConnectAgentWizardPage() {
  const t = useT()
  const router = useRouter()
  const [step, setStep] = React.useState<StepId>('agent')
  const [agent, setAgent] = React.useState<RemoteAgentItem | null>(null)
  const [detail, setDetail] = React.useState<RemoteAgentDetail | null>(null)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  const [values, setValues] = React.useState<BindingFormValues>({
    name: '',
    key: '',
    maxDurationSeconds: 600,
    ringTimeoutSeconds: 60,
    writeSubjectNote: true,
    allowedTools: [],
    variableMapping: {},
  })
  const [bindingId, setBindingId] = React.useState<string | null>(null)
  const [binding, setBinding] = React.useState<BindingItem | null>(null)
  const [bindingLoadFailed, setBindingLoadFailed] = React.useState(false)

  const loadBinding = React.useCallback(async (id: string) => {
    const response = await apiCall<BindingListResponse>(`/api/elevenlabs/bindings?id=${encodeURIComponent(id)}`)
    const loaded = response.ok ? response.result?.items[0] ?? null : null
    setBindingLoadFailed(!loaded)
    if (loaded) setBinding(loaded)
  }, [])

  const pick = React.useCallback(async (picked: RemoteAgentItem) => {
    setAgent(picked)
    setDetail(null)
    setDetailError(null)
    setStep('review')
    const response = await apiCall<RemoteAgentDetail & ApiErrorBody>(`/api/elevenlabs/remote/agents/${encodeURIComponent(picked.agentId)}`)
    if (!response.ok || !response.result) {
      setDetailError(describeApiError(response.result, t, 'elevenlabs.wizard.agentFailed', 'Could not read the agent from ElevenLabs.'))
      return
    }
    const result = response.result
    setDetail(result)
    const name = picked.name ?? result.mirror.name ?? picked.agentId
    const remoteMax = result.mirror.maxDurationSeconds
    setValues((previous) => ({
      ...previous,
      name,
      key: slugifyBindingKey(name),
      maxDurationSeconds: remoteMax ? Math.min(remoteMax, 600) : previous.maxDurationSeconds,
    }))
  }, [t])

  const stepIndex = STEP_IDS.indexOf(step)
  const steps: StepIndicatorStep[] = STEP_IDS.map((id, index) => ({
    id,
    label: t(`elevenlabs.wizard.steps.${id}`, id),
    status: index < stepIndex ? 'complete' : index === stepIndex ? 'current' : 'pending',
  }))

  const allFields = React.useMemo(
    () => buildBindingFields(t, { keyEditable: true, maxDurationHint: detail?.mirror.maxDurationSeconds ?? null }),
    [detail?.mirror.maxDurationSeconds, t],
  )
  const allGroups = React.useMemo(() => buildBindingGroups(t), [t])
  const settingsFields = allFields.filter((field) => field.id !== 'variableMapping')
  const settingsGroups = allGroups.filter((group) => group.id !== 'variables')
  const variableFields = allFields.filter((field) => field.id === 'variableMapping')
  const variableGroups = allGroups.filter((group) => group.id === 'variables')

  const createBinding = React.useCallback(async (finalValues: BindingFormValues) => {
    if (!agent) return
    const payload = {
      ...toBindingPayload(finalValues),
      key: String(finalValues.key ?? '').trim(),
      remoteAgentId: agent.agentId,
      remoteBranchId: detail?.mirror.branchId ?? null,
    }
    const response = await createCrud<{ id: string }>('elevenlabs/bindings', payload, {
      errorMessage: t('elevenlabs.wizard.createFailed', 'Could not connect the agent.'),
    })
    const id = response.result?.id
    if (!id) throw new Error('[internal] binding create returned no id')
    setBindingId(id)
    await loadBinding(id)
    flash(t('elevenlabs.wizard.created', 'Agent connected.'), 'success')
    setStep('provision')
  }, [agent, detail?.mirror.branchId, loadBinding, t])

  return (
    <Page>
      <PageBody>
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-xl font-semibold">{t('elevenlabs.wizard.title', 'Connect an ElevenLabs agent')}</h1>
            <Button asChild variant="outline">
              <Link href={INTEGRATION_HREF}>
                <ArrowLeft className="size-4" />
                {t('elevenlabs.wizard.backToIntegration', 'Back to ElevenLabs')}
              </Link>
            </Button>
          </div>
          <StepIndicator steps={steps} />

          {step === 'agent' ? <AgentPicker onPick={(picked) => void pick(picked)} /> : null}

          {step === 'review' ? (
            <div className="space-y-4" data-testid="elevenlabs-wizard-review">
              {detailError ? <ErrorMessage label={detailError} /> : null}
              {!detail && !detailError ? <LoadingMessage label={t('elevenlabs.wizard.loadingAgent', 'Reading the agent…')} /> : null}
              {detail ? <AgentMirrorPanel mirror={detail.mirror} security={detail.security} /> : null}
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" onClick={() => setStep('agent')}>
                  <ArrowLeft className="size-4" />
                  {t('elevenlabs.wizard.back', 'Back')}
                </Button>
                <Button type="button" onClick={() => setStep('settings')} disabled={!detail}>
                  {t('elevenlabs.wizard.next', 'Next')}
                  <ArrowRight className="size-4" />
                </Button>
              </div>
            </div>
          ) : null}

          {step === 'settings' ? (
            <CrudForm<BindingFormValues>
              title={t('elevenlabs.wizard.settingsTitle', 'Binding settings')}
              fields={settingsFields}
              groups={settingsGroups}
              initialValues={values}
              submitLabel={t('elevenlabs.wizard.next', 'Next')}
              cancelHref={INTEGRATION_HREF}
              onSubmit={(submitted) => {
                setValues((previous) => ({ ...previous, ...submitted }))
                setStep('variables')
              }}
            />
          ) : null}

          {step === 'variables' ? (
            <div className="space-y-3">
              <CrudForm<BindingFormValues>
                title={t('elevenlabs.wizard.variablesTitle', 'Dynamic variables')}
                fields={variableFields}
                groups={variableGroups}
                initialValues={values}
                submitLabel={t('elevenlabs.wizard.create', 'Connect agent')}
                cancelHref={INTEGRATION_HREF}
                onSubmit={async (submitted) => {
                  const merged = { ...values, ...submitted }
                  setValues(merged)
                  await createBinding(merged)
                }}
              />
              <Button type="button" variant="outline" onClick={() => setStep('settings')}>
                <ArrowLeft className="size-4" />
                {t('elevenlabs.wizard.back', 'Back')}
              </Button>
            </div>
          ) : null}

          {step === 'provision' && bindingId ? (
            <div className="space-y-6" data-testid="elevenlabs-wizard-provision">
              <section className="space-y-3 rounded-lg border p-4">
                <h2 className="text-base font-semibold">{t('elevenlabs.wizard.provisionTitle', 'Provision tools')}</h2>
                <p className="text-sm text-muted-foreground">
                  {t('elevenlabs.wizard.provisionHelp', 'Preview what changes on the ElevenLabs agent, then provision. You can also do this later from the binding page.')}
                </p>
                {binding ? (
                  <ProvisioningPanel
                    bindingId={bindingId}
                    provisionedTools={binding.provisionedTools}
                    pendingToolRemovals={binding.pendingToolRemovals ?? []}
                    bindingUpdatedAt={binding.updatedAt}
                    canManage
                    onChanged={() => loadBinding(bindingId)}
                  />
                ) : bindingLoadFailed ? (
                  <ErrorMessage label={t('elevenlabs.wizard.bindingLoadFailed', 'Could not load the connected binding. Open it from the binding list.')} />
                ) : (
                  <LoadingMessage label={t('elevenlabs.wizard.loadingBinding', 'Loading the binding…')} />
                )}
              </section>
              <section className="space-y-3 rounded-lg border p-4" data-testid="elevenlabs-wizard-test-call">
                <h2 className="flex items-center gap-2 text-base font-semibold">
                  <Phone className="size-4" />
                  {t('elevenlabs.wizard.testCallTitle', 'Test call')}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t('elevenlabs.wizard.testCallHelp', 'Provision the tools first, then talk to the agent from this browser.')}
                </p>
                <TestCallPanel bindingId={bindingId} />
              </section>
              <Button type="button" onClick={() => router.push(`/backend/elevenlabs/bindings/${encodeURIComponent(bindingId)}`)}>
                {t('elevenlabs.wizard.finish', 'Open binding')}
                <ArrowRight className="size-4" />
              </Button>
            </div>
          ) : null}
        </div>
      </PageBody>
    </Page>
  )
}
