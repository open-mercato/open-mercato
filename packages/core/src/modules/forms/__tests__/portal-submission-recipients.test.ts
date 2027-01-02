/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'

const reportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => reportTelemetryError(...args),
}))

import { resolvePortalSubmissionRecipients } from '../lib/portal-submission-recipients'

const ARGS = { submissionId: 'submission-1', tenantId: 'tenant-1', organizationId: 'org-1' }

function makeEm(result: { rows?: { id: string }[]; error?: Error }) {
  const executed: { sql: string; parameters: readonly unknown[] }[] = []
  const driver = new DummyDriver()
  jest.spyOn(driver, 'acquireConnection').mockResolvedValue({
    executeQuery: async (query: { sql: string; parameters: readonly unknown[] }) => {
      executed.push({ sql: query.sql, parameters: query.parameters })
      if (result.error) throw result.error
      return { rows: result.rows ?? [] }
    },
  } as never)
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { em: { getKysely: () => db } as unknown as EntityManager, executed }
}

beforeEach(() => reportTelemetryError.mockReset())

describe('resolvePortalSubmissionRecipients', () => {
  it('returns only active customer users who are active actors in the same scope', async () => {
    const { em, executed } = makeEm({ rows: [{ id: 'customer-1' }] })

    await expect(resolvePortalSubmissionRecipients(em, ARGS)).resolves.toEqual(['customer-1'])

    const [{ sql, parameters }] = executed
    expect(sql).toContain('inner join "customer_users" as "customer" on "customer"."id" = "actor"."user_id"')
    for (const condition of [
      '"actor"."submission_id" =', '"actor"."organization_id" =', '"actor"."revoked_at" is null',
      '"actor"."deleted_at" is null', '"customer"."tenant_id" =', '"customer"."organization_id" =',
      '"customer"."is_active" =', '"customer"."deleted_at" is null',
    ]) expect(sql).toContain(condition)
    expect(parameters).toEqual(['submission-1', 'org-1', 'tenant-1', 'org-1', true])
  })

  it('names nobody and stays quiet when customer accounts are not installed', async () => {
    const { em } = makeEm({ error: Object.assign(new Error('missing relation'), { code: '42P01' }) })
    await expect(resolvePortalSubmissionRecipients(em, ARGS)).resolves.toEqual([])
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('names nobody and reports the error when the lookup fails', async () => {
    const error = new Error('connection lost')
    const { em } = makeEm({ error })
    await expect(resolvePortalSubmissionRecipients(em, ARGS)).resolves.toEqual([])
    expect(reportTelemetryError).toHaveBeenCalledWith(error, expect.objectContaining({ module: 'forms' }))
  })
})
