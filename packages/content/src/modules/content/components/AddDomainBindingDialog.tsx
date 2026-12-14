'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { useLegalDocumentMutation } from './useLegalDocumentMutation'

export type TenantOption = {
  id: string
  name: string
}

type AddDomainBindingDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  tenants: TenantOption[]
  onCreated: () => Promise<void>
}

export function AddDomainBindingDialog({
  open,
  onOpenChange,
  tenants,
  onCreated,
}: AddDomainBindingDialogProps) {
  const t = useT()
  const mutateBinding = useLegalDocumentMutation(`content:legal-documents:domain-binding:${open}`)
  const [hostname, setHostname] = React.useState('')
  const [tenantId, setTenantId] = React.useState('')
  const [saving, setSaving] = React.useState(false)

  const handleSubmit = async () => {
    const payload = { hostname: hostname.trim(), tenantId: tenantId.trim() }
    if (!open || saving || !payload.hostname || !payload.tenantId) return
    await mutateBinding({
      operation: () => apiCall<{ id?: string; error?: string }>('/api/content/legal-document-domains', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      entityId: 'content:legal_document_domain',
      mutationPayload: payload,
      errorMessage: t('content.legalDocuments.publicAccess.bindingError', 'Failed to save hostname binding.'),
      setPending: setSaving,
      onSuccess: async () => {
        flash(t('content.legalDocuments.publicAccess.bindingAdded', 'Hostname binding added.'), 'success')
        setHostname('')
        setTenantId('')
        onOpenChange(false)
        await onCreated()
      },
    })
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSubmit()
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>{t('content.legalDocuments.publicAccess.addBinding', 'Add hostname binding')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="binding-hostname">
              {t('content.legalDocuments.publicAccess.hostnameLabel', 'Hostname')}
            </Label>
            <Input
              id="binding-hostname"
              value={hostname}
              onChange={(e) => setHostname(e.target.value)}
              placeholder={t('content.legalDocuments.publicAccess.hostnamePlaceholder', 'legal.example.com')}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="binding-tenant">
              {t('content.legalDocuments.publicAccess.tenantLabel', 'Tenant')}
            </Label>
            {tenants.length > 0 ? (
              <select
                id="binding-tenant"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground"
                value={tenantId}
                onChange={(e) => setTenantId(e.target.value)}
              >
                <option value="">
                  {t('content.legalDocuments.publicAccess.selectTenantPlaceholder', 'Select tenant')}
                </option>
                {tenants.map((tenant) => (
                  <option key={tenant.id} value={tenant.id}>
                    {tenant.name}
                  </option>
                ))}
              </select>
            ) : (
              <Input
                id="binding-tenant"
                value={tenantId}
                onChange={(e) => setTenantId(e.target.value)}
                placeholder="00000000-0000-0000-0000-000000000000"
              />
            )}
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            disabled={saving || !hostname.trim() || !tenantId.trim()}
            onClick={() => void handleSubmit()}
          >
            {t('content.legalDocuments.publicAccess.addBinding', 'Add hostname binding')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
