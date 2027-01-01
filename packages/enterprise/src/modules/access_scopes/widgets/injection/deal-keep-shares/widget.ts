import type { InjectionContext, InjectionFieldWidget } from '@open-mercato/shared/modules/widgets/injection'
import { InjectionPosition } from '@open-mercato/shared/modules/widgets/injection-position'
import { KEEP_SHARES_HEADER, RECORD_SHARES_VIEW_FEATURE } from '../../../lib/recordShareContract'

export const KEEP_SHARES_FIELD = 'access_scopes.keepShares'
export const LOADED_OWNER_FIELD = 'access_scopes.loadedOwnerUserId'

type RecordLike = Record<string, unknown>

function asRecord(value: unknown): RecordLike | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as RecordLike
}

function readOwner(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

export function keepSharesHeaders(data: unknown): Record<string, string> | null {
  const source = asRecord(data)
  if (!source || source[KEEP_SHARES_FIELD] !== true) return null
  const loaded = readOwner(source[LOADED_OWNER_FIELD])
  if (!loaded || loaded === readOwner(source.ownerUserId)) return null
  return { [KEEP_SHARES_HEADER]: 'true' }
}

const widget: InjectionFieldWidget = {
  metadata: {
    id: 'access_scopes.injection.deal-keep-shares',
    features: [RECORD_SHARES_VIEW_FEATURE],
    requiredModules: ['customers'],
    priority: 50,
  },
  fields: [
    {
      id: KEEP_SHARES_FIELD,
      label: 'Keep shares when the owner changes',
      labelKey: 'access_scopes.recordShares.keepShares',
      type: 'boolean',
      group: 'details',
      placement: { position: InjectionPosition.After, relativeTo: 'ownerUserId' },
      visibleWhen: { field: LOADED_OWNER_FIELD, operator: 'truthy' },
    },
  ],
  eventHandlers: {
    async transformDisplayData(data) {
      const source = asRecord(data)
      if (!source) return data
      return { ...source, [LOADED_OWNER_FIELD]: readOwner(source.ownerUserId), [KEEP_SHARES_FIELD]: false } as typeof data
    },
    async onBeforeSave(data, _context: InjectionContext) {
      const headers = keepSharesHeaders(data)
      return headers ? { ok: true, requestHeaders: headers } : { ok: true }
    },
  },
}

export default widget
