/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { normalizeFilters, type NormalizedFilter } from '@open-mercato/shared/lib/query/join-utils'
import { relationOptionAccessKey, type RelationOptionAccess } from '@open-mercato/shared/lib/query/relationOptionAccess'
import { CustomerEmailConversationShare } from '../data/entities'
import { register } from '../di'

type InteractionRow = Record<'id' | 'interaction_type' | 'entity_id' | 'title', string>
  & Record<'visibility' | 'author_user_id' | 'channel_id', string | null>

const OWNER = 'user-owner'
const ADMIN = 'user-admin'
const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }

const interactions: InteractionRow[] = [
  { id: 'private', interaction_type: 'email', visibility: 'private', author_user_id: OWNER, entity_id: 'person-1', channel_id: 'mailbox-1', title: 'Private salary talk' },
  { id: 'shared', interaction_type: 'email', visibility: 'shared', author_user_id: OWNER, entity_id: 'person-1', channel_id: 'mailbox-1', title: 'Shared offer' },
  { id: 'legacy', interaction_type: 'email', visibility: null, author_user_id: OWNER, entity_id: 'person-1', channel_id: null, title: 'Old mail' },
  { id: 'call', interaction_type: 'call', visibility: 'private', author_user_id: OWNER, entity_id: 'person-1', channel_id: null, title: 'Call' },
]

function matches(row: InteractionRow, filter: NormalizedFilter): boolean {
  const actual = row[filter.field as keyof InteractionRow] ?? null
  if (filter.op === 'eq') return actual === filter.value
  if (filter.op === 'ne') return actual !== null && actual !== filter.value
  if (filter.op === 'in') return actual !== null && (filter.value as string[]).includes(actual)
  if (filter.op === 'ilike') {
    return actual !== null && actual.toLowerCase().includes(String(filter.value).replaceAll('%', '').toLowerCase())
  }
  throw new Error(`[internal] unexpected operator ${filter.op}`)
}

function selectIds(filters: Record<string, unknown>): string[] {
  const clauses = normalizeFilters(filters)
  const required = clauses.filter((clause) => !clause.orGroup)
  const groups = new Set(clauses.flatMap((clause) => (clause.orGroup ? [clause.orGroup] : [])))
  return interactions.filter((row) => required.every((clause) => matches(row, clause)) && (
    groups.size === 0
    || [...groups].some((group) => clauses.filter((clause) => clause.orGroup === group).every((clause) => matches(row, clause)))
  )).map((row) => row.id)
}

async function readAs(
  auth: { sub: string; isApiKey?: boolean },
  request: Record<string, unknown> = {},
  sharing: { shares?: object[]; channels?: object[] } = {},
): Promise<string[]> {
  const em = {
    find: jest.fn(async (entity: unknown) => {
      if (entity === CustomerEmailConversationShare) return sharing.shares ?? []
      if (entity === 'CommunicationChannel') return sharing.channels ?? []
      return []
    }),
  }
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC }) as AppContainer
  register(container)
  container.register({ em: asValue(em) })
  const resolveAccess = container.resolve<RelationOptionAccess>(relationOptionAccessKey('customers:customer_interaction'))
  const access = await resolveAccess({ auth: { ...SCOPE, orgId: SCOPE.organizationId, roles: [], ...auth }, container, ...SCOPE })
  if (!access?.filters) return []
  return selectIds({ $and: [request, access.filters] })
}

describe('relation options for customer interactions', () => {
  it.each([
    ['a plain list', {}],
    ['a list by id', { id: { $in: interactions.map((row) => row.id) } }],
  ])('leaves a colleague private e-mail out of %s', async (_name, request) => {
    await expect(readAs({ sub: ADMIN }, request)).resolves.toEqual(['shared', 'legacy', 'call'])
    await expect(readAs({ sub: OWNER }, request)).resolves.toEqual(['private', 'shared', 'legacy', 'call'])
  })

  it('finds a private subject only for its owner', async () => {
    const request = { title: { $ilike: '%salary%' } }
    await expect(readAs({ sub: ADMIN }, request)).resolves.toEqual([])
    await expect(readAs({ sub: OWNER }, request)).resolves.toEqual(['private'])
  })

  it('gives an API key no owner rights', async () => {
    await expect(readAs({ sub: OWNER, isApiKey: true })).resolves.toEqual(['shared', 'legacy', 'call'])
  })

  it('shows a private e-mail whose conversation the owner shared', async () => {
    const shares = [{ ownerUserId: OWNER, personEntity: { id: 'person-1' } }]
    await expect(readAs({ sub: ADMIN }, {}, { shares })).resolves.toContain('private')
    await expect(readAs({ sub: ADMIN }, {}, { shares: [{ ownerUserId: OWNER, personEntity: { id: 'person-2' } }] }))
      .resolves.not.toContain('private')
  })

  it('shows a private e-mail that came through a shared mailbox', async () => {
    await expect(readAs({ sub: ADMIN }, {}, { channels: [{ id: 'mailbox-1', userId: OWNER }] })).resolves.toContain('private')
    await expect(readAs({ sub: ADMIN }, {}, { channels: [{ id: 'mailbox-2', userId: OWNER }] })).resolves.not.toContain('private')
  })
})
