import type { ModuleDashboardWidgetEntry } from '@open-mercato/shared/modules/registry'
import type { DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { applyDashboardWidgetOverridesToEntries } from '@open-mercato/shared/modules/overrides'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('ui')

type Entry = ModuleDashboardWidgetEntry
type LoadedWidgetModule = DashboardWidgetModule<any>

const cache = new Map<string, Promise<LoadedWidgetModule>>()

// Registration pattern for publishable packages
let _dashboardWidgetEntries: Entry[] | null = null
let registrationWaiters: Array<(entries: Entry[]) => void> = []

function resolveRegistrationWaiters(entries: Entry[]) {
  const waiters = registrationWaiters
  registrationWaiters = []
  for (const resolve of waiters) {
    resolve(entries)
  }
}

export function registerDashboardWidgets(entries: Entry[]) {
  if (_dashboardWidgetEntries !== null && process.env.NODE_ENV === 'development') {
    logger.debug('Dashboard widgets re-registered (this may occur during HMR)')
  }
  _dashboardWidgetEntries = applyDashboardWidgetOverridesToEntries(entries)
  entriesPromise = Promise.resolve(_dashboardWidgetEntries)
  cache.clear()
  resolveRegistrationWaiters(_dashboardWidgetEntries)
}

export function getDashboardWidgets(): Entry[] {
  if (!_dashboardWidgetEntries) {
    // On client-side, bootstrap doesn't run - return empty array gracefully
    if (typeof window !== 'undefined') {
      return []
    }
    throw new Error('[Bootstrap] Dashboard widgets not registered. Call registerDashboardWidgets() at bootstrap.')
  }
  return _dashboardWidgetEntries
}

let entriesPromise: Promise<Entry[]> | null = null

async function getEntries(): Promise<Entry[]> {
  if (_dashboardWidgetEntries) {
    return _dashboardWidgetEntries
  }
  if (!entriesPromise) {
    const promise = typeof window !== 'undefined'
      ? new Promise<Entry[]>((resolve) => {
        registrationWaiters.push(resolve)
      })
      : Promise.resolve().then(() => getDashboardWidgets())
    const trackedPromise = promise.catch((err) => {
      // Clear cache on error so next call can retry after registration
      if (entriesPromise === trackedPromise) {
        entriesPromise = null
      }
      throw err
    })
    entriesPromise = trackedPromise
  }
  return entriesPromise
}

async function findEntry(loaderKey: string): Promise<Entry | undefined> {
  const entries = await getEntries()
  return entries.find((entry) => entry.key === loaderKey)
}

export async function loadDashboardWidgetModule(loaderKey: string): Promise<LoadedWidgetModule | null> {
  const entry = await findEntry(loaderKey)
  if (!entry) return null
  if (!cache.has(loaderKey)) {
    let rawPromise: Promise<unknown>
    try {
      rawPromise = Promise.resolve(entry.loader())
    } catch (err) {
      rawPromise = Promise.reject(err)
    }
    const promise = rawPromise.then((mod) => {
      const candidate = mod as LoadedWidgetModule
      const maybeDefault = (mod as { default?: LoadedWidgetModule }).default
      return maybeDefault ?? candidate
    })
    cache.set(loaderKey, promise)
    // Match the server dashboard loader policy: evict transient rejections only
    // when this exact promise is still current so a concurrent re-registration is
    // never clobbered.
    promise.catch(() => {
      if (cache.get(loaderKey) === promise) cache.delete(loaderKey)
    })
  }
  return cache.get(loaderKey) ?? null
}
