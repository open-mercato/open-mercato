'use client'

import * as React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ImagePlus, Loader2, RotateCcw, Save } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeDetail, useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { isInternalAttachmentLogoUrl } from '../data/validators'

type BrandingPayload = {
  organizationId: string
  organizationName: string
  tenantId: string
  logoUrl: string | null
  logoPreserveAspectRatio: boolean
  updatedAt: string | null
}

type UploadPayload = {
  ok: true
  item: {
    id: string
    url: string
    thumbnailUrl?: string
  }
}

export type OrganizationBrandingClientProps = {
  attachmentsEnabled: boolean
}

const BRANDING_API = '/api/directory/organization-branding'
const BRANDING_ENTITY_ID = 'directory.organization'

export function OrganizationBrandingClient({ attachmentsEnabled }: OrganizationBrandingClientProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const { organizationId, tenantId } = useOrganizationScopeDetail()
  const scopeVersion = useOrganizationScopeVersion()
  const [logoUrl, setLogoUrl] = React.useState('')
  const [logoPreserveAspectRatio, setLogoPreserveAspectRatio] = React.useState(false)
  const [selectedFile, setSelectedFile] = React.useState<File | null>(null)
  const [filePreviewUrl, setFilePreviewUrl] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)
  const { runMutation } = useGuardedMutation({
    contextId: 'directory.organization-branding',
    blockedMessage: t('directory.branding.errors.blocked', 'Branding save was blocked.'),
  })

  const { data, isLoading, error } = useQuery<BrandingPayload>({
    queryKey: ['directory-organization-branding', organizationId, tenantId],
    enabled: Boolean(organizationId),
    queryFn: () => readApiResultOrThrow<BrandingPayload>(
      BRANDING_API,
      undefined,
      { errorMessage: t('directory.branding.errors.load', 'Failed to load organization branding') },
    ),
  })

  React.useEffect(() => {
    setLogoUrl(data?.logoUrl ?? '')
    setLogoPreserveAspectRatio(data?.logoPreserveAspectRatio ?? false)
    setSelectedFile(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }, [scopeVersion, organizationId, tenantId, data?.organizationId, data?.logoPreserveAspectRatio, data?.logoUrl])

  React.useEffect(() => {
    if (!attachmentsEnabled || !selectedFile || typeof URL === 'undefined') {
      setFilePreviewUrl(null)
      return
    }
    const nextPreviewUrl = URL.createObjectURL(selectedFile)
    setFilePreviewUrl(nextPreviewUrl)
    return () => URL.revokeObjectURL(nextPreviewUrl)
  }, [attachmentsEnabled, selectedFile])

  const isStaleAttachmentLogo = !attachmentsEnabled && isInternalAttachmentLogoUrl(logoUrl)
  const currentPreviewUrl = isStaleAttachmentLogo ? null : (filePreviewUrl ?? logoUrl)

  const uploadLogo = React.useCallback(async (organizationId: string): Promise<string | null> => {
    if (!attachmentsEnabled || !selectedFile) return null
    const form = new FormData()
    form.set('entityId', BRANDING_ENTITY_ID)
    form.set('recordId', organizationId)
    form.set('file', selectedFile)
    form.set('tags', JSON.stringify(['organization-logo']))

    const upload = await readApiResultOrThrow<UploadPayload>(
      '/api/attachments',
      {
        method: 'POST',
        body: form,
      },
      { errorMessage: t('directory.branding.errors.upload', 'Failed to upload logo') },
    )
    return upload?.item.url ?? upload?.item.thumbnailUrl ?? null
  }, [attachmentsEnabled, selectedFile, t])

  const saveBranding = React.useCallback(async (
    nextLogoUrl?: string,
    options?: { skipUpload?: boolean; logoPreserveAspectRatio?: boolean },
  ) => {
    if (!data) return
    const shouldUpload = Boolean(attachmentsEnabled && selectedFile && !options?.skipUpload)
    const resolvedLogoPreserveAspectRatio = options?.logoPreserveAspectRatio ?? logoPreserveAspectRatio
    setSaving(true)
    try {
      await runMutation({
        operation: async () => {
          if (getCurrentOrganizationScopeVersion() !== scopeVersion) {
            throw new Error('[internal] Organization scope changed during branding save')
          }
          const uploadedLogoUrl = shouldUpload ? await uploadLogo(data.organizationId) : null
          if (getCurrentOrganizationScopeVersion() !== scopeVersion) {
            throw new Error('[internal] Organization scope changed during branding save')
          }
          const resolvedLogoUrl = uploadedLogoUrl ?? nextLogoUrl ?? logoUrl.trim()
          const response = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(data.updatedAt),
            () => apiCallOrThrow<BrandingPayload>(
              BRANDING_API,
              {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  logoUrl: resolvedLogoUrl || null,
                  logoPreserveAspectRatio: resolvedLogoPreserveAspectRatio,
                }),
              },
              { errorMessage: t('directory.branding.errors.save', 'Failed to update organization branding') },
            ),
          )
          return response.result
        },
        context: {
          entityId: BRANDING_ENTITY_ID,
          recordId: data.organizationId,
          operation: 'update-branding',
        },
        mutationPayload: {
          organizationId: data.organizationId,
          logoUrl: (nextLogoUrl ?? logoUrl.trim()) || null,
          logoPreserveAspectRatio: resolvedLogoPreserveAspectRatio,
          hasUpload: shouldUpload,
        },
      })
      if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
      await queryClient.invalidateQueries({ queryKey: ['directory-organization-branding'] })
      if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
      window.dispatchEvent(new Event('om:refresh-sidebar'))
      setSelectedFile(null)
      if (fileInputRef.current) fileInputRef.current.value = ''
      flash(t('directory.branding.flash.saved', 'Organization branding updated'), 'success')
    } catch (err: unknown) {
      if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
      if (surfaceRecordConflict(err, t)) return
      const fallback = t('directory.branding.errors.save', 'Failed to update organization branding')
      const message = err instanceof Error ? err.message : fallback
      flash(message, 'error')
    } finally {
      setSaving(false)
    }
  }, [attachmentsEnabled, data, logoPreserveAspectRatio, logoUrl, queryClient, runMutation, scopeVersion, selectedFile, t, uploadLogo])

  const handleSubmit = React.useCallback((event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void saveBranding()
  }, [saveBranding])

  if (!organizationId) {
    return (
      <Page>
        <PageHeader title={t('directory.branding.title', 'Organization branding')} />
        <PageBody>
          <Alert status="information">
            <AlertDescription>
              {t(
                'directory.branding.organizationRequired',
                'Branding is managed for one organization at a time. Select a single organization to continue.',
              )}
            </AlertDescription>
          </Alert>
        </PageBody>
      </Page>
    )
  }

  if (isLoading) {
    return <LoadingMessage label={t('directory.branding.loading', 'Loading organization branding...')} />
  }

  if (error || !data) {
    return (
      <ErrorMessage
        label={t('directory.branding.errors.load', 'Failed to load organization branding')}
        description={error instanceof Error ? error.message : undefined}
      />
    )
  }

  return (
    <Page>
      <PageHeader
        title={t('directory.branding.title', 'Organization branding')}
        description={t(
          'directory.branding.description',
          'Set the logo used in the backend sidebar for the currently selected organization.',
        )}
      />
      <PageBody>
        <form className="space-y-5" onSubmit={handleSubmit}>
          <div className="grid gap-5 lg:grid-cols-[260px_1fr]">
            <div className="space-y-3">
              <div className="flex aspect-square w-full max-w-[220px] items-center justify-center overflow-hidden rounded-lg border bg-muted/30">
                {currentPreviewUrl ? (
                  <img
                    src={currentPreviewUrl}
                    alt={t('directory.branding.previewAlt', '{{name}} logo preview', { name: data.organizationName })}
                    className={`h-full w-full ${logoPreserveAspectRatio ? 'object-contain' : 'rounded-full object-cover'}`}
                  />
                ) : (
                  <ImagePlus className="size-10 text-muted-foreground" aria-hidden />
                )}
              </div>
              <p className="text-sm font-medium text-foreground">{data.organizationName}</p>
              <p className="text-xs text-muted-foreground">
                {t('directory.branding.currentScope', 'Current organization')}
              </p>
            </div>

            <div className="space-y-4">
              {isStaleAttachmentLogo ? (
                <Alert status="information">
                  <AlertDescription>
                    {t(
                      'directory.branding.staleAttachmentLogo',
                      'The saved logo is stored in Attachments, which is currently disabled. The default sidebar logo is shown until you enter an external URL, clear the logo, or re-enable Attachments.',
                    )}
                  </AlertDescription>
                </Alert>
              ) : null}

              {attachmentsEnabled ? (
                <div className="space-y-2">
                  <label htmlFor="organization-logo-file" className="text-sm font-medium">
                    {t('directory.branding.file.label', 'Upload logo')}
                  </label>
                  <Input
                    ref={fileInputRef}
                    id="organization-logo-file"
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0]
                      if (!file) return
                      setSelectedFile(file)
                    }}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('directory.branding.file.hint', 'PNG, JPG, or WebP works best. Uploaded files are stored as organization attachments.')}
                  </p>
                </div>
              ) : null}

              <div className="space-y-2">
                <label htmlFor="organization-logo-url" className="text-sm font-medium">
                  {t('directory.branding.url.label', 'Logo URL')}
                </label>
                <Input
                  id="organization-logo-url"
                  value={logoUrl}
                  onChange={(event) => setLogoUrl(event.currentTarget.value)}
                  placeholder={t('directory.branding.url.placeholder', 'https://example.com/logo.svg')}
                />
                <p className="text-xs text-muted-foreground">
                  {t('directory.branding.url.hint', 'Use an external image URL or leave empty to fall back to the default Open Mercato logo.')}
                </p>
              </div>

              <SwitchField
                id="organization-logo-preserve-aspect-ratio"
                label={t('directory.branding.aspectRatio.label', 'Keep the aspect ratio')}
                description={t(
                  'directory.branding.aspectRatio.description',
                  'When disabled, the sidebar crops the logo into the standard icon shape.',
                )}
                checked={logoPreserveAspectRatio}
                disabled={saving}
                onCheckedChange={setLogoPreserveAspectRatio}
              />

              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={saving}>
                  {saving ? <Loader2 className="mr-2 size-4 animate-spin" aria-hidden /> : <Save className="mr-2 size-4" aria-hidden />}
                  {t('directory.branding.actions.save', 'Save branding')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setSelectedFile(null)
                    if (fileInputRef.current) fileInputRef.current.value = ''
                    setLogoUrl('')
                    setLogoPreserveAspectRatio(false)
                    void saveBranding('', { skipUpload: true, logoPreserveAspectRatio: false })
                  }}
                >
                  <RotateCcw className="mr-2 size-4" aria-hidden />
                  {t('directory.branding.actions.reset', 'Use default logo')}
                </Button>
              </div>
            </div>
          </div>
        </form>
      </PageBody>
    </Page>
  )
}
