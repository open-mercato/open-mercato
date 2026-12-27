import type { InterceptorContext, InterceptorRequest } from '@open-mercato/shared/lib/crud/api-interceptor'
import { interceptors } from '../interceptors'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { widgetDataRequestSchema } from '../../../dashboards/api/widgets/data/schema'

const mockResolveVocabulary = jest.fn()
jest.mock('../../lib/dealStatusVocabulary', () => ({ resolveDealStatusVocabulary: (...args: unknown[]) => mockResolveVocabulary(...args) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))

const vocabulary = { won: ['Signed'], lost: ['Declined'], closed: ['Archived'] }
const authenticatedScope = {
  auth: { sub: 'user-a', tenantId: 'tenant-a', orgId: 'org-a' },
  organizationScope: { tenantId: 'tenant-a', filterIds: ['org-a'] },
}
const context = { userId: 'user-a', tenantId: 'tenant-a', organizationId: 'org-a', container: {}, em: {}, metadata: { authenticatedScope } } as unknown as InterceptorContext
const request = (filters: unknown[], entityType = 'customers:deals'): InterceptorRequest => ({
  method: 'POST', url: 'https://example.test/api/dashboards/widgets/data', headers: {},
  body: { entityType, filters, metric: { field: 'valueAmount', aggregate: 'sum' }, dateRange: { field: 'createdAt', preset: 'last_30_days' }, comparison: { type: 'previous_period' } },
})

beforeEach(() => {
  jest.clearAllMocks()
  mockResolveVocabulary.mockResolvedValue({ vocabulary })
})

it.each(interceptors)('rewrites recognized status literals for $targetRoute before cache/SQL and retains the request', async (interceptor) => {
  const original = request([
    { field: 'status', operator: 'neq', value: 'Signed' },
    { field: 'status', operator: 'eq', value: 'Custom Review' },
    { field: 'closureOutcome', operator: 'is_null' },
  ])
  const result = await interceptor.before!(original, context)
  expect(result).toMatchObject({ ok: true, body: { ...original.body, filters: [
    { field: 'status', operator: 'is_not_null' },
    { field: 'status', operator: 'eq', value: 'Custom Review' },
    { field: 'closureOutcome', operator: 'is_null' },
  ] } })
  expect(result.metadata?.[ANALYTICS_WIDGET_SCOPE_FILTER]).toEqual({ sql: expect.stringContaining('NOT ('), params: ['signed'] })
})

it('preserves mixed set filters, unrelated entities and arbitrary statuses', async () => {
  const result = await interceptors[0].before!(request([{ field: 'status', operator: 'in', value: ['Signed', 'Custom Review'] }]), context)
  expect(result.body?.filters).toEqual([{ field: 'status', operator: 'is_not_null' }])
  expect(result.metadata?.[ANALYTICS_WIDGET_SCOPE_FILTER]).toEqual({ sql: expect.stringContaining(' OR status IN (?)'), params: ['signed', 'Custom Review'] })
  expect(await interceptors[0].before!(request([{ field: 'status', operator: 'eq', value: 'Custom Review' }]), context)).toEqual({ ok: true })
  expect(await interceptors[0].before!(request([{ field: 'status', operator: 'eq', value: 'Signed' }], 'customers:entities'), context)).toEqual({ ok: true })
})

it('denies mismatched authenticated scope before the status lookup and propagates failures', async () => {
  const mismatched = { ...context, metadata: { authenticatedScope: { ...authenticatedScope, organizationScope: { tenantId: 'tenant-b', filterIds: ['org-b'] } } } }
  expect(await interceptors[0].before!(request([{ field: 'status', operator: 'neq', value: 'Signed' }]), mismatched)).toMatchObject({ ok: false, statusCode: 403 })
  mockResolveVocabulary.mockRejectedValueOnce(new Error('database unavailable'))
  await expect(interceptors[0].before!(request([{ field: 'status', operator: 'neq', value: 'Signed' }]), context)).rejects.toThrow('database unavailable')
})

it('requires server context even if the caller supplies auth-shaped body fields', async () => {
  const original = request([{ field: 'status', operator: 'eq', value: 'Signed' }])
  original.body = { ...original.body, authenticatedScope, metadata: { authenticatedScope } }
  expect(await interceptors[0].before!(original, { ...context, metadata: undefined })).toMatchObject({ ok: false, statusCode: 403 })
})

it.each(interceptors)('retains the public 200-member limit with bounded normalized predicates for $targetRoute', async (interceptor) => {
  const values = ['Signed', ...Array.from({ length: 199 }, (_, index) => `Arbitrary ${index}`)]
  const original = request([{ field: 'status', operator: 'in', value: values }])
  expect(widgetDataRequestSchema.safeParse(original.body).success).toBe(true)
  const result = await interceptor.before!(original, context)
  expect(widgetDataRequestSchema.safeParse(result.body ?? original.body).success).toBe(true)
  expect(result.metadata?.[ANALYTICS_WIDGET_SCOPE_FILTER]).toEqual({
    sql: expect.stringContaining(' OR status IN ('), params: ['signed', ...values.slice(1)],
  })
})

it.each(interceptors.flatMap((interceptor) => ['eq', 'neq'].map((operator) => ({ interceptor, operator }))))('leaves scalar $operator arrays outside trusted normalization for $interceptor.targetRoute', async ({ interceptor, operator }) => {
  const values = ['Signed', ...Array.from({ length: 200 }, (_, index) => `Arbitrary ${index}`)]
  const original = request([{ field: 'status', operator, value: values }])
  expect(widgetDataRequestSchema.safeParse(original.body).success).toBe(true)
  expect(await interceptor.before!(original, context)).toEqual({ ok: true })
})
