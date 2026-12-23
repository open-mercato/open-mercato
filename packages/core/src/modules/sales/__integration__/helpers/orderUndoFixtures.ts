import { expect, test as base, type APIRequestContext, type Page, type Response } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const ordersPath = '/api/sales/orders'
export const undoPath = '/api/audit_logs/audit-logs/actions/undo'

export type SalesRecord = Record<string, unknown> & { id: string }
type StatusRecord = SalesRecord & { label: string; value: string }

type CleanupScope = Record<string, string>

type OrderUndoFixtures = {
  admin: string
  create: (path: string, data: Record<string, unknown>, token?: string, cleanupScope?: CleanupScope) => Promise<string>
  own: (path: string, id: string, cleanupScope?: CleanupScope) => void
  status: (path: string, value: string, label: string) => Promise<StatusRecord>
}

export const test = base.extend<{ fixtures: OrderUndoFixtures }>({
  fixtures: async ({ request }, provideFixture) => {
    const admin = await getAuthToken(request, 'admin')
    const cleanupPaths: string[] = []
    const own = (path: string, id: string, cleanupScope?: CleanupScope) => {
      cleanupPaths.push(path + '?' + new URLSearchParams({ id, ...cleanupScope }))
    }
    const create = async (path: string, data: Record<string, unknown>, token = admin, cleanupScope?: CleanupScope) => {
      const response = await apiRequest(request, 'POST', path, { token, data, retryTransport: false })
      expect(response.status(), 'Create fixture via ' + path + ': ' + (await response.text())).toBe(201)
      const body = await readJsonSafe<{ id?: string }>(response)
      const id = expectId(body?.id, 'Created fixture ID from ' + path)
      own(path, id, cleanupScope)
      return id
    }

    try {
      await provideFixture({
        admin,
        create,
        own,
        async status(path, value, label) {
          const statuses = await readSalesRecords<StatusRecord>(request, admin, path + '?pageSize=100')
          return statuses.find((record) => record.value === value)
            ?? { id: await create(path, { value, label }), value, label }
        },
      })
    } finally {
      for (const path of cleanupPaths.reverse()) {
        try {
          const response = await apiRequest(request, 'DELETE', path, { token: admin, retryTransport: false })
          expect.soft(response.ok(), 'Clean up fixture via ' + path + ': ' + (await response.text())).toBe(true)
        } catch (error) {
          expect.soft(String(error), 'Clean up fixture via ' + path).toBe('')
        }
      }
    }
  },
})

export async function readSalesRecords<RecordType extends SalesRecord = SalesRecord>(
  request: APIRequestContext,
  token: string,
  path: string,
): Promise<RecordType[]> {
  const response = await apiRequest(request, 'GET', path, { token })
  expect(response.status(), 'Read fixture via ' + path).toBe(200)
  const body = await readJsonSafe<{ items?: RecordType[] }>(response)
  expect(Array.isArray(body?.items), 'Records returned from ' + path).toBe(true)
  return (body?.items ?? []).sort((left, right) => left.id.localeCompare(right.id))
}

export async function readOrder(request: APIRequestContext, token: string, id: string) {
  const records = await readSalesRecords(request, token, ordersPath + '?id=' + id)
  expect(records.map((record) => record.id)).toEqual([id])
  return records[0]
}

export function waitForWrite(page: Page, path: string, method: 'POST' | 'PUT'): Promise<Response> {
  return page.waitForResponse((response) =>
    response.request().method() === method && new URL(response.url()).pathname === path,
  )
}
