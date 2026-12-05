const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

import handle, { metadata } from '../purge-links-on-person-deleted'
import { createFakeEm, normalizeSql } from '../../lib/__tests__/fake-kysely-em'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '66666666-6666-4666-8666-666666666666'
const PROFILE_ID = '12121212-1212-4212-8212-121212121212'

function context(em: unknown) {
  return { resolve: <T,>(): T => em as T }
}

describe('purge-links-on-person-deleted subscriber', () => {
  beforeEach(() => {
    reportErrorMock.mockReset()
  })

  it('subscribes persistently to customers.person.deleted', () => {
    expect(metadata).toEqual({
      event: 'customers.person.deleted',
      persistent: true,
      id: 'channel_ms365:purge-links-on-person-deleted',
    })
  })

  it('issues exactly one DELETE on the links table and never reads or writes import rows', async () => {
    const { em, queries, transactions } = createFakeEm(() => [{ id: 'link-a' }])

    await handle(
      { id: PROFILE_ID, entityId: PERSON_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      context(em),
    )

    expect(queries).toHaveLength(1)
    const statement = normalizeSql(queries[0].sql)
    expect(statement).toMatch(/^delete from channel_ms365_contact_import_links where tenant_id = \$1 and organization_id = \$2 and person_entity_id = \$3/)
    expect(statement).not.toContain('channel_ms365_contact_imports')
    expect(queries[0].parameters).toEqual([TENANT_ID, ORGANIZATION_ID, PERSON_ID])
    expect(transactions).toHaveLength(0)
  })

  it('falls back to payload.id when entityId is absent', async () => {
    const { em, queries } = createFakeEm(() => [])

    await handle({ id: PERSON_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }, context(em))

    expect(queries[0].parameters).toEqual([TENANT_ID, ORGANIZATION_ID, PERSON_ID])
  })

  it('does nothing without a full tenant and organization scope', async () => {
    const { em, queries } = createFakeEm(() => [])

    await handle({ entityId: PERSON_ID, tenantId: TENANT_ID }, context(em))
    await handle(null, context(em))

    expect(queries).toHaveLength(0)
  })

  it('is idempotent on redelivery', async () => {
    const { em, queries } = createFakeEm(() => [])
    const payload = { entityId: PERSON_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }

    await handle(payload, context(em))
    await handle(payload, context(em))

    expect(queries).toHaveLength(2)
  })

  it('reports and rethrows failures so the persistent subscription retries', async () => {
    const { em } = createFakeEm(() => {
      throw new Error('lock timeout')
    })

    await expect(handle({ entityId: PERSON_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }, context(em)))
      .rejects.toThrow('lock timeout')
    expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_link_purge_failed',
    })
  })
})
