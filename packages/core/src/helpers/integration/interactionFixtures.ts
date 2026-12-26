import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, retryApiKeyVerification, withCredentialIsolatedRequest } from './api'
import { createApiKeyFixture } from './apiKeysFixtures'
import { createPersonFixture, deleteEntityIfExists } from './crmFixtures'
import { expectId, readJsonSafe } from './generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from './scopedActorFixtures'

export async function createInteractionFixture(
  request: APIRequestContext,
  token: string,
  data: {
    entityId?: string
    dealId?: string
    interactionType: string
    status: string
    occurredAt: string | null
    scheduledAt?: string
    title?: string
    visibility?: 'private' | 'shared'
  },
  headers?: Record<string, string>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/customers/interactions', { token, data, headers })
  expect(response.status(), 'POST /api/customers/interactions').toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, 'Expected a new interaction id')
}

const detailKeys = { people: 'person', companies: 'company', deals: 'deal' } as const
const exportColumn = 'Last Contacted At'
type Contact = string | null | undefined
type ContactRow = Record<string, unknown>

function expectContact(row: ContactRow | undefined, field: string, value: Contact) {
  expect(row, 'Expected the parent to be readable').toBeDefined()
  if (value === undefined) expect(row).not.toHaveProperty(field)
  else expect(row).toHaveProperty(field, value)
}

function csvCells(line: string) {
  return Array.from(line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g), (match) => match[1].replace(/^"|"$/g, '').replaceAll('""', '"'))
}

export async function expectInteractionRecency(
  request: APIRequestContext,
  auth: { token: string; headers?: Record<string, string> } | { apiKey: string },
  collection: keyof typeof detailKeys,
  expected: Record<string, Contact>,
  options: { repeatList?: boolean } = {},
) {
  const path = `/api/customers/${collection}`
  const ids = Object.keys(expected)
  const listPath = `${path}?ids=${ids.join(',')}`
  const read = async (url: string) => {
    const response = 'apiKey' in auth
      ? await retryApiKeyVerification(() => request.get(url, { headers: { 'x-api-key': auth.apiKey } }))
      : await apiRequest(request, 'GET', url, auth)
    expect(response.status(), `GET ${url}`).toBe(200)
    const headers = response.headers()
    if (headers['x-om-cache']) {
      test.info().annotations.push({ type: 'x-om-cache', description: `${url} ${headers['x-om-cache']}` })
    }
    expect(headers['cache-control']).toBe('private, no-store')
    expect(headers.vary?.toLowerCase().split(/,\s*/)).toEqual(expect.arrayContaining(['cookie', 'authorization', 'x-api-key']))
    return response
  }

  for (let attempt = 0; attempt < (options.repeatList ? 2 : 1); attempt += 1) {
    const list = await readJsonSafe<{ items: ContactRow[]; total: number }>(await read(listPath))
    expect(list?.total).toBe(ids.length)
    expect(list?.items).toHaveLength(ids.length)
    for (const id of ids) {
      expectContact(list?.items.find((row) => row.id === id), 'last_contacted_at', expected[id])
    }
  }

  for (const id of ids) {
    const detail = await readJsonSafe<Record<string, ContactRow>>(await read(`${path}/${id}`))
    const record = detail?.[detailKeys[collection]]
    expect(record?.id).toBe(id)
    expectContact(record, 'lastContactedAt', expected[id])
  }

  const exported = await readJsonSafe<ContactRow[]>(await read(`${listPath}&format=json`))
  expect(exported).toHaveLength(ids.length)
  for (const id of ids) {
    expectContact(exported?.find((row) => row.Id === id), exportColumn, expected[id])
  }

  const csv = await (await read(`${listPath}&format=csv`)).text()
  const [headers, ...rows] = csv.trim().split(/\r?\n/).map(csvCells)
  const idIndex = headers.indexOf('Id')
  const contactIndex = headers.indexOf(exportColumn)
  expect(idIndex).toBeGreaterThanOrEqual(0)
  expect(contactIndex >= 0).toBe(ids.some((id) => expected[id] !== undefined))
  expect(rows).toHaveLength(ids.length)
  for (const id of ids) {
    const row = rows.find((cells) => cells[idIndex] === id)
    expect(row).toBeDefined()
    if (contactIndex >= 0) expect(row?.[contactIndex]).toBe(expected[id] ?? '')
  }
}

export type InteractionPrivacyViewer = 'owner' | 'coworker' | 'superadmin' | 'apiKey'

export type InteractionPrivacyFixture = {
  owner: ScopedActor
  personId: string
  createContact: (interactionType: 'email' | 'meeting', occurredAt: string) => Promise<string>
  expectContact: (viewer: InteractionPrivacyViewer, expected: string | null) => Promise<void>
}

export async function withInteractionPrivacyFixture(
  request: APIRequestContext,
  options: { ownerFeatures?: string[] },
  run: (fixture: InteractionPrivacyFixture) => Promise<void>,
): Promise<void> {
  const adminToken = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const owner = await createMinimalRoleUser(request, {
    label: 'recency-owner',
    features: [
      'customers.people.view', 'customers.interactions.view', 'customers.interactions.manage',
      'customers.email.share_conversation', ...(options.ownerFeatures ?? []),
    ],
  })
  let coworker: ScopedActor | undefined
  let keyId: string | null = null
  let personId: string | null = null
  const interactionIds: string[] = []
  try {
    coworker = await createMinimalRoleUser(request, {
      label: 'recency-coworker',
      features: ['customers.people.view', 'customers.interactions.view'],
    })
    const suffix = randomUUID()
    const key = await createApiKeyFixture(request, adminToken, `Recency ${suffix}`, [coworker.roleId])
    keyId = key.id
    personId = await createPersonFixture(request, adminToken, {
      firstName: 'Recency', lastName: suffix, displayName: `Recency ${suffix}`,
    })
    const id = personId
    const tokens = { owner: owner.token, coworker: coworker.token, superadmin: superadminToken }
    await withCredentialIsolatedRequest(async (keyRequest) => {
      await run({
        owner,
        personId: id,
        createContact: async (interactionType, occurredAt) => {
          const interactionId = await createInteractionFixture(request, owner.token, {
            entityId: id, interactionType, status: 'done', occurredAt,
            visibility: interactionType === 'email' ? 'private' : undefined,
          })
          interactionIds.push(interactionId)
          return interactionId
        },
        expectContact: (viewer, expected) => test.step(`${viewer} sees ${expected ?? 'no contact'}`, () =>
          expectInteractionRecency(
            viewer === 'apiKey' ? keyRequest : request,
            viewer === 'apiKey' ? { apiKey: key.secret } : { token: tokens[viewer] },
            'people',
            { [id]: expected },
          )),
      })
    })
  } finally {
    for (const interactionId of interactionIds) {
      await deleteEntityIfExists(request, owner.token, '/api/customers/interactions', interactionId)
    }
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    await deleteEntityIfExists(request, adminToken, '/api/api_keys/keys', keyId)
    await coworker?.cleanup()
    await owner.cleanup()
  }
}
