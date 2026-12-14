'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { crudFormExtensionSpotId } from '@open-mercato/shared/modules/widgets/extension-points'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader, extractOptimisticLockConflict, extractRecordLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError, normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { deriveBrandStyle } from '../lib/palette'
import { BrandingEditorActions, BrandingEditorHeader } from './BrandingEditorActions'
import { buildBrandingFormGroups } from './BrandingEditorGroups'
import type { LogoSlotState } from './BrandingLogoField'
import { BrandingPreview } from './BrandingPreview'
import {
  BRANDING_FORM_ID,
  buildBrandingSavePayload,
  cleanHex,
  toFormValues,
  toLogoSlot,
  type BrandingFormValues,
  type ProfileApiPayload,
  type SerializedProfile,
} from './brandingEditorTypes'

const PROFILE_API_PATH = 'branding_profiles/profile'
const PROFILE_RESOURCE_KIND = 'branding_profiles.profile'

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
  const { runMutation: runReset, retryLastMutation } = useGuardedMutation({
    contextId: BRANDING_FORM_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const logoDirty = lightLogo.pendingPayload !== undefined || darkLogo.pendingPayload !== undefined
  const isDirty = formDirty || logoDirty
  const isDirtyRef = React.useRef(isDirty)
  isDirtyRef.current = isDirty

  const applyLoadedProfile = React.useCallback((nextProfile: SerializedProfile | null) => {
    setProfile(nextProfile)
    setDraft(toFormValues(nextProfile))
    setLightLogo(toLogoSlot(nextProfile?.logoLight))
    setDarkLogo(toLogoSlot(nextProfile?.logoDark))
    setFormDirty(false)
    setServerErrors({})
    setFormVersion((version) => version + 1)
  }, [])

  const fetchProfile = React.useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await apiCall<ProfileApiPayload>(`/api/${PROFILE_API_PATH}`)
      if (!res.ok || !res.result) {
        setLoadError(tRef.current('branding_profiles.errors.loadFailed', 'Failed to load tenant branding profile.'))
        return
      }
      setDefaultProductName(res.result.defaults?.productName || 'Open Mercato')
      applyLoadedProfile(res.result.profile ?? null)
    } catch (error) {
      reportTelemetryError(error, { module: 'branding_profiles', code: 'branding_profiles.load_failed' })
      setLoadError(tRef.current('branding_profiles.errors.loadFailed', 'Failed to load tenant branding profile.'))
    } finally {
      setLoading(false)
    }
  }, [applyLoadedProfile])

  React.useEffect(() => {
    void fetchProfile()
  }, [fetchProfile])

  useAppEvent(
    'branding_profiles.profile.*',
    () => {
      router.refresh()
      if (!isDirtyRef.current) void fetchProfile()
    },
    [fetchProfile, router],
  )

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
      const errorMessage = t('branding_profiles.errors.saveFailed', 'Failed to save tenant branding profile.')
      if (!canManage || !derived.valid) throw createCrudFormError(errorMessage)
      setSaving(true)
      setServerErrors({})
      try {
        const payload = buildBrandingSavePayload(values, lightLogo, darkLogo)
        const res = await updateCrud<{ profile: SerializedProfile }>(
          PROFILE_API_PATH,
          payload,
          { errorMessage },
        )
        if (!res.result?.profile) throw createCrudFormError(errorMessage)
        applyLoadedProfile(res.result.profile)
        flash(t('branding_profiles.flash.saved', 'Tenant branding saved.'), 'success')
        router.refresh()
      } catch (error) {
        const { fieldErrors } = normalizeCrudServerError(error)
        if (fieldErrors) setServerErrors(fieldErrors)
        throw error
      } finally {
        setSaving(false)
      }
    },
    [applyLoadedProfile, canManage, darkLogo, derived.valid, lightLogo, router, t],
  )

  const handleResetConfirm = React.useCallback(async () => {
    if (!canManage || !profile) return
    const errorMessage = t('branding_profiles.errors.resetFailed', 'Failed to reset tenant branding profile.')
    setResetting(true)
    try {
      await runReset({
        headerMode: 'request-local',
        context: {
          formId: BRANDING_FORM_ID,
          operation: 'delete',
          recordId: profile.id,
          resourceId: profile.id,
          resourceKind: PROFILE_RESOURCE_KIND,
          retryLastMutation,
        },
        operation: (headers) => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(profile.updatedAt),
          () => deleteCrud(PROFILE_API_PATH, { headers, errorMessage }),
        ),
        onSuccess: () => {
          setResetDialogOpen(false)
          applyLoadedProfile(null)
          flash(t('branding_profiles.flash.reset', 'Tenant branding reset to platform defaults.'), 'success')
          router.refresh()
        },
      })
    } catch (error) {
      if (!extractOptimisticLockConflict(error) && !extractRecordLockConflict(error)) {
        flash(normalizeCrudServerError(error).message || errorMessage, 'error')
      }
    } finally {
      setResetting(false)
    }
  }, [applyLoadedProfile, canManage, profile, retryLastMutation, router, runReset, t])

  const initialValues = React.useMemo(() => toFormValues(profile), [profile])
  const previewName = draft.productName.trim() || defaultProductName

  const groups = React.useMemo(
    () =>
      buildBrandingFormGroups({
        t,
        canManage,
        defaultProductName,
        previewName,
        lightLogo,
        darkLogo,
        contrast: derived.contrast,
        serverErrors,
        onSyncDraft: setDraft,
        onChangeLight: setLightLogo,
        onChangeDark: setDarkLogo,
      }),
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
            injectionSpotId={crudFormExtensionSpotId(PROFILE_RESOURCE_KIND)}
            resourceKind={PROFILE_RESOURCE_KIND}
            resourceId={profile?.id}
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
