import { registerModules, withRequestLocale } from '@open-mercato/shared/lib/i18n/server'
import dealLineTools from '../../ai-tools/deal-lines'
import { dealListQuery } from '../../ai-tools/deal-read'
import followUpTools from '../../ai-tools/follow-up-pack'
import relationshipTools from '../../ai-tools/intake-relationships'
import outreachTools from '../../ai-tools/outreach-pack'
import type { CustomersToolContext } from '../../ai-tools/types'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import es from '../../i18n/es.json'
import ko from '../../i18n/ko.json'
import pl from '../../i18n/pl.json'
import { makeCtx } from './shared'

const mockRun = jest.fn()
jest.mock('@open-mercato/shared/lib/ai/api-operation-runner', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ai/api-operation-runner'),
  createAiApiOperationRunner: () => ({ run: mockRun }),
}))

const dealId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const personId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const companyId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const updatedAt = '2026-12-27T10:00:00.000Z'

beforeAll(() => {
  jest.replaceProperty(process, 'env', { ...process.env })
  delete process.env.OM_FORCE_LOCALE
  registerModules([{ id: 'customers', translations: { de, en, es, ko, pl } }])
})

afterAll(() => {
  jest.restoreAllMocks()
})

beforeEach(() => {
  mockRun.mockReset()
})

it('returns Polish guidance for an invalid close-date range', async () => {
  await expect(withRequestLocale('pl', () => dealListQuery({
    closedAtFrom: '2026-12-28T00:00:00.000Z',
    closedAtTo: '2026-12-27T00:00:00.000Z',
  }))).rejects.toThrow('Początek zakresu dat zamknięcia musi poprzedzać jego koniec.')
})

it('localizes a line approval preview without changing its reviewed values or version', async () => {
  mockRun.mockResolvedValueOnce({ success: true, data: { items: [], total: 0, dealUpdatedAt: updatedAt } })
  const tool = dealLineTools.find((candidate) => candidate.name === 'customers.manage_deal_line_item')!
  const line = { name: 'Service', quantity: '2', unitPrice: { amount: '12.3', currencyCode: 'PLN' } }
  const preview = await withRequestLocale('pl', () => tool.loadBeforeRecord!({ dealId, action: 'create', line, valueMode: 'line_items' }, {
    tenantId: 'tenant', organizationId: 'org',
  } as CustomersToolContext))

  expect(preview).toMatchObject({
    recordId: dealId,
    recordVersion: updatedAt,
    after: { action: 'create', dealId, ...line, valueMode: 'line_items' },
    display: {
      fieldLabels: {
        action: 'Działanie na pozycji',
        dealId: 'Szansa sprzedaży',
        valueMode: 'Źródło wartości szansy sprzedaży',
        name: 'Nazwa',
        quantity: 'Ilość',
        unitPrice: 'Cena jednostkowa',
      },
      after: { action: 'Utworzenie', valueMode: 'Obliczona z pozycji', unitPrice: '12,3 PLN' },
    },
  })
})

