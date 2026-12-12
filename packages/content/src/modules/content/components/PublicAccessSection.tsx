'use client'

import * as React from 'react'
import { Globe, Plus, Trash2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { CollapsibleSection, SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Label } from '@open-mercato/ui/primitives/label'
import { AddDomainBindingDialog, type TenantOption } from './AddDomainBindingDialog'
import { useLegalDocumentMutation } from './useLegalDocumentMutation'

type DomainBindingRow = {
  id: string
  hostname: string
  tenantId: string
  updatedAt: string
}

type PublicAccessState = {
  defaultTenantId: string | null
  envOverride: boolean
  updatedAt: string | null
  canManage: boolean
}

export function PublicAccessSection({ canManage: initialCanManage }: { canManage: boolean }) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const mutatePublicAccess = useLegalDocumentMutation('content:legal-documents:public-access')
  const [bindings, setBindings] = React.useState<DomainBindingRow[]>([])
  const [tenants, setTenants] = React.useState<TenantOption[]>([])
  const [publicAccess, setPublicAccess] = React.useState<PublicAccessState>({
    defaultTenantId: null,
    envOverride: false,
    updatedAt: null,
    canManage: initialCanManage,
  })
  const [selectedDefaultTenant, setSelectedDefaultTenant] = React.useState('')
  const [savingDefault, setSavingDefault] = React.useState(false)
  const [dialogOpen, setDialogOpen] = React.useState(false)

  const canManage = publicAccess.canManage || initialCanManage

  const loadData = React.useCallback(async () => {
    const [domainsRes, accessRes] = await Promise.all([
      apiCall<{ items?: DomainBindingRow[]; canManage?: boolean }>('/api/content/legal-document-domains?pageSize=100'),
      apiCall<PublicAccessState>('/api/content/legal-documents/public-access'),
    ])
    if (domainsRes.ok && Array.isArray(domainsRes.result?.items)) {
      setBindings(domainsRes.result.items)
    }
    if (accessRes.ok && accessRes.result) {
      setPublicAccess(accessRes.result)
      setSelectedDefaultTenant(accessRes.result.defaultTenantId ?? '')
      if (accessRes.result.canManage) {
        const tenantsRes = await apiCall<{ items?: TenantOption[] }>('/api/directory/tenants?pageSize=100')
        if (tenantsRes.ok && Array.isArray(tenantsRes.result?.items)) {
          setTenants(tenantsRes.result.items)
        }
      }
    }
  }, [])

  React.useEffect(() => {
    void loadData()
  }, [loadData])

  const tenantNameById = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const tenant of tenants) map.set(tenant.id, tenant.name)
    return map
  }, [tenants])

  const handleSaveDefaultTenant = async () => {
    const payload = {
      defaultTenantId: selectedDefaultTenant || null,
      expectedUpdatedAt: publicAccess.updatedAt,
    }
    await mutatePublicAccess({
      operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(publicAccess.updatedAt), () =>
        apiCall<{ ok?: boolean; error?: string }>('/api/content/legal-documents/public-access', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      ),
      entityId: 'content:legal_document_public_access',
      mutationPayload: payload,
      errorMessage: t('content.legalDocuments.errors.saveFailed', 'Failed to save legal document.'),
      setPending: setSavingDefault,
      onConflict: loadData,
      onSuccess: async () => {
        flash(t('content.legalDocuments.publicAccess.defaultTenantSaved', 'Default tenant updated.'), 'success')
        await loadData()
      },
    })
  }

  const handleRemoveBinding = async (row: DomainBindingRow) => {
    const confirmed = await confirm({
      title: t('content.legalDocuments.publicAccess.removeConfirmTitle', 'Remove hostname binding?'),
      text: t(
        'content.legalDocuments.publicAccess.removeConfirmText',
        'Unbinding {hostname} causes public legal pages on that host to fall back to the neutral sample.',
        { hostname: row.hostname },
      ),
      confirmText: t('content.legalDocuments.publicAccess.removeBinding', 'Remove'),
      variant: 'destructive',
    })
    if (!confirmed) return
    await mutatePublicAccess({
      operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(row.updatedAt), () =>
        apiCall<{ ok?: boolean; error?: string }>(
          `/api/content/legal-document-domains?id=${encodeURIComponent(row.id)}`,
          { method: 'DELETE' },
        ),
      ),
      entityId: 'content:legal_document_domain',
      recordId: row.id,
      mutationPayload: { id: row.id },
      errorMessage: t('content.legalDocuments.errors.deleteFailed', 'Failed to delete legal document.'),
      onConflict: loadData,
      onSuccess: async () => {
        flash(t('content.legalDocuments.publicAccess.bindingRemoved', 'Hostname binding removed.'), 'success')
        await loadData()
      },
    })
  }

  return (
    <div className="rounded-lg border border-border bg-card p-4 shadow-sm">
      <CollapsibleSection title={t('content.legalDocuments.publicAccess.title', 'Public access')} count={bindings.length}>
        <p className="mb-4 text-xs text-muted-foreground">
          {t(
            'content.legalDocuments.publicAccess.description',
            'Control which tenant\'s legal documents serve custom hostnames and the platform host.',
          )}
        </p>

        {canManage ? (
          <div className="space-y-6">
            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-4">
              <Label htmlFor="legal-default-tenant">
                {t('content.legalDocuments.publicAccess.defaultTenantLabel', 'Platform host default tenant')}
              </Label>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <select
                  id="legal-default-tenant"
                  className="h-9 flex-1 rounded-md border border-input bg-background px-3 text-sm text-foreground disabled:opacity-50"
                  value={selectedDefaultTenant}
                  disabled={publicAccess.envOverride || savingDefault}
                  onChange={(e) => setSelectedDefaultTenant(e.target.value)}
                >
                  <option value="">
                    {t('content.legalDocuments.publicAccess.defaultTenantNone', 'Instance documents (no default tenant)')}
                  </option>
                  {tenants.map((tenant) => (
                    <option key={tenant.id} value={tenant.id}>
                      {tenant.name}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  size="sm"
                  disabled={publicAccess.envOverride || savingDefault}
                  onClick={() => void handleSaveDefaultTenant()}
                >
                  {t('content.legalDocuments.publicAccess.saveDefaultTenant', 'Save default tenant')}
                </Button>
              </div>
              {publicAccess.envOverride ? (
                <Alert status="information" style="light" className="mt-2">
                  <AlertDescription>
                    {t(
                      'content.legalDocuments.publicAccess.envOverrideHint',
                      'Pinned by LEGAL_DOCUMENTS_DEFAULT_TENANT_ID environment variable.',
                    )}
                  </AlertDescription>
                </Alert>
              ) : null}
            </div>

            <div className="space-y-3">
              <SectionHeader
                title={t('content.legalDocuments.publicAccess.bindingsTitle', 'Domain bindings')}
                count={bindings.length}
                action={
                  <Button type="button" size="sm" variant="outline" onClick={() => setDialogOpen(true)}>
                    <Plus className="mr-1 size-4" aria-hidden="true" />
                    {t('content.legalDocuments.publicAccess.addBinding', 'Add hostname binding')}
                  </Button>
                }
              />
              {bindings.length === 0 ? (
                <EmptyState title={t('content.legalDocuments.publicAccess.noBindings', 'No custom hostnames are bound.')} />
              ) : (
                <div className="divide-y divide-border rounded-lg border border-border">
                  {bindings.map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                      <div className="flex items-center gap-2">
                        <Globe className="size-4 text-muted-foreground" aria-hidden="true" />
                        <span className="font-mono font-medium text-foreground">{row.hostname}</span>
                        <span className="text-xs text-muted-foreground">
                          {tenantNameById.get(row.tenantId) ?? row.tenantId}
                        </span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`${t('content.legalDocuments.publicAccess.removeBinding', 'Remove')} ${row.hostname}`}
                        onClick={() => void handleRemoveBinding(row)}
                      >
                        <Trash2 className="size-4 text-destructive" aria-hidden="true" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              {t('content.legalDocuments.publicAccess.readOnlyHint', 'Hostnames bound to your tenant are managed by the instance operator.')}
            </p>
            {bindings.length === 0 ? (
              <EmptyState title={t('content.legalDocuments.publicAccess.noBindings', 'No custom hostnames are bound.')} />
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {bindings.map((row) => (
                  <li key={row.id} className="flex items-center gap-2 px-4 py-3 text-sm">
                    <Globe className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="font-mono font-medium text-foreground">{row.hostname}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CollapsibleSection>

      <AddDomainBindingDialog open={dialogOpen} onOpenChange={setDialogOpen} tenants={tenants} onCreated={loadData} />
      {ConfirmDialogElement}
    </div>
  )
}
