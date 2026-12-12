import {
  createIdsLookupSource,
  pickLookupString,
  type LookupOption,
  type LookupRemoteItem,
  type LookupSource,
} from '@open-mercato/ui/backend/inputs/lookupSources'
import type { AccessScopeRecordShareItem } from '../data/validators'
import { RECORD_SHARE_GRANTEES_API } from '../lib/recordShareContract'

export type ShareGranteeKind = AccessScopeRecordShareItem['granteeKind']

export const SHARE_GRANTEE_KINDS: readonly ShareGranteeKind[] = ['user', 'team', 'role']

function mapGrantee(item: LookupRemoteItem): LookupOption | null {
  const id = pickLookupString(item, 'id')
  if (!id) return null
  const description = pickLookupString(item, 'description')
  return { value: id, label: pickLookupString(item, 'label') || id, description: description || null }
}

function granteeSource(kind: ShareGranteeKind): LookupSource {
  return createIdsLookupSource(`access_scopes.record-share.${kind}s`, RECORD_SHARE_GRANTEES_API, mapGrantee, { kind })
}

export const userShareLookupSource = granteeSource('user')
export const teamShareLookupSource = granteeSource('team')
export const roleShareLookupSource = granteeSource('role')

export const shareLookupSources: Record<ShareGranteeKind, LookupSource> = {
  user: userShareLookupSource,
  team: teamShareLookupSource,
  role: roleShareLookupSource,
}
