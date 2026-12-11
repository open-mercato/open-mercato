'use client'

import * as React from 'react'
import { z } from 'zod'
import { useRouter, useSearchParams } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Button } from '@open-mercato/ui/primitives/button'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { fetchCustomFieldFormStructure } from '@open-mercato/ui/backend/utils/customFieldForms'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { describeDealMergeError } from '../../backend/customers/deals/merge/components/dealMergeErrors'
import { EntityMergeForm } from './EntityMergeForm'
import type { EntityMergeKind, EntityMergePreview, EntityMergeRequest } from './entityMerge'

export function EntityMergePage({ kind }: { kind: EntityMergeKind }) {
  const t = useT()
  const router = useRouter()
  const params = useSearchParams()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const leftId = params?.get('left') ?? ''
  const rightId = params?.get('right') ?? ''
  const valid = z.string().uuid().safeParse(leftId).success && z.string().uuid().safeParse(rightId).success && leftId.toLowerCase() !== rightId.toLowerCase()
  const [preview, setPreview] = React.useState<EntityMergePreview | null>(null)
  const [customFields, setCustomFields] = React.useState<CrudField[]>([])
  const [loading, setLoading] = React.useState(true)
  const [pending, setPending] = React.useState(false)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const generation = React.useRef(0)
  const { runMutation, retryLastMutation } = useGuardedMutation<{ formId: string; resourceKind: string; resourceId: string; retryLastMutation: () => Promise<boolean> }>({ contextId: `customers-${kind}-merge`, blockedMessage: t('ui.forms.flash.saveBlocked') })
  const load = React.useCallback(async () => {
    const current = ++generation.current
    setLoading(true)
    if (!valid) { setPreview(null); setLoading(false); setError(t('customers.merge.invalidSelection')); return }
    try {
      const [result, entityStructure, profileStructure] = await Promise.all([
        readApiResultOrThrow<EntityMergePreview>(`/api/customers/${kind}/merge?${new URLSearchParams({ left: leftId, right: rightId })}`),
        fetchCustomFieldFormStructure('customers:customer_entity', undefined, { bareIds: true }),
        fetchCustomFieldFormStructure(`customers:customer_${kind === 'people' ? 'person' : 'company'}_profile`, undefined, { bareIds: true }),
      ])
      if (current !== generation.current) return
      setPreview(result)
      setCustomFields([...new Map([...entityStructure.fields, ...profileStructure.fields].map((field) => [field.id, field])).values()])
    } catch (failure) {
      if (current !== generation.current) return
      setPreview(null)
      setError(describeDealMergeError(failure, t, t('customers.merge.loadError')))
    } finally { if (current === generation.current) setLoading(false) }
  }, [kind, leftId, rightId, scopeVersion, t, valid])
  React.useEffect(() => { setPreview(null); setError(null); void load(); return () => { generation.current++ } }, [load])
  const cancel = React.useCallback(() => router.push(`/backend/customers/${kind}`), [kind, router])
  const refresh = React.useCallback(() => { setError(null); void load() }, [load])
  const submit = React.useCallback(async (request: EntityMergeRequest) => {
    setConfirmOpen(true)
    let accepted = false
    try { accepted = await confirm({ title: t('customers.merge.confirm.title'), description: t('customers.merge.confirm.description'), confirmText: t('customers.merge.submit'), variant: 'destructive' }) }
    finally { setConfirmOpen(false) }
    if (!accepted) return
    setPending(true)
    setError(null)
    try {
      const call = await runMutation({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(request.survivorUpdatedAt), () => apiCallOrThrow<{ survivorId?: string; result?: { survivorId?: string } }>(`/api/customers/${kind}/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })),
        context: { formId: `customers-${kind}-merge`, resourceKind: `customers.${kind === 'people' ? 'person' : 'company'}`, resourceId: request.survivorId, retryLastMutation }, mutationPayload: request,
      })
      router.push(`/backend/customers/${kind === 'people' ? 'people-v2' : 'companies'}/${encodeURIComponent(call.result?.survivorId ?? call.result?.result?.survivorId ?? request.survivorId)}`)
    } catch (failure) {
      const status = failure && typeof failure === 'object' && 'status' in failure ? failure.status : undefined
      if (status === 409 || surfaceRecordConflict(failure, t, { onRefresh: refresh })) {
        await load()
        setError(t('customers.merge.conflict'))
      } else setError(describeDealMergeError(failure, t, t('customers.merge.submitError')))
    } finally { setPending(false) }
  }, [confirm, kind, load, refresh, retryLastMutation, router, runMutation, t])
  return <Page><PageBody>
    {preview ? <EntityMergeForm kind={kind} preview={preview} customFields={customFields} pending={pending} refreshing={loading} shortcutsBlocked={pending || confirmOpen} submitError={error} onSubmit={submit} onRefresh={refresh} onCancel={cancel} />
      : loading ? <LoadingMessage label={t('customers.merge.loading')} />
        : <ErrorMessage label={error ?? t('customers.merge.loadError')} action={<div className="flex gap-2">{valid ? <Button variant="outline" onClick={refresh}>{t('customers.merge.refresh')}</Button> : null}<Button variant="outline" onClick={cancel}>{t('customers.merge.cancel')}</Button></div>} />}
    {ConfirmDialogElement}
  </PageBody></Page>
}
