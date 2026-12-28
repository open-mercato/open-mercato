/** @jest-environment node */

import {
  Kysely,
  PostgresAdapter,
  PostgresQueryCompiler,
  PostgresIntrospector,
  DummyDriver,
  type CompiledQuery,
} from 'kysely'
import { Message, MessageObject } from '../../data/entities'
import { User } from '../../../auth/data/entities'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const resolveMessageContextMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const getAllMessageTypesMock = jest.fn()
const getMessageTypeMock = jest.fn()

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => ({
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
  canUseMessageEmailFeature: jest.fn(async () => true),
  canUseChannelThreadFallback: jest.fn(async () => false),
}))

jest.mock('@open-mercato/core/modules/messages/lib/searchLookup', () => ({
  findMessageIdsBySearchTokens: jest.fn(async () => []),
}))

jest.mock('@open-mercato/core/modules/messages/lib/message-types-registry', () => ({
  getAllMessageTypes: (...args: unknown[]) => getAllMessageTypesMock(...args),
  getMessageType: (...args: unknown[]) => getMessageTypeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

import { GET } from '../route'

const recordedQueries: CompiledQuery[] = []

function isScopeQuery(q: CompiledQuery): boolean {
  const s = q.sql.toLowerCase()
  return s.includes('from "messages" as "m"') && s.includes('order by')
}

function createRecordingKysely(): Kysely<unknown> {
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance: Kysely<unknown>) => new PostgresIntrospector(instance),
    },
  })

  ;(db.getExecutor() as unknown as { executeQuery: (q: CompiledQuery) => Promise<{ rows: unknown[] }> }).executeQuery = async (q: CompiledQuery) => {
    recordedQueries.push(q)
    if (q.sql.toLowerCase().includes('count(*)')) {
      return { rows: [{ count: '0' }] }
    }
    return { rows: [] }
  }

  return db
}

function buildMockEm() {
  return {
    getKysely: () => createRecordingKysely(),
    find: jest.fn(async (entity: unknown) => {
      if (entity === MessageObject) return []
      return []
    }),
  }
}

