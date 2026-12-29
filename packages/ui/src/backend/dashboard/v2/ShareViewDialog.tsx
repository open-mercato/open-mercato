"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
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

type RecipientKind = 'user' | 'role'
type RecipientPage = { items?: RecipientOption[]; total?: number; page?: number; pageSize?: number }

const RECIPIENTS_ENDPOINT = '/api/dashboards/views/share-recipients'
const SEARCH_DELAY_MS = 250

function recipientsUrl(kind: RecipientKind, params: { page?: number; q?: string; ids?: string[] }): string {
  const search = new URLSearchParams({ kind })
  if (params.page) search.set('page', String(params.page))
  if (params.q) search.set('q', params.q)
  if (params.ids) search.set('ids', params.ids.join(','))
  return `${RECIPIENTS_ENDPOINT}?${search.toString()}`
}

function RecipientPicker({ kind, label, searchPlaceholder, selected, onToggle }: {
  kind: RecipientKind
  label: string
  searchPlaceholder: string
  selected: Set<string>
  onToggle: (id: string, next: boolean) => void
}) {
  const t = useT()
  const [query, setQuery] = React.useState('')
  const [search, setSearch] = React.useState('')
  const [items, setItems] = React.useState<RecipientOption[]>([])
  const [known, setKnown] = React.useState<Map<string, RecipientOption>>(new Map())
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [loading, setLoading] = React.useState(true)
  const [failed, setFailed] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  const requestRef = React.useRef(0)

  React.useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), SEARCH_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [query])

  const remember = React.useCallback((options: RecipientOption[]) => {
    if (options.length === 0) return
    setKnown((prev) => {
      const next = new Map(prev)
      for (const option of options) next.set(option.id, option)
      return next
    })
  }, [])

  const loadPage = React.useCallback(async (pageNumber: number, append: boolean) => {
    const requestId = ++requestRef.current
    setLoading(true)
    setFailed(false)
    try {
      const call = await apiCall<RecipientPage>(recipientsUrl(kind, { page: pageNumber, q: search || undefined }))
      if (requestId !== requestRef.current) return
      if (!call.ok || !call.result) {
        setFailed(true)
        return
      }
      const pageItems = call.result.items ?? []
      remember(pageItems)
      setItems((prev) => (append ? [...prev, ...pageItems] : pageItems))
      setTotal(call.result.total ?? pageItems.length)
      setPage(pageNumber)
    } catch (err) {
      logger.error('Failed to load share recipients', { err, kind })
      if (requestId === requestRef.current) setFailed(true)
    } finally {
      if (requestId === requestRef.current) setLoading(false)
    }
  }, [kind, remember, search])

  React.useEffect(() => { void loadPage(1, false) }, [loadPage, attempt])

  const unresolvedSelected = React.useMemo(() => [...selected].filter((id) => !known.has(id)), [known, selected])
  const unresolvedKey = unresolvedSelected.join(',')
  React.useEffect(() => {
    if (!unresolvedKey) return
    let cancelled = false
    void apiCall<RecipientPage>(recipientsUrl(kind, { ids: unresolvedKey.split(',') }))
      .then((call) => { if (!cancelled && call.ok) remember(call.result?.items ?? []) })
      .catch((err) => logger.error('Failed to resolve selected share recipients', { err, kind }))
    return () => { cancelled = true }
  }, [kind, remember, unresolvedKey])

  const selectedOptions = [...selected].map((id) => known.get(id)).filter((option): option is RecipientOption => !!option)
  const visible = [...selectedOptions, ...items.filter((option) => !selected.has(option.id))]
  const hasMore = items.length < total

  return (
    <div className="space-y-2">
      <p className="text-xs uppercase tracking-widest text-muted-foreground">{label}</p>
      <SearchInput value={query} onChange={setQuery} placeholder={searchPlaceholder} aria-label={searchPlaceholder} size="sm" />
      {failed ? (
        <ErrorMessage
          label={t('dashboard.v2.share.recipientsFailed')}
          action={<Button type="button" variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>{t('dashboard.v2.share.retry')}</Button>}
        />
      ) : null}
      <div className="max-h-44 space-y-1 overflow-y-auto rounded-md border border-border p-2" aria-busy={loading}>
        {visible.map((option) => (
          <label key={option.id} className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1 hover:bg-muted">
            <Checkbox checked={selected.has(option.id)} onCheckedChange={(next) => onToggle(option.id, next === true)} />
            <span className="min-w-0 flex-1 truncate text-sm">{option.label}</span>
            {option.sublabel ? <span className="truncate text-xs text-muted-foreground">{option.sublabel}</span> : null}
          </label>
        ))}
        {!loading && !failed && visible.length === 0 ? (
          <p className="px-1 py-1 text-sm text-muted-foreground">{t('dashboard.v2.share.noMatches')}</p>
        ) : null}
        {loading ? <div className="flex justify-center py-2"><Spinner className="h-4 w-4 text-muted-foreground" /></div> : null}
        {hasMore && !loading && !failed ? (
          <Button type="button" variant="ghost" size="sm" className="w-full" onClick={() => { void loadPage(page + 1, true) }}>
            {t('dashboard.v2.share.showMore')}
          </Button>
        ) : null}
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
  const [selectedUsers, setSelectedUsers] = React.useState<Set<string>>(new Set())
  const [selectedRoles, setSelectedRoles] = React.useState<Set<string>>(new Set())
  const [isDefault, setIsDefault] = React.useState(false)
  const [canSetDefault, setCanSetDefault] = React.useState(false)
  const [everyone, setEveryone] = React.useState(false)
  const [canShareEveryone, setCanShareEveryone] = React.useState(false)
  const [version, setVersion] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [loadedPresetId, setLoadedPresetId] = React.useState<string | null>(null)
  const savingRef = React.useRef(false)

  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setLoadedPresetId(null)
    setSelectedUsers(new Set())
    setSelectedRoles(new Set())
    setEveryone(false)
    setIsDefault(false)
    setVersion(null)
    const load = async () => {
      try {
        const sharesCall = await apiCall<ShareState>(`/api/dashboards/views/shares?presetId=${encodeURIComponent(presetId)}`)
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
        setLoadedPresetId(presetId)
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

  const canSubmit = open && !loading && !saving && !error && loadedPresetId === presetId

  const submit = React.useCallback(async () => {
    // The keyboard shortcut reaches here as well as the button, so the dialog only saves the
    // recipients it loaded for this view, once at a time.
    if (!canSubmit || savingRef.current) return
    savingRef.current = true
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
      savingRef.current = false
      setSaving(false)
    }
  }, [canSubmit, canSetDefault, canShareEveryone, everyone, isDefault, onOpenChange, onShared, presetId, presetName, retryLastMutation, runMutation, selectedRoles, selectedUsers, t, version])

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
                <RecipientPicker kind="role" label={t('dashboard.v2.share.roles')} searchPlaceholder={t('dashboard.v2.share.searchRoles')} selected={selectedRoles} onToggle={toggleRole} />
                <RecipientPicker kind="user" label={t('dashboard.v2.share.users')} searchPlaceholder={t('dashboard.v2.share.searchUsers')} selected={selectedUsers} onToggle={toggleUser} />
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
          <Button type="button" disabled={!canSubmit} onClick={() => { void submit() }}>{t('dashboard.v2.share.submit')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
