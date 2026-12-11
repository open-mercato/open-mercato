import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import {
  createIdsLookupSource,
  pickLookupString,
  type LookupOption,
  type LookupRemoteItem,
  type LookupSource,
} from '@open-mercato/ui/backend/inputs/lookupSources'
import type { AccessScopeRecordShareItem } from '../data/validators'

export type ShareGranteeKind = AccessScopeRecordShareItem['granteeKind']

export const SHARE_GRANTEE_KINDS: readonly ShareGranteeKind[] = ['user', 'team', 'role']

const ROLES_API = '/api/auth/roles'
const ROLES_PAGE_SIZE = '100'

function mapNamed(item: LookupRemoteItem): LookupOption | null {
  const id = pickLookupString(item, 'id')
  if (!id) return null
  return { value: id, label: pickLookupString(item, 'name') || id }
}

export const userShareLookupSource = createIdsLookupSource('access_scopes.record-share.users', '/api/auth/users', (item) => {
  const id = pickLookupString(item, 'id')
  if (!id) return null
  const email = pickLookupString(item, 'email')
  const name = pickLookupString(item, 'name')
  return { value: id, label: name || email || id, description: name && email ? email : null }
})

export const teamShareLookupSource = createIdsLookupSource('access_scopes.record-share.teams', '/api/staff/teams', mapNamed)

async function loadRoles(search?: string): Promise<LookupOption[]> {
  const params = new URLSearchParams({ pageSize: ROLES_PAGE_SIZE })
  const trimmed = (search ?? '').trim()
  if (trimmed.length > 0) params.set('search', trimmed)
  const payload = await readApiResultOrThrow<{ items?: LookupRemoteItem[] }>(`${ROLES_API}?${params.toString()}`, undefined, {
    fallback: { items: [] },
  })
  const items = Array.isArray(payload?.items) ? payload.items : []
  return items.map(mapNamed).filter((option): option is LookupOption => option !== null)
}

export const roleShareLookupSource: LookupSource = {
  id: 'access_scopes.record-share.roles',
  search: (query) => loadRoles(query),
  resolve: async (ids) => {
    const wanted = new Set(ids)
    return (await loadRoles()).filter((option) => wanted.has(option.value))
  },
}

export const shareLookupSources: Record<ShareGranteeKind, LookupSource> = {
  user: userShareLookupSource,
  team: teamShareLookupSource,
  role: roleShareLookupSource,
}
