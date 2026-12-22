import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { GET, PUT } from '../route'

type Row = {
  ownerUserId: string
  presetId: string
  recipientUserId: string | null
  recipientRoleId: string | null
  isDefault: boolean
  createdAt: Date
  updatedAt?: Date | null
}

const owner = '33333333-3333-4333-8333-333333333333'
const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const userB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const userC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const presetId = 'view-1'
const auth = { sub: owner, tenantId: 'tenant-1', orgId: 'org-1' }
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

let rows: Row[] = []
let pending: { add: Row[]; remove: Row[] } = { add: [], remove: [] }
let queue: Promise<unknown> = Promise.resolve()
const lockedReads: unknown[] = []

const em = {
  fork: () => em,
  transactional: jest.fn((work: (tem: unknown) => Promise<unknown>) => {
    const run = queue.then(() => work(em))
    queue = run.catch(() => undefined)
    return run
  }),
  create: (_entity: unknown, data: Row) => ({ ...data }),
  persist: (row: Row) => { pending.add.push(row) },
  remove: (row: Row) => { pending.remove.push(row) },
  flush: jest.fn(async () => {
    rows = [...rows.filter((row) => !pending.remove.includes(row)), ...pending.add]
    pending = { add: [], remove: [] }
  }),
}
const services: Record<string, unknown> = {
  em,
  rbacService: { userHasAllFeatures: jest.fn(async () => true) },
}

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => auth.orgId),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (name: string) => services[name] }),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: async () => undefined })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findRows = jest.mocked(findWithDecryption)
const findLayout = jest.mocked(findOneWithDecryption)

function put(userIds: string[], version?: string) {
  return PUT(new Request('http://localhost/api/dashboards/views/shares', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...(version ? { [LOCK_HEADER]: version } : {}) },
    body: JSON.stringify({ presetId, userIds, roleIds: [] }),
  }))
}

async function loadVersion(): Promise<string> {
  const response = await GET(new Request(`http://localhost/api/dashboards/views/shares?presetId=${presetId}`))
  return (await response.json()).version
}

beforeEach(() => {
  jest.clearAllMocks()
  queue = Promise.resolve()
  lockedReads.length = 0
  pending = { add: [], remove: [] }
  rows = [{ ownerUserId: owner, presetId, recipientUserId: userA, recipientRoleId: null, isDefault: false, createdAt: new Date('2026-12-01T10:00:00.000Z') }]
  findRows.mockImplementation((async () => [...rows]) as never)
  findLayout.mockImplementation((async (_em: unknown, _entity: unknown, _where: unknown, options?: { lockMode?: number }) => {
    lockedReads.push(options?.lockMode)
    return { layoutJson: { items: [], presets: [{ id: presetId, name: 'Pipeline', items: [] }] } }
  }) as never)
})

test('the recipient list carries a version that changes with every replacement', async () => {
  const before = await loadVersion()
  expect(before).toBe('2026-12-01T10:00:00.000Z')

  const response = await put([userB], before)

  expect(response.status).toBe(200)
  const { version } = await response.json()
  expect(version).not.toBe(before)
  expect(await loadVersion()).toBe(version)
})

test('of two writers holding the same version one wins and the other gets 409, lists are never merged', async () => {
  const version = await loadVersion()

  const [first, second] = await Promise.all([put([userB], version), put([userC], version)])

  expect([first.status, second.status].sort()).toEqual([200, 409])
  const winner = first.status === 200 ? userB : userC
  expect(rows.map((row) => row.recipientUserId)).toEqual([winner])
  expect(lockedReads.every((mode) => mode !== undefined)).toBe(true)
})

test('removing every recipient is a change an older copy cannot overwrite', async () => {
  const version = await loadVersion()
  expect((await put([], version)).status).toBe(200)
  expect(rows).toEqual([])

  expect((await put([userA, userC], version)).status).toBe(409)
  expect(rows).toEqual([])
})

test('writers that send no version are still serialized and replace rather than merge', async () => {
  const [first, second] = await Promise.all([put([userB]), put([userC])])

  expect(first.status).toBe(200)
  expect(second.status).toBe(200)
  expect(rows.map((row) => row.recipientUserId)).toEqual([userC])
})

test('uses the selected organization for the layout, mutation guards and recipient updates', async () => {
  jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockResolvedValueOnce('org-2')
  const response = await put([userB])

  expect(response.status).toBe(200)
  const selected = { tenantId: auth.tenantId, organizationId: 'org-2' }
  expect(jest.mocked(runRouteMutationGuards).mock.calls[0][0].auth).toMatchObject(selected)
  expect(findLayout.mock.calls[0][2]).toMatchObject(selected)
  expect(findRows.mock.calls[0][2]).toMatchObject(selected)
  expect(rows).toContainEqual(expect.objectContaining({ ...selected, recipientUserId: userB }))
})