it.each(['update', 'delete'] as const)('formats the %s preview while preserving exact monetary snapshots', async (action) => {
  const lineId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const lineUpdatedAt = '2026-12-27T09:00:00.000Z'
  const existing = {
    id: lineId, dealId, name: 'Service', quantity: '2', updatedAt: lineUpdatedAt,
    unitPrice: { amount: '12.3', currencyCode: 'PLN' }, discountType: 'percent', discountPercent: '2.5',
  }
  mockRun.mockResolvedValueOnce({ success: true, data: { items: [existing], total: 1, dealUpdatedAt: updatedAt } })
  const tool = dealLineTools.find((candidate) => candidate.name === 'customers.manage_deal_line_item')!
  const line = { quantity: '3', unitPrice: { amount: '1234567890123.1234', currencyCode: 'PLN' } }
  const preview = await withRequestLocale('pl', () => tool.loadBeforeRecord!({ dealId, lineId, action, ...(action === 'update' ? { line } : {}) }, {
    tenantId: 'tenant', organizationId: 'org',
  } as CustomersToolContext))

  expect(preview).toMatchObject({
    recordId: lineId,
    recordVersion: `${lineUpdatedAt}|${updatedAt}`,
    before: action === 'delete' ? existing : { quantity: '2', unitPrice: existing.unitPrice },
    after: action === 'delete' ? { action, dealId, name: 'Service' } : { action, dealId, ...line },
    display: {
      fieldLabels: { name: 'Nazwa', quantity: 'Ilość', unitPrice: 'Cena jednostkowa' },
      before: { unitPrice: '12,3 PLN', ...(action === 'delete' ? { discountType: 'Procentowy', discountPercent: '2,5' } : {}) },
      after: action === 'delete'
        ? { action: 'Usunięcie' }
        : { action: 'Edycja', unitPrice: '1234567890123,1234 PLN' },
    },
  })
})

it.each([
  ['  [internal] Route diagnostic', 'Solicitud CRM rechazada'],
  ['Falta la moneda', 'Falta la moneda'],
])('filters internal diagnostics before formatting an upstream refusal in Spanish (%s)', async (error, expected) => {
  const tool = dealLineTools.find((candidate) => candidate.name === 'customers.manage_deal_line_item')!
  const ctx = makeCtx() as unknown as CustomersToolContext
  mockRun.mockResolvedValueOnce({ success: false, statusCode: 403, error })
  await expect(withRequestLocale('es', () => tool.loadBeforeRecord!({ dealId, action: 'delete', lineId: personId }, ctx)))
    .rejects.toMatchObject({ status: 403, body: { error: `Error en la solicitud CRM: ${expected} (HTTP 403)` } })
})

it('explains invalid appointment offsets in the request language before querying the calendar', async () => {
  const tool = followUpTools.find((candidate) => candidate.name === 'customers.check_interaction_conflicts')!
  const input = { scheduledAt: '2027-01-08T10:00:00+02:00', timezone: 'Europe/Berlin', ownerUserId: personId }
  const ctx = makeCtx() as unknown as CustomersToolContext
  await expect(withRequestLocale('de', () => tool.handler(input, ctx))).rejects.toMatchObject({
    status: 400,
    body: { error: 'Der UTC-Versatz stimmt nicht mit der Zeitzone des Termins überein.' },
  })
  expect(mockRun).not.toHaveBeenCalled()
})

it('explains an existing company link in the language of the intake preview', async () => {
  const tool = relationshipTools.find((candidate) => candidate.name === 'customers.manage_person_company_link')!
  const ctx = makeCtx() as unknown as CustomersToolContext
  mockRun.mockResolvedValueOnce({
    success: true,
    data: {
      person: { id: personId, organizationId: ctx.organizationId, updatedAt },
      companies: [{ id: companyId }],
    },
  })
  await expect(withRequestLocale('es', () => tool.loadBeforeRecord!({ action: 'link', personId, companyId }, ctx)))
    .rejects.toMatchObject({ status: 409, body: { error: 'Esta empresa ya está vinculada a esta persona.' } })
})

it('refuses unapproved email in Korean without sending anything', async () => {
  const tool = outreachTools.find((candidate) => candidate.name === 'customers.send_email')!
  const ctx = makeCtx() as unknown as CustomersToolContext
  const input = {
    personId, userChannelId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', recipient: 'example@example.test',
    proposalId: 'a'.repeat(64), subject: 'Demo', body: 'Test',
  }
  await expect(withRequestLocale('ko', () => tool.handler(input, ctx))).rejects.toMatchObject({
    status: 403,
    body: { error: '이 이메일 제안에는 명시적인 승인이 필요합니다.' },
  })
  expect(mockRun).not.toHaveBeenCalled()
})
