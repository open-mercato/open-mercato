"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'

const logger = createLogger('ui').child({ component: 'DashboardShareViewDialog' })

type RecipientOption = { id: string; label: string; sublabel?: string | null }

type ShareViewDialogProps = {
  open: boolean
  presetId: string
  presetName: string
  onOpenChange: (open: boolean) => void
  onShared?: () => void
}

type ShareState = {
  userIds: string[]
  roleIds: string[]
  /** The view is open to every member of the organization. */
  everyone?: boolean
  isDefault: boolean
  canSetDefault: boolean
  canShareEveryone?: boolean
  /** Version of the recipient list, sent back so a save from an older copy answers 409. */
  version?: string
}

function RecipientList({ label, options, selected, onToggle }: {
  label: string
  options: RecipientOption[]
  selected: Set<string>
  onToggle: (id: string, next: boolean) => void
}) {
  if (options.length === 0) return null
  return (
    <div className="space-y-1">
      <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">{label}</p>
      <div className="max-h-44 space-y-1 overflow-y-auto rounded-md border border-border p-2">
        {options.map((option) => (
          <label key={option.id} className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1 hover:bg-muted">
            <Checkbox checked={selected.has(option.id)} onCheckedChange={(next) => onToggle(option.id, next === true)} />
            <span className="min-w-0 flex-1 truncate text-sm">{option.label}</span>
            {option.sublabel ? <span className="truncate text-xs text-muted-foreground">{option.sublabel}</span> : null}
          </label>
        ))}
      </div>
    </div>
  )
}

export function ShareViewDialog({ open, presetId, presetName, onOpenChange, onShared }: ShareViewDialogProps) {
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'dashboard.v2.viewShares', blockedMessage: t('dashboard.v2.share.failed') })
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [users, setUsers] = React.useState<RecipientOption[]>([])
  const [roles, setRoles] = React.useState<RecipientOption[]>([])
  const [selectedUsers, setSelectedUsers] = React.useState<Set<string>>(new Set())
  const [selectedRoles, setSelectedRoles] = React.useState<Set<string>>(new Set())
  const [isDefault, setIsDefault] = React.useState(false)
  const [canSetDefault, setCanSetDefault] = React.useState(false)
  const [everyone, setEveryone] = React.useState(false)
  const [canShareEveryone, setCanShareEveryone] = React.useState(false)
  const [version, setVersion] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)

  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    const load = async () => {
      try {
        const [sharesCall, usersCall, rolesCall] = await Promise.all([
          apiCall<ShareState>(`/api/dashboards/views/shares?presetId=${encodeURIComponent(presetId)}`),
          apiCall<{ items?: Array<{ id: string; email: string; name: string | null }> }>('/api/auth/users?page=1&pageSize=100'),
          apiCall<{ items?: Array<{ id: string; name: string; usersCount?: number }> }>('/api/auth/roles?page=1&pageSize=100'),
        ])
        if (cancelled) return
        if (!sharesCall.ok || !sharesCall.result) {
          setError(sharesCall.status === 403 ? t('dashboard.v2.share.forbidden') : t('dashboard.v2.share.loadFailed'))
          return
        }
        setSelectedUsers(new Set(sharesCall.result.userIds ?? []))
        setSelectedRoles(new Set(sharesCall.result.roleIds ?? []))
        setIsDefault(!!sharesCall.result.isDefault)
        setCanSetDefault(!!sharesCall.result.canSetDefault)
        setEveryone(!!sharesCall.result.everyone)
        setCanShareEveryone(!!sharesCall.result.canShareEveryone)
        setVersion(sharesCall.result.version ?? null)
        setUsers((usersCall.result?.items ?? []).map((user) => ({ id: user.id, label: user.name || user.email, sublabel: user.name ? user.email : null })))
        setRoles((rolesCall.result?.items ?? []).map((role) => ({ id: role.id, label: role.name })))
      } catch (err) {
        logger.error('Failed to load share dialog data', { err })
        if (!cancelled) setError(t('dashboard.v2.share.loadFailed'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [open, presetId, reloadToken, t])

  const toggleUser = React.useCallback((id: string, next: boolean) => {
    setSelectedUsers((prev) => {
      const set = new Set(prev)
      if (next) set.add(id)
      else set.delete(id)
      return set
    })
  }, [])

  const toggleRole = React.useCallback((id: string, next: boolean) => {
    setSelectedRoles((prev) => {
      const set = new Set(prev)
      if (next) set.add(id)
      else set.delete(id)
      return set
    })
  }, [])

  const submit = React.useCallback(async () => {
    setSaving(true)
    try {
      const payload = {
        presetId,
        userIds: [...selectedUsers],
        roleIds: [...selectedRoles],
        everyone: canShareEveryone ? everyone : false,
        isDefault: canSetDefault ? isDefault : false,
      }
      await runMutation({
        operation: async () => {
          const call = await withScopedApiRequestHeaders(buildOptimisticLockHeader(version), () => apiCall<{ version?: string }>('/api/dashboards/views/shares', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }))
          if (!call.ok) throw Object.assign(new Error(`[internal] share failed with status ${call.status}`), { status: call.status, body: call.result })
          return call
        },
        context: { entityId: 'dashboards.viewShares', operation: 'update', retryLastMutation },
        mutationPayload: payload,
      })
      const shared = payload.everyone || payload.userIds.length > 0 || payload.roleIds.length > 0
      flash(shared ? t('dashboard.v2.share.saved', { name: presetName }) : t('dashboard.v2.share.unshared', { name: presetName }), 'success')
      onShared?.()
      onOpenChange(false)
    } catch (err) {
      if (surfaceRecordConflict(err, t, { title: t('dashboard.v2.share.conflictTitle'), onRefresh: () => setReloadToken((value) => value + 1) })) return
      logger.error('Failed to save view shares', { err })
      flash(t('dashboard.v2.share.failed'), 'error')
    } finally {
      setSaving(false)
    }
  }, [canSetDefault, canShareEveryone, everyone, isDefault, onOpenChange, onShared, presetId, presetName, retryLastMutation, runMutation, selectedRoles, selectedUsers, t, version])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void submit()
    }
  }, [submit])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>{t('dashboard.v2.share.title', { name: presetName })}</DialogTitle>
        </DialogHeader>
        {loading ? (
          <div className="flex items-center justify-center py-8"><Spinner className="h-6 w-6 text-muted-foreground" /></div>
        ) : error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : (
          <div className="space-y-4">
            {canShareEveryone || everyone ? (
              <SwitchField
                label={t('dashboard.v2.share.everyone')}
                checked={everyone}
                disabled={!canShareEveryone}
                onCheckedChange={setEveryone}
              />
            ) : null}
            {everyone ? null : (
              <>
                <RecipientList label={t('dashboard.v2.share.roles')} options={roles} selected={selectedRoles} onToggle={toggleRole} />
                <RecipientList label={t('dashboard.v2.share.users')} options={users} selected={selectedUsers} onToggle={toggleUser} />
              </>
            )}
            {canSetDefault ? (
              <SwitchField
                label={t('dashboard.v2.share.defaultToggle')}
                description={t('dashboard.v2.share.defaultDescription')}
                checked={isDefault}
                onCheckedChange={setIsDefault}
              />
            ) : null}
            <p className="text-xs text-muted-foreground">{t('dashboard.v2.share.aclInfo')}</p>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('dashboard.v2.edit.cancel')}</Button>
          <Button type="button" disabled={loading || saving || !!error} onClick={() => { void submit() }}>{t('dashboard.v2.share.submit')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
