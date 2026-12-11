'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { CrudForm, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { deriveBrandStyle } from '../lib/palette'
import { BrandingColorFields } from './BrandingColorFields'
import { BrandingEditorActions, BrandingEditorHeader } from './BrandingEditorActions'
import { BrandingLogoFields, type LogoSlotState } from './BrandingLogoField'
import { BrandingPreview } from './BrandingPreview'
import { BrandingSurfacesField } from './BrandingSurfacesField'
import {
  BRANDING_FORM_ID,
  DraftObserver,
  buildBrandingSavePayload,
  cleanHex,
  toFormValues,
  toLogoSlot,
  type BrandingFormValues,
  type ProfileApiPayload,
  type SerializedProfile,
} from './brandingEditorTypes'

export function BrandingEditor({ canManage }: { canManage: boolean }) {
  const t = useT()
  const tRef = React.useRef(t)
  tRef.current = t
  const router = useRouter()
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [profile, setProfile] = React.useState<SerializedProfile | null>(null)
  const [defaultProductName, setDefaultProductName] = React.useState('Open Mercato')
  const [formVersion, setFormVersion] = React.useState(0)
  const [draft, setDraft] = React.useState<BrandingFormValues>(() => toFormValues(null))
  const [lightLogo, setLightLogo] = React.useState<LogoSlotState>({ previewUrl: null })
  const [darkLogo, setDarkLogo] = React.useState<LogoSlotState>({ previewUrl: null })
  const [formDirty, setFormDirty] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [resetting, setResetting] = React.useState(false)
  const [resetDialogOpen, setResetDialogOpen] = React.useState(false)
  const [discardDialogOpen, setDiscardDialogOpen] = React.useState(false)
  const [serverErrors, setServerErrors] = React.useState<Record<string, string>>({})

  const logoDirty = lightLogo.pendingPayload !== undefined || darkLogo.pendingPayload !== undefined
  const isDirty = formDirty || logoDirty

  const applyLoadedProfile = React.useCallback((nextProfile: SerializedProfile | null) => {
    setProfile(nextProfile)
    setDraft(toFormValues(nextProfile))
    setLightLogo(toLogoSlot(nextProfile?.logoLight))
    setDarkLogo(toLogoSlot(nextProfile?.logoDark))
    setFormDirty(false)
    setServerErrors({})
    setFormVersion((v) => v + 1)
  }, [])

  const fetchProfile = React.useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    const res = await apiCall<ProfileApiPayload>('/api/branding_profiles/profile')
    if (!res.ok || !res.result) {
      setLoadError(tRef.current('branding_profiles.errors.loadFailed', 'Failed to load tenant branding profile.'))
      setLoading(false)
      return
    }
    setDefaultProductName(res.result.defaults?.productName || 'Open Mercato')
    applyLoadedProfile(res.result.profile ?? null)
    setLoading(false)
  }, [applyLoadedProfile])

  React.useEffect(() => {
    void fetchProfile()
  }, [fetchProfile])

  useAppEvent('branding_profiles.profile.*', () => router.refresh(), [router])

  React.useEffect(() => {
    if (!isDirty || !canManage || resetDialogOpen || discardDialogOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setDiscardDialogOpen(true)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isDirty, canManage, resetDialogOpen, discardDialogOpen])

  const derived = React.useMemo(
    () =>
      deriveBrandStyle({
        primaryColor: cleanHex(draft.primaryColor),
        accentColor: cleanHex(draft.accentColor),
        primaryForeground: cleanHex(draft.primaryForeground) ?? undefined,
        accentForeground: cleanHex(draft.accentForeground) ?? undefined,
      }),
    [draft.primaryColor, draft.accentColor, draft.primaryForeground, draft.accentForeground],
  )

  const handleSave = React.useCallback(
    async (values: BrandingFormValues) => {
      if (!canManage || !derived.valid) return
      setSaving(true)
      setServerErrors({})
      try {
        const payload = buildBrandingSavePayload(values, lightLogo, darkLogo)
        const res = await apiCall<{ profile?: SerializedProfile; fieldErrors?: Record<string, string>; error?: string }>(
          '/api/branding_profiles/profile',
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
        )
        if (!res.ok) {
          if (res.status === 409 || extractOptimisticLockConflict(res.result)) {
            surfaceRecordConflict(res.result ?? { status: 409 }, t)
            return
          }
          if (res.result?.fieldErrors) setServerErrors(res.result.fieldErrors)
          flash(
            res.result?.error || t('branding_profiles.errors.saveFailed', 'Failed to save tenant branding profile.'),
            'error',
          )
          return
        }
        applyLoadedProfile(res.result?.profile ?? null)
        flash(t('branding_profiles.flash.saved', 'Tenant branding saved.'), 'success')
        router.refresh()
      } finally {
        setSaving(false)
      }
    },
    [applyLoadedProfile, canManage, darkLogo, derived.valid, lightLogo, router, t],
  )

  const handleResetConfirm = React.useCallback(async () => {
    if (!canManage) return
    setResetting(true)
    try {
      const res = await withScopedApiRequestHeaders(
        buildOptimisticLockHeader(profile?.updatedAt ?? null),
        () => apiCall<{ ok?: boolean; error?: string }>('/api/branding_profiles/profile', { method: 'DELETE' }),
      )
      if (!res.ok) {
        if (res.status === 409 || extractOptimisticLockConflict(res.result)) {
          surfaceRecordConflict(res.result ?? { status: 409 }, t)
          return
        }
        flash(
          res.result?.error || t('branding_profiles.errors.resetFailed', 'Failed to reset tenant branding profile.'),
          'error',
        )
        return
      }
      setResetDialogOpen(false)
      applyLoadedProfile(null)
      flash(t('branding_profiles.flash.reset', 'Tenant branding reset to platform defaults.'), 'success')
      router.refresh()
    } finally {
      setResetting(false)
    }
  }, [applyLoadedProfile, canManage, profile?.updatedAt, router, t])

  const initialValues = React.useMemo(() => toFormValues(profile), [profile])
  const previewName = draft.productName.trim() || defaultProductName

  const groups = React.useMemo<CrudFormGroup[]>(
    () => [
      {
        id: 'identity',
        title: t('branding_profiles.sections.identity', 'Identity'),
        fields: [
          {
            id: 'productName',
            label: t('branding_profiles.fields.productName.label', 'Product name'),
            type: 'text',
            placeholder: defaultProductName,
            description: t(
              'branding_profiles.fields.productName.hint',
              'Up to 60 characters. Leave empty to use the platform name.',
            ),
          },
        ],
        component: ({ values }) => <DraftObserver values={values} onSync={setDraft} />,
      },
      {
        id: 'logos',
        title: t('branding_profiles.sections.logos', 'Logos'),
        component: () => (
          <BrandingLogoFields
            lightSlot={lightLogo}
            darkSlot={darkLogo}
            productName={previewName}
            readOnly={!canManage}
            lightError={serverErrors.logoLight}
            darkError={serverErrors.logoDark}
            onChangeLight={setLightLogo}
            onChangeDark={setDarkLogo}
          />
        ),
      },
      {
        id: 'colors',
        title: t('branding_profiles.sections.colors', 'Colors & Contrast'),
        component: ({ values, setValue }) => (
          <BrandingColorFields
            primaryColor={typeof values.primaryColor === 'string' ? values.primaryColor : ''}
            accentColor={typeof values.accentColor === 'string' ? values.accentColor : ''}
            primaryForeground={typeof values.primaryForeground === 'string' ? values.primaryForeground : ''}
            accentForeground={typeof values.accentForeground === 'string' ? values.accentForeground : ''}
            contrast={derived.contrast}
            readOnly={!canManage}
            primaryError={serverErrors.primaryColor}
            accentError={serverErrors.accentColor}
            onChangeField={(field, next) => setValue(field, next)}
          />
        ),
      },
      {
        id: 'surfaces',
        title: t('branding_profiles.sections.surfaces', 'Apply branding to'),
        component: ({ values, setValue }) => (
          <BrandingSurfacesField
            applyToLogin={Boolean(values.applyToLogin)}
            applyToPortal={Boolean(values.applyToPortal)}
            readOnly={!canManage}
            onChange={(field, checked) => setValue(field, checked)}
          />
        ),
      },
    ],
    [canManage, darkLogo, defaultProductName, derived.contrast, lightLogo, previewName, serverErrors, t],
  )

  if (loading) return <LoadingMessage label={t('branding_profiles.page.title', 'Branding')} />
  if (loadError) return <ErrorMessage label={loadError} />

  return (
    <div className="space-y-6">
      <BrandingEditorHeader hasProfile={Boolean(profile)} isDirty={isDirty} canManage={canManage} />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-7">
          <CrudForm<BrandingFormValues>
            key={formVersion}
            formId={BRANDING_FORM_ID}
            embedded
            hideFooterActions
            trackDirtyWhenEmbedded
            onDirtyChange={setFormDirty}
            readOnly={!canManage}
            readOnlyDisplay="fields"
            fields={[]}
            groups={groups}
            initialValues={initialValues}
            onSubmit={handleSave}
          />
          <BrandingEditorActions
            canManage={canManage}
            hasProfile={Boolean(profile)}
            isDirty={isDirty}
            saving={saving}
            resetting={resetting}
            contrastValid={derived.valid}
            resetDialogOpen={resetDialogOpen}
            discardDialogOpen={discardDialogOpen}
            onResetDialogOpenChange={setResetDialogOpen}
            onDiscardDialogOpenChange={setDiscardDialogOpen}
            onConfirmReset={handleResetConfirm}
            onConfirmDiscard={() => {
              setDiscardDialogOpen(false)
              applyLoadedProfile(profile)
            }}
          />
        </div>

        <div className="lg:col-span-5">
          <div className="lg:sticky lg:top-6">
            <BrandingPreview
              productName={previewName}
              lightLogoUrl={lightLogo.previewUrl}
              darkLogoUrl={darkLogo.previewUrl}
              style={derived.style}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
