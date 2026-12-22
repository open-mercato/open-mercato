export const ORGANIZATION_SCOPE_CHANGED_EVENT = 'om:organization-scope-changed'

export type OrganizationScopeChangedDetail = {
  organizationId: string | null
  tenantId: string | null
}

function readPersistedScope(): OrganizationScopeChangedDetail {
  if (typeof document === 'undefined') return { organizationId: null, tenantId: null }
  const cookies = document.cookie.split(';').map((entry) => entry.trim())
  const readSelection = (name: string): string | null => {
    const entry = cookies.find((cookie) => cookie.startsWith(`${name}=`))
    const raw = entry?.slice(name.length + 1)
    if (!raw) return null
    try { return decodeURIComponent(raw) || null } catch { return raw }
  }
  const organizationId = readSelection('om_selected_org')
  return {
    organizationId: organizationId === '__all__' ? null : organizationId,
    tenantId: readSelection('om_selected_tenant'),
  }
}

const initialPersistedScope = readPersistedScope()
let currentScope: OrganizationScopeChangedDetail = { organizationId: null, tenantId: null }
let currentVersion = 0
let hasEmitted = false

export function getCurrentOrganizationScope(): OrganizationScopeChangedDetail {
  return { ...currentScope }
}

export function getCurrentOrganizationScopeVersion(): number {
  return currentVersion
}

/**
 * The scope a request sent now runs under, read from the cookies the server resolves it from.
 * Null while no organization cookie exists: the server then picks the organization itself, so
 * the browser cannot name it. A blank or all-organizations cookie is a real selection.
 */
export function readRequestOrganizationScope(): OrganizationScopeChangedDetail | null {
  if (typeof document === 'undefined') return null
  const hasOrganizationCookie = document.cookie.split(';').some((entry) => entry.trim().startsWith('om_selected_org='))
  return hasOrganizationCookie ? readPersistedScope() : null
}

export function emitOrganizationScopeChanged(
  detail: OrganizationScopeChangedDetail,
  initialServerScope?: OrganizationScopeChangedDetail,
): void {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return
  
  // Detect actual changes
  const previousScope = hasEmitted ? currentScope : (initialServerScope ?? initialPersistedScope)
  const hasChanged = 
    previousScope.organizationId !== detail.organizationId ||
    previousScope.tenantId !== detail.tenantId
  // Guard so the very first emission always syncs subscribers, even when the
  // initial scope matches the default all-orgs `{ null, null }` state.
  const isFirstEmit = !hasEmitted
  
  // Update module-level state
  currentScope = { ...detail }
  hasEmitted = true
  
  // Increment version only if actual change detected
  if (hasChanged) {
    currentVersion++
  }
  
  // Only dispatch on real scope changes (or the first emission). Suppressing
  // no-op re-emits avoids spurious DataTable refreshes, chrome refetches, and
  // scope-hook churn when navigating between pages with the same scope.
  if (hasChanged || isFirstEmit) {
    window.dispatchEvent(new CustomEvent<OrganizationScopeChangedDetail>(ORGANIZATION_SCOPE_CHANGED_EVENT, { detail }))
  }
}

/**
 * A guard's answer. `onConfirmed` runs only after every guard allowed the switch, so a guard can
 * defer side effects (such as stopping work) until the switch is certain.
 */
export type OrganizationSwitchGuardDecision = {
  allow: boolean
  onConfirmed?: () => void
}

/**
 * Asked before a user-initiated organization or tenant switch. Resolve `true` (or
 * `{ allow: true }`) to allow the switch, `false` to cancel it. A guard decides on its own
 * whether it needs to prompt.
 */
export type OrganizationSwitchGuard = () =>
  | boolean
  | OrganizationSwitchGuardDecision
  | Promise<boolean | OrganizationSwitchGuardDecision>

export type OrganizationSwitchGuardOptions = {
  /** Guards run in ascending priority order; the first one that returns `false` cancels the switch. Default 100. */
  priority?: number
}

type RegisteredOrganizationSwitchGuard = {
  guard: OrganizationSwitchGuard
  priority: number
  sequence: number
  removed: Promise<void>
  markRemoved: () => void
}

type OrganizationSwitchGuardRegistry = {
  guards: Set<RegisteredOrganizationSwitchGuard>
  sequence: number
  pending: Promise<boolean> | null
}

const ORGANIZATION_SWITCH_GUARDS_KEY = '__openMercatoOrganizationSwitchGuards'

// Kept on globalThis: the guards are registered by @open-mercato/ui while the app's switcher
// reads them, and a module-local registry would split across duplicated module instances.
function getOrganizationSwitchGuardRegistry(): OrganizationSwitchGuardRegistry {
  const holder = globalThis as typeof globalThis & {
    [ORGANIZATION_SWITCH_GUARDS_KEY]?: OrganizationSwitchGuardRegistry
  }
  const existing = holder[ORGANIZATION_SWITCH_GUARDS_KEY]
  if (existing) return existing
  const created: OrganizationSwitchGuardRegistry = { guards: new Set(), sequence: 0, pending: null }
  holder[ORGANIZATION_SWITCH_GUARDS_KEY] = created
  return created
}

