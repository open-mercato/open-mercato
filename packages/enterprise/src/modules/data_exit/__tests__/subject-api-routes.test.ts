import { GET as getIdentifierKinds } from '../api/subjects/identifier-kinds/route'
import { POST as postResolve } from '../api/subjects/resolve/route'
import { POST as postEstimate } from '../api/subjects/estimate/route'
import { POST as postRuns } from '../api/runs/route'
import * as apiContextMod from '../lib/apiContext'
import * as registryMod from '../lib/subjectRegistry'
import * as auditMod from '../lib/subjectAudit'
import * as i18nMod from '@open-mercato/shared/lib/i18n/server'

jest.mock('../lib/apiContext', () => {
  const actual = jest.requireActual('../lib/apiContext')
  return {
    ...actual,
    resolveDataExitRequest: jest.fn(),
    authorizeSubjectScope: jest.fn(),
  }
})

jest.mock('../lib/subjectRegistry', () => {
  const actual = jest.requireActual('../lib/subjectRegistry')
  return {
    ...actual,
    buildSubjectPrivacyRegistry: jest.fn(),
  }
})

jest.mock('../lib/subjectAudit', () => ({
  recordSubjectDsrAction: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

const resolveDataExitRequestMock = apiContextMod.resolveDataExitRequest as jest.Mock
const authorizeSubjectScopeMock = apiContextMod.authorizeSubjectScope as jest.Mock
const buildRegistryMock = registryMod.buildSubjectPrivacyRegistry as jest.Mock
const recordAuditMock = auditMod.recordSubjectDsrAction as jest.Mock

describe('data_exit subject API routes', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const findCustomerSubjects = jest.fn()
  const findAuthSubjects = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    const actualRegistry = jest.requireActual('../lib/subjectRegistry').buildSubjectPrivacyRegistry([
      {
        id: 'customers',
        privacy: {
          dataClasses: [
            {
              id: 'customers.people',
              subjectKinds: ['customers:person'],
              tables: ['customer_entities'],
              handler: 'customersPrivacyHandler',
              eraseMode: 'delete',
              identifierKinds: ['email', 'person_id'],
            },
          ],
        },
      },
      {
        id: 'auth',
        privacy: {
          dataClasses: [
            {
              id: 'auth.users',
              subjectKinds: ['auth:user'],
              tables: ['users'],
              handler: 'authPrivacyHandler',
              eraseMode: 'delete',
              identifierKinds: ['email'],
            },
          ],
        },
      },
    ])
    buildRegistryMock.mockReturnValue(actualRegistry)
    findCustomerSubjects.mockReset().mockResolvedValue([{ kind: 'customers:person', id: 'person-1' }])
    findAuthSubjects.mockReset().mockResolvedValue([])
    const customerHandler = {
      findSubjects: findCustomerSubjects,
      countSubject: async () => ({ sections: [{ key: 'person', records: 2 }], files: 1, bytes: 500 }),
      exportSubject: async () => ({
        sections: [{ key: 'person', records: [{ displayName: 'Jane Doe', primaryEmail: 'jane@example.com' }] }],
      }),
    }
    const authHandler = { findSubjects: findAuthSubjects, exportSubject: async () => ({ sections: [] }) }
    const container = {
      resolve: (key: string) => {
        if (key === 'customersPrivacyHandler') return customerHandler
        if (key === 'authPrivacyHandler') return authHandler
        return undefined
      },
    }
    resolveDataExitRequestMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: { sub: 'admin-1', tenantId, isApiKey: false },
        container,
      },
    })
    authorizeSubjectScopeMock.mockResolvedValue({
      ok: true,
      scope: { tenantId, organizationId: orgId },
    })
    void i18nMod
  })

  it('GET /subjects/identifier-kinds returns declared kinds', async () => {
    const res = await getIdentifierKinds(new Request('http://localhost/api/data_exit/subjects/identifier-kinds'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items.map((i: any) => i.kind)).toEqual(['email', 'person_id'])
  })

  it('POST /subjects/resolve returns 422 on unknown_identifier_kind', async () => {
    const res = await postResolve(
      new Request('http://localhost/api/data_exit/subjects/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifiers: [{ kind: 'national_id', value: '90010112345' }] }),
      }),
    )
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.code).toBe('unknown_identifier_kind')
  })

  it('POST /subjects/resolve returns masked candidates and writes DSR audit log', async () => {
    const res = await postResolve(
      new Request('http://localhost/api/data_exit/subjects/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifiers: [{ kind: 'email', value: 'jane@example.com' }] }),
      }),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.subjects).toHaveLength(1)
    expect(body.subjects[0].maskedLabel).toContain('J***')
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'resolve', identifierKinds: ['email'], subjectCount: 1 }),
    )
  })

  it.each([false, true])('POST /subjects/resolve reports incomplete scans (all classes fail: %s)', async (allFail) => {
    findAuthSubjects.mockRejectedValue(new Error('Auth lookup failed'))
    if (allFail) findCustomerSubjects.mockRejectedValue(new Error('Customer lookup failed'))

    const res = await postResolve(
      new Request('http://localhost/api/data_exit/subjects/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifiers: [{ kind: 'email', value: 'jane@example.com' }] }),
      }),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.scanIncomplete).toBe(true)
    expect(body.lookupFailures).toEqual([
      { classId: 'auth.users', moduleId: 'auth' },
      ...(allFail ? [{ classId: 'customers.people', moduleId: 'customers' }] : []),
    ])
    expect(body.subjects).toHaveLength(allFail ? 0 : 1)
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'resolve', scanIncomplete: true, subjectCount: allFail ? 0 : 1 }),
    )
  })

  it('POST /subjects/estimate returns per-module counts and writes DSR audit log', async () => {
    const res = await postEstimate(
      new Request('http://localhost/api/data_exit/subjects/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subjects: [{ kind: 'customers:person', id: 'person-1' }],
          identifiers: [{ kind: 'email', value: 'jane@example.com' }],
        }),
      }),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.totals).toEqual({ records: 2, files: 1, bytes: 500 })
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'estimate', subjectCount: 1, totalRecords: 2, totalFiles: 1 }),
    )
  })

  it('POST /subjects/estimate rejects malformed subject kind with 400 and unknown subject kind with 422', async () => {
    const malformedRes = await postEstimate(
      new Request('http://localhost/api/data_exit/subjects/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subjects: [{ kind: 'NotAValidKind', id: 'rec-1' }],
        }),
      }),
    )
    expect(malformedRes.status).toBe(400)

    const unknownRes = await postEstimate(
      new Request('http://localhost/api/data_exit/subjects/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subjects: [{ kind: 'sales:sales_order', id: 'order-1' }],
        }),
      }),
    )
    expect(unknownRes.status).toBe(422)
    await expect(unknownRes.json()).resolves.toMatchObject({ code: 'unknown_subject_kind' })
  })

  it('POST /runs rejects unknown subject kind for subject runs with 422', async () => {
    const res = await postRuns(
      new Request('http://localhost/api/data_exit/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'subject',
          subjects: [{ kind: 'sales:sales_order', id: 'order-1' }],
        }),
      }),
    )
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'unknown_subject_kind' })
  })
})