describe('messages GET — hasActions SQL filter (#2061)', () => {
  beforeEach(() => {
    recordedQueries.length = 0
    findWithDecryptionMock.mockReset()
    getAllMessageTypesMock.mockReset()
    getMessageTypeMock.mockReset()

    getAllMessageTypesMock.mockReturnValue([
      { type: 'default', defaultActions: undefined },
      { type: 'messages.confirmation', defaultActions: [{ id: 'confirmation', label: 'Confirm' }] },
      { type: 'custom.approval', defaultActions: [{ id: 'approve', label: 'Approve' }] },
      { type: 'messages.defaultWithObjects', defaultActions: [] },
    ])
    getMessageTypeMock.mockReturnValue(null)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message || entity === User) return []
      return []
    })

    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        container: { resolve: (name: string) => (name === 'em' ? buildMockEm() : null) },
      },
      scope: { tenantId, organizationId: orgId, userId },
    })
  })

  it('includes action_data, actionable message_objects, and defaultActions types for hasActions=true', async () => {
    const res = await GET(new Request('http://localhost/api/messages?folder=inbox&hasActions=true'))
    expect(res.status).toBe(200)

    const scopeQuery = recordedQueries.find(isScopeQuery)
    expect(scopeQuery).toBeDefined()
    const sqlText = scopeQuery!.sql.toLowerCase()

    // Direct action_data check inspects JSONB object actions array and preserves non-empty encrypted strings
    expect(sqlText).toContain('jsonb_typeof(m.action_data) = \'object\'')
    expect(sqlText).toContain('jsonb_typeof(m.action_data -> \'actions\') = \'array\'')
    expect(sqlText).toContain('jsonb_array_length(m.action_data -> \'actions\') > 0')
    expect(sqlText).toContain('jsonb_typeof(m.action_data) = \'string\'')
    expect(sqlText).toContain('coalesce(')

    // Actionable attached object check matches the response hasActions computation (actionRequired && Boolean(actionType))
    expect(sqlText).toContain('exists (select 1 as "one" from "message_objects"')
    expect(sqlText).toContain('"message_objects"."message_id" = "m"."id"')
    expect(sqlText).toContain('"message_objects"."action_required" = $')
    expect(sqlText).toContain('"message_objects"."action_type" is not null')
    expect(sqlText).toContain('"message_objects"."action_type" <> $')

    // Message types with non-empty defaultActions are included
    expect(sqlText).toContain('"m"."type" in ($')
    expect(scopeQuery!.parameters).toContain('messages.confirmation')
    expect(scopeQuery!.parameters).toContain('custom.approval')
    expect(scopeQuery!.parameters).not.toContain('default')
    expect(scopeQuery!.parameters).not.toContain('messages.defaultWithObjects')

    // Outer tenant and organization scoping remain intact
    expect(sqlText).toContain('"m"."tenant_id" = $')
    expect(sqlText).toContain('"m"."organization_id" = $')
    expect(scopeQuery!.parameters).toContain(tenantId)
    expect(scopeQuery!.parameters).toContain(orgId)
  })

  it('negates the full OR predicate for hasActions=false', async () => {
    const res = await GET(new Request('http://localhost/api/messages?folder=inbox&hasActions=false'))
    expect(res.status).toBe(200)

    const scopeQuery = recordedQueries.find(isScopeQuery)
    expect(scopeQuery).toBeDefined()
    const sqlText = scopeQuery!.sql.toLowerCase()

    expect(sqlText).toMatch(/not\s*\(coalesce\(/)
    expect(sqlText).toContain('exists (select 1 as "one" from "message_objects"')
    expect(sqlText).toContain('"m"."type" in ($')
    expect(scopeQuery!.parameters).toContain('messages.confirmation')
    expect(scopeQuery!.parameters).toContain('custom.approval')
  })

  it('omits the m.type IN clause when no registered message types declare defaultActions', async () => {
    getAllMessageTypesMock.mockReturnValue([
      { type: 'default', defaultActions: undefined },
      { type: 'empty', defaultActions: [] },
    ])

    const res = await GET(new Request('http://localhost/api/messages?folder=inbox&hasActions=true'))
    expect(res.status).toBe(200)

    const scopeQuery = recordedQueries.find(isScopeQuery)
    expect(scopeQuery).toBeDefined()
    const sqlText = scopeQuery!.sql.toLowerCase()

    expect(sqlText).not.toContain('"m"."type" in (')
    expect(sqlText).toContain('exists (select 1 as "one" from "message_objects"')
    expect(sqlText).toContain('jsonb_array_length(m.action_data -> \'actions\') > 0')
  })

  it('adds no hasActions predicate and does not query message types when omitted', async () => {
    const res = await GET(new Request('http://localhost/api/messages?folder=inbox'))
    expect(res.status).toBe(200)

    const scopeQuery = recordedQueries.find(isScopeQuery)
    expect(scopeQuery).toBeDefined()
    const sqlText = scopeQuery!.sql.toLowerCase()

    expect(sqlText).not.toContain('jsonb_typeof(m.action_data)')
    expect(sqlText).not.toContain('from "message_objects"')
    expect(sqlText).not.toContain('"m"."type" in (')
    expect(getAllMessageTypesMock).not.toHaveBeenCalled()
  })

  it('preserves null-organization scoping alongside hasActions filter', async () => {
    resolveMessageContextMock.mockResolvedValueOnce({
      ctx: {
        container: { resolve: (name: string) => (name === 'em' ? buildMockEm() : null) },
      },
      scope: { tenantId, organizationId: null, userId },
    })

    const res = await GET(new Request('http://localhost/api/messages?folder=inbox&hasActions=true'))
    expect(res.status).toBe(200)

    const scopeQuery = recordedQueries.find(isScopeQuery)
    expect(scopeQuery).toBeDefined()
    expect(scopeQuery!.sql.toLowerCase()).toContain('"m"."organization_id" is null')
    expect(scopeQuery!.parameters).toContain(tenantId)
  })
})
