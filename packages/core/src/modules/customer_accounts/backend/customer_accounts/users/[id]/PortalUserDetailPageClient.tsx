"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { RecordNotFoundState, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { buildPortalUrlPattern } from '../../../../lib/portalUrl'

type UserDetail = {
  id: string
  tenantId?: string
  organizationId?: string | null
  displayName: string
  email: string
  emailVerifiedAt: string | null
  isActive: boolean
  lastLoginAt: string | null
  personEntityId: string | null
  customerEntityId: string | null
  createdAt: string
  updatedAt: string | null
  roles: Array<{ id: string; name: string; slug: string }>
  sessions: Array<{
    id: string
    ipAddress: string | null
    userAgent: string | null
    lastUsedAt: string | null
    createdAt: string
    expiresAt: string
  }>
}

function formatDate(value: string | null | undefined, fallback: string, locale: string): string {
  return formatDisplayDateTime(value, locale) ?? fallback
}

function ResetPasswordDialog({
  open,
  onOpenChange,
  userId,
  onRunMutation,
  triggerRef,
}: {
  open: boolean
  onOpenChange: (next: boolean) => void
  userId: string
  onRunMutation: <T>(operation: () => Promise<T>) => Promise<T>
  triggerRef?: React.RefObject<HTMLButtonElement | null>
}) {
  const t = useT()
  const [newPassword, setNewPassword] = React.useState('')
  const [isSubmitting, setIsSubmitting] = React.useState(false)
  const wasOpenRef = React.useRef(false)

  React.useEffect(() => {
    if (wasOpenRef.current && !open && triggerRef?.current) {
      triggerRef.current.focus()
    }
    wasOpenRef.current = open
  }, [open, triggerRef])

  const handleSubmit = React.useCallback(async (event: React.FormEvent) => {
    event.preventDefault()
    if (!newPassword.trim() || newPassword.length < 8) {
      flash(t('customer_accounts.admin.detail.resetPassword.error.minLength', 'Password must be at least 8 characters'), 'error')
      return
    }
    setIsSubmitting(true)
    try {
      await onRunMutation(async () => {
        const call = await apiCall<{ ok: boolean; error?: string }>(
          `/api/customer_accounts/admin/users/${encodeURIComponent(userId)}/reset-password`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ newPassword }),
          },
        )
        if (!call.ok) {
          flash(call.result?.error || t('customer_accounts.admin.detail.resetPassword.error.save', 'Failed to reset password'), 'error')
          return
        }
        flash(t('customer_accounts.admin.detail.resetPassword.flash.success', 'Password reset successfully'), 'success')
        setNewPassword('')
        onOpenChange(false)
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.detail.resetPassword.error.save', 'Failed to reset password')
      flash(message, 'error')
    } finally {
      setIsSubmitting(false)
    }
  }, [newPassword, onOpenChange, onRunMutation, t, userId])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      const form = (event.target as HTMLElement).closest('form')
      if (form) form.requestSubmit()
    }
  }, [])

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) setNewPassword(''); onOpenChange(next) }}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={(event) => {
          if (triggerRef?.current) {
            event.preventDefault()
            triggerRef.current.focus()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('customer_accounts.admin.detail.resetPassword.title', 'Reset Password')}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => { void handleSubmit(event) }} onKeyDown={handleKeyDown} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="reset-password">
              {t('customer_accounts.admin.detail.resetPassword.fields.newPassword', 'New Password')}
            </label>
            <PasswordInput
              id="reset-password"
              required
              minLength={8}
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              placeholder={t('customer_accounts.admin.detail.resetPassword.fields.placeholder', 'Min. 8 characters')}
              autoComplete="new-password"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => { setNewPassword(''); onOpenChange(false) }}>
              {t('customer_accounts.admin.detail.resetPassword.actions.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting
                ? t('customer_accounts.admin.detail.resetPassword.actions.resetting', 'Resetting...')
                : t('customer_accounts.admin.detail.resetPassword.actions.reset', 'Reset Password')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function ChangeEmailDialog({
  open,
  onOpenChange,
  userId,
  currentEmail,
  updatedAt,
  onRunMutation,
  onSuccess,
  triggerRef,
}: {
  open: boolean
  onOpenChange: (next: boolean) => void
  userId: string
  currentEmail: string
  updatedAt: string | null
  onRunMutation: <T>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>) => Promise<T>
  onSuccess: (next: { email: string; updatedAt: string | null }) => void
  triggerRef?: React.RefObject<HTMLButtonElement | null>
}) {
  const t = useT()
  const [newEmail, setNewEmail] = React.useState('')
  const [formError, setFormError] = React.useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = React.useState(false)
  const wasOpenRef = React.useRef(false)

  React.useEffect(() => {
    if (wasOpenRef.current && !open && triggerRef?.current) {
      triggerRef.current.focus()
    }
    wasOpenRef.current = open
  }, [open, triggerRef])

  const handleClose = React.useCallback((next: boolean) => {
    if (!next) {
      setNewEmail('')
      setFormError(null)
    }
    onOpenChange(next)
  }, [onOpenChange])

  const handleSubmit = React.useCallback(async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = newEmail.trim()
    if (!trimmed) {
      const msg = t('customer_accounts.admin.detail.changeEmail.error.required', 'New email address is required')
      setFormError(msg)
      flash(msg, 'error')
      return
    }
    if (trimmed.toLowerCase() === currentEmail.toLowerCase().trim()) {
      const msg = t('customer_accounts.admin.detail.changeEmail.error.unchanged', 'New email address must be different from the current email address')
      setFormError(msg)
      flash(msg, 'error')
      return
    }
    setFormError(null)
    setIsSubmitting(true)
    try {
      await onRunMutation(async () => {
        const call = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt),
          () => apiCall<{ ok: boolean; email?: string; updatedAt?: string | null; code?: string; error?: string }>(
            `/api/customer_accounts/admin/users/${encodeURIComponent(userId)}/change-email`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ email: trimmed }),
            },
          ),
        )
        if (!call.ok) {
          const code = call.result?.code
          if (code !== 'customer_accounts.email_taken' && code !== 'customer_accounts.user_anonymized') {
            if (surfaceRecordConflict({ status: call.status, body: call.result }, t)) {
              handleClose(false)
              return
            }
          }
          const message = call.result?.error || t('customer_accounts.admin.detail.changeEmail.error.save', 'Failed to change sign-in email')
          setFormError(message)
          flash(message, 'error')
          return
        }
        flash(
          t(
            'customer_accounts.admin.detail.changeEmail.flash.success',
            'Sign-in email updated. Verification link sent to the new address.',
          ),
          'success',
        )
        onSuccess({
          email: call.result?.email ?? trimmed.toLowerCase(),
          updatedAt: call.result?.updatedAt ?? updatedAt,
        })
        handleClose(false)
      }, { id: userId })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.detail.changeEmail.error.save', 'Failed to change sign-in email')
      setFormError(message)
      flash(message, 'error')
    } finally {
      setIsSubmitting(false)
    }
  }, [currentEmail, handleClose, newEmail, onRunMutation, onSuccess, t, updatedAt, userId])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      const form = (event.target as HTMLElement).closest('form')
      if (form) form.requestSubmit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      handleClose(false)
    }
  }, [handleClose])

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={(event) => {
          if (triggerRef?.current) {
            event.preventDefault()
            triggerRef.current.focus()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('customer_accounts.admin.detail.changeEmail.title', 'Change sign-in email')}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => { void handleSubmit(event) }} onKeyDown={handleKeyDown} className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {t(
              'customer_accounts.admin.detail.changeEmail.description',
              'All active sessions will be signed out and the user must verify the new email address before signing in again. A notice will also be sent to the current address.',
            )}
          </p>
          <div className="space-y-1 text-sm">
            <span className="text-muted-foreground">
              {t('customer_accounts.admin.detail.changeEmail.fields.currentEmail', 'Current email')}:{' '}
            </span>
            <span className="font-medium">{currentEmail}</span>
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="change-email-input">
              {t('customer_accounts.admin.detail.changeEmail.fields.newEmail', 'New email address')}
            </label>
            <Input
              id="change-email-input"
              type="email"
              required
              value={newEmail}
              onChange={(event) => {
                setNewEmail(event.target.value)
                if (formError) setFormError(null)
              }}
              placeholder={t('customer_accounts.admin.detail.changeEmail.fields.placeholder', 'new.address@example.com')}
              autoComplete="email"
            />
          </div>
          {formError && (
            <p className="text-sm text-destructive" role="alert">
              {formError}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => handleClose(false)}>
              {t('customer_accounts.admin.detail.changeEmail.actions.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting
                ? t('customer_accounts.admin.detail.changeEmail.actions.submitting', 'Updating...')
                : t('customer_accounts.admin.detail.changeEmail.actions.submit', 'Change sign-in email')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export type PortalUserDetailPageClientProps = {
  params?: { id?: string }
  portalOrigin: string
  canManage?: boolean
}

type RoleOptionsState = {
  organizationId: string | null
  status: 'loading' | 'ready' | 'error'
  items: Array<{ id: string; name: string }>
}

export function PortalUserDetailPageClient({ params, portalOrigin, canManage: serverCanManage }: PortalUserDetailPageClientProps) {
  const id = params?.id
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const { payload: backendChromePayload, isReady: backendChromeReady } = useBackendChrome()
  const chromeHasGrants = backendChromeReady && Array.isArray(backendChromePayload?.grantedFeatures)
  const hasChromeManageGrant = chromeHasGrants && hasFeature(backendChromePayload?.grantedFeatures, 'customer_accounts.manage')
  const canManage = serverCanManage === undefined
    ? hasChromeManageGrant
    : serverCanManage && (!chromeHasGrants || hasChromeManageGrant)
  const canViewPeople = chromeHasGrants && hasFeature(backendChromePayload?.grantedFeatures, 'customers.people.view')
  const canViewCompanies = chromeHasGrants && hasFeature(backendChromePayload?.grantedFeatures, 'customers.companies.view')
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [data, setData] = React.useState<UserDetail | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [isSaving, setIsSaving] = React.useState(false)
  const [editActive, setEditActive] = React.useState<boolean | null>(null)
  const [editDisplayName, setEditDisplayName] = React.useState('')
  const [roleOptionsState, setRoleOptionsState] = React.useState<RoleOptionsState>({ organizationId: null, status: 'loading', items: [] })
  const [roleOptionsReloadKey, setRoleOptionsReloadKey] = React.useState(0)
  const [selectedRoleIds, setSelectedRoleIds] = React.useState<string[]>([])
  const [resetPasswordOpen, setResetPasswordOpen] = React.useState(false)
  const [changeEmailOpen, setChangeEmailOpen] = React.useState(false)
  const changeEmailTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const resetPasswordTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const [isVerifying, setIsVerifying] = React.useState(false)
  const [editPersonEntityId, setEditPersonEntityId] = React.useState<string | null>(null)
  const [editCustomerEntityId, setEditCustomerEntityId] = React.useState<string | null>(null)
  const [personSearchQuery, setPersonSearchQuery] = React.useState('')
  const [companySearchQuery, setCompanySearchQuery] = React.useState('')
  const [personResults, setPersonResults] = React.useState<Array<{ id: string; label: string }>>([])
  const [companyResults, setCompanyResults] = React.useState<Array<{ id: string; label: string }>>([])
  const [personName, setPersonName] = React.useState<string | null>(null)
  const [companyName, setCompanyName] = React.useState<string | null>(null)
  const [isSendingResetLink, setIsSendingResetLink] = React.useState(false)
  const [resetLinkUrl, setResetLinkUrl] = React.useState<string | null>(null)

  const mutationContextId = `customer_accounts:user:${id ?? 'pending'}`
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    entityType: string
    entityId?: string
  }>({
    contextId: mutationContextId,
  })

  const runMutationWithContext = React.useCallback(
    async <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>): Promise<T> => {
      return runMutation({
        operation,
        mutationPayload,
        context: { entityType: 'customer_accounts:user', entityId: id },
      })
    },
    [id, runMutation],
  )

  React.useEffect(() => {
    if (!id) {
      setIsNotFound(true)
      setIsLoading(false)
      return
    }
    let cancelled = false
    async function load() {
      setIsLoading(true)
      setError(null)
      setIsNotFound(false)
      try {
        const payload = await readApiResultOrThrow<UserDetail>(
          `/api/customer_accounts/admin/users/${encodeURIComponent(id!)}`,
          undefined,
          { errorMessage: t('customer_accounts.admin.detail.error.load', 'Failed to load user') },
        )
        if (cancelled) return
        setData(payload)
        setEditActive(payload.isActive)
        setEditDisplayName(payload.displayName)
        setSelectedRoleIds(payload.roles.map((role) => role.id))
        setEditPersonEntityId(payload.personEntityId)
        setEditCustomerEntityId(payload.customerEntityId)
      } catch (err) {
        if (cancelled) return
        if ((err as { status?: number }).status === 404) {
          setIsNotFound(true)
        } else {
          const message = err instanceof Error ? err.message : t('customer_accounts.admin.detail.error.load', 'Failed to load user')
          setError(message)
        }
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [id, t])

  const userOrganizationId = data?.organizationId ?? null

  React.useEffect(() => {
    if (!canManage || !userOrganizationId) return
    let cancelled = false
    // Key the options to the organization they were loaded for, so options of a
    // previously opened organization are never offered for another one.
    setRoleOptionsState({ organizationId: userOrganizationId, status: 'loading', items: [] })
    async function loadRoles() {
      try {
        const query = new URLSearchParams({ pageSize: '100', organizationId: userOrganizationId! })
        const call = await apiCall<{ items?: Array<{ id: string; name: string }> }>(
          `/api/customer_accounts/admin/roles?${query.toString()}`,
        )
        if (cancelled) return
        if (!call.ok) {
          setRoleOptionsState({ organizationId: userOrganizationId, status: 'error', items: [] })
          return
        }
        const items = Array.isArray(call.result?.items) ? call.result!.items : []
        setRoleOptionsState({
          organizationId: userOrganizationId,
          status: 'ready',
          items: items.filter((item) => typeof item?.id === 'string' && typeof item?.name === 'string'),
        })
      } catch {
        if (!cancelled) setRoleOptionsState({ organizationId: userOrganizationId, status: 'error', items: [] })
      }
    }
    loadRoles()
    return () => { cancelled = true }
  }, [canManage, userOrganizationId, roleOptionsReloadKey])

  const roleOptionsStatus: RoleOptionsState['status'] =
    roleOptionsState.organizationId === userOrganizationId ? roleOptionsState.status : 'loading'
  const availableRoles = roleOptionsStatus === 'ready' ? roleOptionsState.items : []

  const personEntityId = data?.personEntityId ?? null
  const customerEntityId = data?.customerEntityId ?? null

  React.useEffect(() => {
    if (!personEntityId || !canViewPeople) {
      setPersonName(null)
      return
    }
    let cancelled = false
    async function loadPersonName() {
      try {
        const call = await apiCall<{ person?: { id?: string; displayName?: string | null } }>(
          `/api/customers/people/${encodeURIComponent(personEntityId!)}`,
        )
        if (!cancelled && call.ok && call.result?.person) {
          setPersonName(call.result.person.displayName || call.result.person.id || null)
        }
      } catch { /* ignore */ }
    }
    void loadPersonName()
    return () => { cancelled = true }
  }, [canViewPeople, personEntityId])

  React.useEffect(() => {
    if (!customerEntityId || !canViewCompanies) {
      setCompanyName(null)
      return
    }
    let cancelled = false
    async function loadCompanyName() {
      try {
        const call = await apiCall<{ company?: { id?: string; displayName?: string | null } }>(
          `/api/customers/companies/${encodeURIComponent(customerEntityId!)}`,
        )
        if (!cancelled && call.ok && call.result?.company) {
          setCompanyName(call.result.company.displayName || call.result.company.id || null)
        }
      } catch { /* ignore */ }
    }
    void loadCompanyName()
    return () => { cancelled = true }
  }, [canViewCompanies, customerEntityId])

  const handleSearchPeople = React.useCallback(async (query: string) => {
    setPersonSearchQuery(query)
    if (query.trim().length < 2) { setPersonResults([]); return }
    try {
      const call = await apiCall<{ items?: Array<{ id: string; first_name?: string; last_name?: string; primary_email?: string }> }>(
        `/api/customers/people?search=${encodeURIComponent(query.trim())}&pageSize=10`,
      )
      if (call.ok && Array.isArray(call.result?.items)) {
        setPersonResults(call.result!.items.map((person) => ({
          id: person.id,
          label: [person.first_name, person.last_name].filter(Boolean).join(' ') || person.primary_email || person.id,
        })))
      }
    } catch { /* ignore */ }
  }, [])

  const handleSearchCompanies = React.useCallback(async (query: string) => {
    setCompanySearchQuery(query)
    if (query.trim().length < 2) { setCompanyResults([]); return }
    try {
      const call = await apiCall<{ items?: Array<{ id: string; display_name?: string }> }>(
        `/api/customers/companies?search=${encodeURIComponent(query.trim())}&pageSize=10`,
      )
      if (call.ok && Array.isArray(call.result?.items)) {
        setCompanyResults(call.result!.items.map((company) => ({
          id: company.id,
          label: company.display_name || company.id,
        })))
      }
    } catch { /* ignore */ }
  }, [])

  const handleSendResetLink = React.useCallback(async () => {
    if (!id) return
    setIsSendingResetLink(true)
    try {
      await runMutationWithContext(async () => {
        const call = await apiCall<{ ok: boolean; resolvedResetLink?: string; error?: string }>(
          `/api/customer_accounts/admin/users/${encodeURIComponent(id)}/send-reset-link`,
          { method: 'POST' },
        )
        if (!call.ok || !call.result?.resolvedResetLink) {
          flash(call.result?.error || t('customer_accounts.admin.detail.sendResetLink.error', 'Failed to generate reset link'), 'error')
          return
        }
        setResetLinkUrl(new URL(call.result.resolvedResetLink, window.location.origin).href)
        flash(t('customer_accounts.admin.detail.sendResetLink.flash.success', 'Reset link generated'), 'success')
      }, { id })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.detail.sendResetLink.error', 'Failed to generate reset link')
      flash(message, 'error')
    } finally {
      setIsSendingResetLink(false)
    }
  }, [id, runMutationWithContext, t])

  const handleSave = React.useCallback(async () => {
    if (!data || !id) return
    setIsSaving(true)
    try {
      await runMutationWithContext(async () => {
        const call = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(data.updatedAt),
          () => apiCall<{ ok: boolean; error?: string; updatedAt?: string | null }>(
            `/api/customer_accounts/admin/users/${encodeURIComponent(id)}`,
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                displayName: editDisplayName.trim() || undefined,
                isActive: editActive,
                roleIds: selectedRoleIds,
                personEntityId: editPersonEntityId,
                customerEntityId: editCustomerEntityId,
              }),
            },
          ),
        )
        if (!call.ok) {
          if (surfaceRecordConflict({ status: call.status, body: call.result }, t)) return
          flash(call.result?.error || t('customer_accounts.admin.detail.error.save', 'Failed to save user'), 'error')
          return
        }
        flash(t('customer_accounts.admin.detail.flash.saved', 'User updated'), 'success')
        setData((prev) => prev ? {
          ...prev,
          isActive: editActive ?? prev.isActive,
          displayName: editDisplayName.trim() || prev.displayName,
          personEntityId: editPersonEntityId,
          customerEntityId: editCustomerEntityId,
          sessions: editActive === false ? [] : prev.sessions,
          updatedAt: call.result?.updatedAt ?? prev.updatedAt,
        } : prev)
      }, { displayName: editDisplayName, isActive: editActive, roleIds: selectedRoleIds, personEntityId: editPersonEntityId, customerEntityId: editCustomerEntityId })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.detail.error.save', 'Failed to save user')
      flash(message, 'error')
    } finally {
      setIsSaving(false)
    }
  }, [data, editActive, editCustomerEntityId, editDisplayName, editPersonEntityId, id, runMutationWithContext, selectedRoleIds, t])

  const handleDelete = React.useCallback(async () => {
    if (!data || !id) return
    const confirmed = await confirm({
      title: t('customer_accounts.admin.confirm.delete', 'Delete user "{{name}}"?', {
        name: data.displayName || data.email,
      }),
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await runMutationWithContext(async () => {
        const call = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(data.updatedAt),
          () => apiCall(
            `/api/customer_accounts/admin/users/${encodeURIComponent(id)}`,
            { method: 'DELETE' },
          ),
        )
        if (!call.ok) {
          if (surfaceRecordConflict({ status: call.status, body: call.result }, t)) return
          flash(t('customer_accounts.admin.error.delete', 'Failed to delete user'), 'error')
          return
        }
        flash(t('customer_accounts.admin.flash.deleted', 'User deleted'), 'success')
        router.push('/backend/customer_accounts/users')
      }, { id })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.error.delete', 'Failed to delete user')
      flash(message, 'error')
    }
  }, [confirm, data, id, router, runMutationWithContext, t])

  const handleVerifyEmail = React.useCallback(async () => {
    if (!data || !id) return
    const confirmed = await confirm({
      title: t('customer_accounts.admin.detail.verifyEmail.confirm', 'Mark email as verified for "{{name}}"?', {
        name: data.displayName || data.email,
      }),
    })
    if (!confirmed) return
    setIsVerifying(true)
    try {
      await runMutationWithContext(async () => {
        const call = await apiCall<{ ok: boolean; error?: string }>(
          `/api/customer_accounts/admin/users/${encodeURIComponent(id)}/verify-email`,
          { method: 'POST' },
        )
        if (!call.ok) {
          flash(call.result?.error || t('customer_accounts.admin.detail.verifyEmail.error', 'Failed to verify email'), 'error')
          return
        }
        flash(t('customer_accounts.admin.detail.verifyEmail.flash.success', 'Email marked as verified'), 'success')
        setData((prev) => prev ? { ...prev, emailVerifiedAt: new Date().toISOString() } : prev)
      }, { id })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.detail.verifyEmail.error', 'Failed to verify email')
      flash(message, 'error')
    } finally {
      setIsVerifying(false)
    }
  }, [confirm, data, id, runMutationWithContext, t])

  const handleRevokeSession = React.useCallback(async (sessionId: string) => {
    if (!id) return
    try {
      await runMutationWithContext(async () => {
        const call = await apiCall(
          `/api/customer_accounts/admin/users/${encodeURIComponent(id)}/sessions/${encodeURIComponent(sessionId)}`,
          { method: 'DELETE' },
        )
        if (!call.ok) {
          flash(t('customer_accounts.admin.detail.error.revokeSession', 'Failed to revoke session'), 'error')
          return
        }
        flash(t('customer_accounts.admin.detail.flash.sessionRevoked', 'Session revoked'), 'success')
        setData((prev) => {
          if (!prev) return prev
          return { ...prev, sessions: prev.sessions.filter((session) => session.id !== sessionId) }
        })
      }, { sessionId })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.detail.error.revokeSession', 'Failed to revoke session')
      flash(message, 'error')
    }
  }, [id, runMutationWithContext, t])

  const handleRoleToggle = React.useCallback((roleId: string) => {
    setSelectedRoleIds((prev) =>
      prev.includes(roleId)
        ? prev.filter((existingId) => existingId !== roleId)
        : [...prev, roleId],
    )
  }, [])

  if (isLoading) {
    return (
      <div className="flex h-[50vh] flex-col items-center justify-center gap-2 text-muted-foreground">
        <Spinner className="h-6 w-6" />
        <span>{t('customer_accounts.admin.detail.loading', 'Loading user...')}</span>
      </div>
    )
  }

  if (isNotFound) {
    return (
      <RecordNotFoundState
        label={t('customer_accounts.admin.detail.error.notFound', 'User not found')}
        backHref="/backend/customer_accounts/users"
        backLabel={t('customer_accounts.admin.detail.actions.backToList', 'Back to list')}
      />
    )
  }

  if (error || !data) {
    return (
      <ErrorMessage
        label={error ?? t('customer_accounts.admin.detail.error.notFound', 'User not found')}
        action={
          <Button asChild variant="outline" size="sm">
            <Link href="/backend/customer_accounts/users">
              {t('customer_accounts.admin.detail.actions.backToList', 'Back to list')}
            </Link>
          </Button>
        }
      />
    )
  }

  const visibleRoles = canManage ? availableRoles : data.roles
  const visibleRolesStatus: RoleOptionsState['status'] = canManage ? roleOptionsStatus : 'ready'

  return (
    <>
      <FormHeader
        mode="detail"
        backHref="/backend/customer_accounts/users"
        backLabel={t('customer_accounts.admin.detail.actions.backToList', 'Back to list')}
        title={data.displayName}
        subtitle={data.email}
        onDelete={canManage ? () => { void handleDelete() } : undefined}
        deleteLabel={t('customer_accounts.admin.detail.actions.delete', 'Delete')}
      />

      <div className="rounded-lg border border-status-info-border bg-status-info-bg p-4">
        <div className="flex items-start gap-3">
          <div className="flex-1">
            <h3 className="text-sm font-medium text-status-info-text">
              {t('customer_accounts.admin.detail.portalAccess.title', 'Customer Portal Access')}
            </h3>
            <p className="mt-1 text-sm text-status-info-text">
              {t('customer_accounts.admin.detail.portalAccess.description', 'This user can access the customer portal at the URL below. The portal provides self-service access to orders, invoices, quotes, and account management.')}
            </p>
            <p className="mt-2 text-xs text-status-info-text">
              {t('customer_accounts.admin.detail.portalAccess.url', 'Portal URL: {url}', {
                url: buildPortalUrlPattern(portalOrigin),
              })}
            </p>
          </div>
        </div>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        <div className="rounded-lg border p-4 space-y-3">
          <h2 className="text-sm font-semibold">{t('customer_accounts.admin.detail.sections.info', 'User Information')}</h2>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between">
              <dt className="text-muted-foreground">{t('customer_accounts.admin.detail.fields.email', 'Email')}</dt>
              <dd>{data.email}</dd>
            </div>
            <div className="flex justify-between items-center">
              <dt className="text-muted-foreground">{t('customer_accounts.admin.detail.fields.emailVerified', 'Email Verified')}</dt>
              <dd className="flex items-center gap-2">
                <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                  data.emailVerifiedAt
                    ? 'bg-status-success-bg text-status-success-text'
                    : 'bg-status-warning-bg text-status-warning-text'
                }`}>
                  {data.emailVerifiedAt
                    ? t('customer_accounts.admin.verified', 'Yes')
                    : t('customer_accounts.admin.unverified', 'No')}
                </span>
                {canManage && !data.emailVerifiedAt && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => { void handleVerifyEmail() }}
                    disabled={isVerifying}
                  >
                    {isVerifying
                      ? t('customer_accounts.admin.detail.verifyEmail.actions.verifying', 'Verifying...')
                      : t('customer_accounts.admin.detail.verifyEmail.actions.verify', 'Mark Verified')}
                  </Button>
                )}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">{t('customer_accounts.admin.detail.fields.lastLogin', 'Last Login')}</dt>
              <dd>{formatDate(data.lastLoginAt, '-', locale)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">{t('customer_accounts.admin.detail.fields.createdAt', 'Created')}</dt>
              <dd>{formatDate(data.createdAt, '-', locale)}</dd>
            </div>
          </dl>
        </div>

        <div className="rounded-lg border p-4 space-y-3">
          <h2 className="text-sm font-semibold">{t('customer_accounts.admin.detail.sections.crmLinks', 'CRM Links')}</h2>
          <div className="space-y-3 text-sm">
            <div className="space-y-1.5">
              <p className="text-muted-foreground">{t('customer_accounts.admin.detail.fields.personEntity', 'Linked Person')}</p>
              {editPersonEntityId ? (
                <div className="flex items-center gap-2">
                  <Link href={`/backend/customers/people/${editPersonEntityId}`} className="text-primary hover:underline">
                    {personName || editPersonEntityId}
                  </Link>
                  {canManage && (
                    <Button type="button" variant="outline" size="sm" onClick={() => { setEditPersonEntityId(null); setPersonName(null) }}>
                      {t('customer_accounts.admin.detail.actions.unlink', 'Unlink')}
                    </Button>
                  )}
                </div>
              ) : !canManage ? (
                <p>-</p>
              ) : (
                <div className="space-y-1">
                  <div className="relative">
                    <Input
                      type="text"
                      value={personSearchQuery}
                      onChange={(event) => { void handleSearchPeople(event.target.value) }}
                      placeholder={t('customer_accounts.admin.detail.fields.searchPerson', 'Search people by name...')}
                    />
                    {personResults.length > 0 && (
                      <div className="absolute z-10 mt-1 w-full rounded-md border bg-background shadow-lg max-h-40 overflow-y-auto">
                        {personResults.map((person) => (
                          <button
                            key={person.id}
                            type="button"
                            className="w-full px-3 py-2 text-left text-sm hover:bg-muted"
                            onClick={() => {
                              setEditPersonEntityId(person.id)
                              setPersonName(person.label)
                              setPersonSearchQuery('')
                              setPersonResults([])
                            }}
                          >
                            {person.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-1.5">
              <p className="text-muted-foreground">{t('customer_accounts.admin.detail.fields.customerEntity', 'Linked Company')}</p>
              {editCustomerEntityId ? (
                <div className="flex items-center gap-2">
                  <Link href={`/backend/customers/companies/${editCustomerEntityId}`} className="text-primary hover:underline">
                    {companyName || editCustomerEntityId}
                  </Link>
                  {canManage && (
                    <Button type="button" variant="outline" size="sm" onClick={() => { setEditCustomerEntityId(null); setCompanyName(null) }}>
                      {t('customer_accounts.admin.detail.actions.unlink', 'Unlink')}
                    </Button>
                  )}
                </div>
              ) : !canManage ? (
                <p>-</p>
              ) : (
                <div className="space-y-1">
                  <div className="relative">
                    <Input
                      type="text"
                      value={companySearchQuery}
                      onChange={(event) => { void handleSearchCompanies(event.target.value) }}
                      placeholder={t('customer_accounts.admin.detail.fields.searchCompany', 'Search companies by name...')}
                    />
                    {companyResults.length > 0 && (
                      <div className="absolute z-10 mt-1 w-full rounded-md border bg-background shadow-lg max-h-40 overflow-y-auto">
                        {companyResults.map((company) => (
                          <button
                            key={company.id}
                            type="button"
                            className="w-full px-3 py-2 text-left text-sm hover:bg-muted"
                            onClick={() => {
                              setEditCustomerEntityId(company.id)
                              setCompanyName(company.label)
                              setCompanySearchQuery('')
                              setCompanyResults([])
                            }}
                          >
                            {company.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
            {canManage && (
              <p className="text-xs text-muted-foreground">
                {t('customer_accounts.admin.detail.crmLinks.hint', 'Changes to CRM links are saved when you click Save Changes below.')}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="rounded-lg border p-4 space-y-4">
        <h2 className="text-sm font-semibold">{t('customer_accounts.admin.detail.sections.settings', 'Account Settings')}</h2>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-3">
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="user-display-name">
                {t('customer_accounts.admin.detail.fields.displayName', 'Display Name')}
              </label>
              <Input
                id="user-display-name"
                type="text"
                value={editDisplayName}
                readOnly={!canManage}
                onChange={(event) => setEditDisplayName(event.target.value)}
              />
            </div>

            <SwitchField
              id="user-active-toggle"
              label={t('customer_accounts.admin.detail.fields.isActive', 'Active')}
              checked={editActive ?? data.isActive}
              disabled={!canManage}
              onCheckedChange={(next) => setEditActive(next)}
            />
          </div>

          <div className="space-y-2">
            <p className="text-sm font-medium">{t('customer_accounts.admin.detail.fields.roles', 'Roles')}</p>
            <div className="flex flex-wrap gap-2">
              {visibleRoles.map((role) => {
                if (!canManage) return <span key={role.id} className="text-sm">{role.name}</span>
                const isSelected = selectedRoleIds.includes(role.id)
                return (
                  <Button
                    key={role.id}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleRoleToggle(role.id)}
                    className={`rounded-full ${
                      isSelected
                        ? 'border-primary bg-primary/10 text-primary'
                        : ''
                    }`}
                  >
                    {role.name}
                  </Button>
                )
              })}
              {visibleRolesStatus === 'loading' && (
                <span className="text-sm text-muted-foreground">
                  {t('customer_accounts.admin.detail.rolesLoading', 'Loading roles...')}
                </span>
              )}
              {visibleRolesStatus === 'error' && (
                <span className="flex items-center gap-2 text-sm text-destructive" role="alert">
                  {t('customer_accounts.admin.detail.rolesLoadError', 'Failed to load roles.')}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setRoleOptionsReloadKey((key) => key + 1)}
                  >
                    {t('customer_accounts.admin.detail.actions.retry', 'Retry')}
                  </Button>
                </span>
              )}
              {visibleRolesStatus === 'ready' && visibleRoles.length === 0 && (
                <span className="text-sm text-muted-foreground">
                  {t('customer_accounts.admin.detail.noRolesAvailable', 'No roles available')}
                </span>
              )}
            </div>
          </div>
        </div>
        {canManage && (
          <div className="pt-2">
            <Button onClick={() => { void handleSave() }} disabled={isSaving}>
              {isSaving
                ? t('customer_accounts.admin.detail.actions.saving', 'Saving...')
                : t('customer_accounts.admin.detail.actions.save', 'Save Changes')}
            </Button>
          </div>
        )}
      </div>

      {canManage && (
        <div className="rounded-lg border p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">{t('customer_accounts.admin.detail.sections.security', 'Security')}</h2>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button ref={changeEmailTriggerRef} type="button" variant="outline" onClick={() => setChangeEmailOpen(true)}>
              {t('customer_accounts.admin.detail.changeEmail.actions.open', 'Change sign-in email')}
            </Button>
            <Button ref={resetPasswordTriggerRef} type="button" variant="outline" onClick={() => setResetPasswordOpen(true)}>
              {t('customer_accounts.admin.detail.resetPassword.actions.open', 'Reset Password')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => { void handleSendResetLink() }}
              disabled={isSendingResetLink}
            >
              {isSendingResetLink
                ? t('customer_accounts.admin.detail.sendResetLink.actions.sending', 'Generating...')
                : t('customer_accounts.admin.detail.sendResetLink.actions.send', 'Send Reset Link')}
            </Button>
          </div>
          {resetLinkUrl && (
            <div className="rounded-md border border-status-info-border bg-status-info-bg p-3">
              <p className="mb-1.5 text-sm font-medium text-status-info-text">
                {t('customer_accounts.admin.detail.sendResetLink.linkLabel', 'Password reset link (valid for 60 minutes):')}
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 break-all rounded bg-status-info-bg px-2 py-1 text-xs text-status-info-text">
                  {resetLinkUrl}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(resetLinkUrl)
                    flash(t('customer_accounts.admin.detail.sendResetLink.flash.copied', 'Link copied to clipboard'), 'success')
                  }}
                >
                  {t('customer_accounts.admin.detail.sendResetLink.actions.copy', 'Copy')}
                </Button>
              </div>
              <p className="mt-1.5 text-xs text-status-info-text">
                {t('customer_accounts.admin.detail.sendResetLink.hint', 'Share this link with the customer to let them set a new password.')}
              </p>
            </div>
          )}
        </div>
      )}

      <div className="rounded-lg border p-4 space-y-3">
        <h2 className="text-sm font-semibold">
          {t('customer_accounts.admin.detail.sections.sessions', 'Active Sessions')}
          {data.sessions.length > 0 && (
            <span className="ml-2 text-xs font-normal text-muted-foreground">({data.sessions.length})</span>
          )}
        </h2>
        {data.sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t('customer_accounts.admin.detail.noSessions', 'No active sessions')}
          </p>
        ) : (
          <div className="divide-y">
            {data.sessions.map((session) => (
              <div key={session.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="font-medium">
                    {session.ipAddress || t('customer_accounts.admin.detail.unknownIp', 'Unknown IP')}
                  </p>
                  <p className="text-xs text-muted-foreground truncate max-w-xs">
                    {session.userAgent || t('customer_accounts.admin.detail.unknownDevice', 'Unknown device')}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t('customer_accounts.admin.detail.fields.lastUsed', 'Last used')}: {formatDate(session.lastUsedAt, '-', locale)}
                  </p>
                </div>
                {canManage && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => { void handleRevokeSession(session.id) }}
                  >
                    {t('customer_accounts.admin.detail.actions.revoke', 'Revoke')}
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {canManage && (
        <>
          <ResetPasswordDialog
            open={resetPasswordOpen}
            onOpenChange={setResetPasswordOpen}
            userId={id!}
            onRunMutation={runMutationWithContext}
            triggerRef={resetPasswordTriggerRef}
          />
          <ChangeEmailDialog
            open={changeEmailOpen}
            onOpenChange={setChangeEmailOpen}
            userId={id!}
            currentEmail={data.email}
            updatedAt={data.updatedAt}
            onRunMutation={runMutationWithContext}
            triggerRef={changeEmailTriggerRef}
            onSuccess={({ email, updatedAt }) => {
              setData((prev) => prev ? {
                ...prev,
                email,
                emailVerifiedAt: null,
                sessions: [],
                updatedAt,
              } : prev)
            }}
          />
        </>
      )}
      <InjectionSpot
        spotId="customer_accounts.portal-user.detail:sections"
        context={{
          customerUserId: data.id,
          tenantId: data.tenantId ?? null,
          organizationId: data.organizationId ?? null,
        }}
      />
      {canManage && ConfirmDialogElement}
    </>
  )
}