export function registerOrganizationSwitchGuard(
  guard: OrganizationSwitchGuard,
  options?: OrganizationSwitchGuardOptions,
): () => void {
  const registry = getOrganizationSwitchGuardRegistry()
  let markRemoved: () => void = () => {}
  const removed = new Promise<void>((resolve) => {
    markRemoved = resolve
  })
  const entry: RegisteredOrganizationSwitchGuard = {
    guard,
    priority: options?.priority ?? 100,
    sequence: registry.sequence++,
    removed,
    markRemoved,
  }
  registry.guards.add(entry)
  return () => {
    registry.guards.delete(entry)
    entry.markRemoved()
  }
}

function normalizeGuardDecision(decision: boolean | OrganizationSwitchGuardDecision): OrganizationSwitchGuardDecision {
  return typeof decision === 'boolean' ? { allow: decision } : decision
}

async function askOrganizationSwitchGuard(
  entry: RegisteredOrganizationSwitchGuard,
): Promise<OrganizationSwitchGuardDecision> {
  try {
    const answer = await Promise.race([
      Promise.resolve(entry.guard()),
      entry.removed.then(() => true),
    ])
    return normalizeGuardDecision(answer)
  } catch {
    return { allow: true }
  }
}

async function runOrganizationSwitchGuards(): Promise<boolean> {
  const { guards } = getOrganizationSwitchGuardRegistry()
  const ordered = Array.from(guards).sort(
    (left, right) => left.priority - right.priority || left.sequence - right.sequence,
  )
  const confirmations: Array<() => void> = []
  for (const entry of ordered) {
    if (!guards.has(entry)) continue
    const decision = await askOrganizationSwitchGuard(entry)
    if (!decision.allow) return false
    if (decision.onConfirmed) confirmations.push(decision.onConfirmed)
  }
  for (const onConfirmed of confirmations) {
    try {
      onConfirmed()
    } catch {
      continue
    }
  }
  return true
}

/**
 * Runs every registered guard before the organization switcher changes the scope. A guard that
 * throws, or is unregistered while it is still asking, does not block the switch. Concurrent calls
 * share the confirmation already in progress.
 */
export function confirmOrganizationSwitch(): Promise<boolean> {
  const registry = getOrganizationSwitchGuardRegistry()
  if (registry.pending) return registry.pending
  const pending = runOrganizationSwitchGuards().finally(() => {
    registry.pending = null
  })
  registry.pending = pending
  return pending
}

export function subscribeOrganizationScopeChanged(
  handler: (detail: OrganizationScopeChangedDetail) => void
): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<OrganizationScopeChangedDetail>).detail ?? { organizationId: null, tenantId: null }
    handler(detail)
  }
  window.addEventListener(ORGANIZATION_SCOPE_CHANGED_EVENT, listener as EventListener)
  return () => {
    window.removeEventListener(ORGANIZATION_SCOPE_CHANGED_EVENT, listener as EventListener)
  }
}

export const ORGANIZATION_SCOPE_SYNC_EVENT = 'om:sync-organization-scope'

export type OrganizationScopeSyncResult = {
  ok: boolean
  scope: OrganizationScopeChangedDetail | null
  aborted?: boolean
}

export type OrganizationScopeSyncDetail = {
  onSettled?: (result: OrganizationScopeSyncResult) => void
}

/**
 * The tenant currently persisted in `om_selected_tenant`, independent of whether
 * `om_selected_org` is set. Returns `null` when unavailable or blank.
 */
export function readPersistedTenantId(): string | null {
  return readPersistedScope().tenantId
}

/**
 * Ask the mounted organization switcher to re-read live scope cookies and refresh
 * its selection from the server. Returns `true` when a listener claimed the sync.
 */
export function requestOrganizationScopeSync(options?: OrganizationScopeSyncDetail): boolean {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return false
  const event = new CustomEvent<OrganizationScopeSyncDetail>(ORGANIZATION_SCOPE_SYNC_EVENT, {
    cancelable: true,
    detail: options ?? {},
  })
  return !window.dispatchEvent(event)
}

export function subscribeOrganizationScopeSync(
  handler: (detail: OrganizationScopeSyncDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (event: Event) => {
    event.preventDefault()
    const detail = (event as CustomEvent<OrganizationScopeSyncDetail>).detail ?? {}
    handler(detail)
  }
  window.addEventListener(ORGANIZATION_SCOPE_SYNC_EVENT, listener as EventListener)
  return () => {
    window.removeEventListener(ORGANIZATION_SCOPE_SYNC_EVENT, listener as EventListener)
  }
}
