/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { EncryptionManager } from '../EncryptionManager'

const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key
const mockWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 1 }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  useCustomFieldDefs: () => ({ data: [], isLoading: false }),
}))
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    child: () => ({ warn: (...args: unknown[]) => mockWarn(...args), info: jest.fn(), debug: jest.fn(), error: jest.fn() }),
  }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
  }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
}))

const mockApiCall = jest.mocked(apiCall)
const mockRead = jest.mocked(readApiResultOrThrow)

function renderManager(props?: { entityFieldsById?: Record<string, string[]> }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <EncryptionManager {...props} />
    </QueryClientProvider>,
  )
}

function jsonResponse(body: unknown, status: number) {
  return { ok: status < 400, status, response: new Response(JSON.stringify(body), { status }), result: body }
}

beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined
  }
})

beforeEach(() => {
  jest.clearAllMocks()
})

test('offers server-supplied system entity columns not yet in the map, selects and saves them, without logging a missing-fields warning', async () => {
  const entityId = 'customers:customer_entity'
  mockRead.mockImplementation(async (url: string) => {
    if (url === '/api/entities/entities') {
      return { items: [{ entityId, source: 'code', label: entityId }] }
    }
    return {
      entityId,
      fields: [{ field: 'display_name', hashField: null }],
      isActive: true,
      updatedAt: '2026-12-21T10:00:00.000Z',
    }
  })
  mockApiCall.mockResolvedValue(jsonResponse({ ok: true, updatedAt: '2026-12-21T10:00:05.000Z' }, 200) as never)

  renderManager({
    entityFieldsById: {
      [entityId]: ['display_name', 'primary_phone', 'status', 'source', 'lifecycle_stage'],
    },
  })

  await screen.findByRole('table')
  fireEvent.click(screen.getByRole('button', { name: 'Add field' }))

  const combos = await screen.findAllByRole('combobox')
  // [0] entity picker, [1] existing row field, [2] existing row hash, [3] new row field
  fireEvent.click(combos[3])

  expect(await screen.findByRole('option', { name: 'Primary Phone' })).toBeTruthy()
  expect(screen.getByRole('option', { name: 'Status' })).toBeTruthy()
  expect(screen.getByRole('option', { name: 'Source' })).toBeTruthy()
  expect(screen.getByRole('option', { name: 'Lifecycle Stage' })).toBeTruthy()

  fireEvent.click(screen.getByRole('option', { name: 'Primary Phone' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save encryption map' }))

  await waitFor(() => expect(flash).toHaveBeenCalledWith('Encryption map saved', 'success'))
  const saveCall = mockApiCall.mock.calls.find(([url]) => url === '/api/entities/encryption')
  expect(saveCall).toBeDefined()
  expect(JSON.parse(String(saveCall?.[1]?.body))).toEqual({
    entityId,
    fields: [
      { field: 'display_name', hashField: null },
      { field: 'primary_phone', hashField: null },
    ],
    isActive: true,
  })
  expect(mockWarn).not.toHaveBeenCalled()
})

async function waitForEmptyMapLoaded(entityId: string) {
  await waitFor(() => {
    expect(mockRead).toHaveBeenCalledWith(
      `/api/entities/encryption?entityId=${encodeURIComponent(entityId)}`,
      undefined,
      expect.anything(),
    )
  })
  await waitFor(() => {
    expect(screen.queryByText('Loading encryption map…')).toBeNull()
  })
  await screen.findByText('No fields are encrypted yet. Add the first one below.')
}

test('does not leak columns from a system entity onto a custom entity sharing the same slug', async () => {
  const customEntityId = 'custom_org:customer_entity'
  mockRead.mockImplementation(async (url: string) => {
    if (url === '/api/entities/entities') {
      return { items: [{ entityId: customEntityId, source: 'custom', label: 'Custom Customer' }] }
    }
    return {
      entityId: customEntityId,
      fields: [],
      isActive: true,
      updatedAt: null,
    }
  })

  renderManager({
    entityFieldsById: {
      'customers:customer_entity': ['display_name', 'primary_phone'],
    },
  })

  await waitForEmptyMapLoaded(customEntityId)
  fireEvent.click(screen.getByRole('button', { name: 'Add field' }))
  await screen.findByRole('table')
  const combos = await screen.findAllByRole('combobox')
  fireEvent.click(combos[1])

  await screen.findByRole('listbox')
  expect(combos[1].getAttribute('aria-expanded')).toBe('true')
  expect(screen.queryByRole('option', { name: 'Primary Phone' })).toBeNull()
  expect(screen.queryByRole('option', { name: 'Display Name' })).toBeNull()
  expect(mockWarn).not.toHaveBeenCalled()
})

test('ignores prototype property names and omitted entityFieldsById safely', async () => {
  const protoEntityId = 'toString'
  mockRead.mockImplementation(async (url: string) => {
    if (url === '/api/entities/entities') {
      return { items: [{ entityId: protoEntityId, source: 'custom', label: 'Proto Entity' }] }
    }
    return { entityId: protoEntityId, fields: [], isActive: true, updatedAt: null }
  })

  renderManager({
    entityFieldsById: {
      'customers:customer_entity': ['display_name', 'primary_phone'],
    },
  })
  await waitForEmptyMapLoaded(protoEntityId)
  fireEvent.click(screen.getByRole('button', { name: 'Add field' }))
  await screen.findByRole('table')
  const combos = await screen.findAllByRole('combobox')
  fireEvent.click(combos[1])

  await screen.findByRole('listbox')
  expect(combos[1].getAttribute('aria-expanded')).toBe('true')
  expect(screen.queryByRole('option')).toBeNull()
  expect(mockWarn).not.toHaveBeenCalled()
})

test('handles omitted entityFieldsById safely', async () => {
  const entityId = 'custom_org:empty_props'
  mockRead.mockImplementation(async (url: string) => {
    if (url === '/api/entities/entities') {
      return { items: [{ entityId, source: 'custom', label: 'Empty Props' }] }
    }
    return { entityId, fields: [], isActive: true, updatedAt: null }
  })

  renderManager()
  await waitForEmptyMapLoaded(entityId)
  fireEvent.click(screen.getByRole('button', { name: 'Add field' }))
  await screen.findByRole('table')
  const combos = await screen.findAllByRole('combobox')
  fireEvent.click(combos[1])

  await screen.findByRole('listbox')
  expect(combos[1].getAttribute('aria-expanded')).toBe('true')
  expect(screen.queryByRole('option')).toBeNull()
  expect(mockWarn).not.toHaveBeenCalled()
})

test('offers only entities whose encryption settings can be changed', async () => {
  const entityId = 'customers:customer_entity'
  mockRead.mockImplementation(async (url: string) => {
    if (url === '/api/entities/entities') {
      return {
        items: ['audit_logs:access_log', 'audit_logs:action_log', entityId].map((id) => ({ entityId: id, source: 'code', label: id })),
      }
    }
    return { entityId, fields: [], isActive: true, updatedAt: null }
  })

  renderManager()
  await waitForEmptyMapLoaded(entityId)
  fireEvent.click(screen.getAllByRole('combobox')[0])

  expect(await screen.findByRole('option', { name: entityId })).toBeTruthy()
  expect(screen.getAllByRole('option')).toHaveLength(1)
})

test('offers a hash column only for the field it belongs to', async () => {
  const entityId = 'customers:customer_entity'
  mockRead.mockImplementation(async (url: string) => {
    if (url === '/api/entities/entities') return { items: [{ entityId, source: 'code', label: entityId }] }
    return {
      entityId,
      fields: [
        { field: 'primary_email', hashField: null },
        { field: 'primary_phone', hashField: 'phone_digest' },
        { field: 'display_name', hashField: null },
      ],
      hashFields: [{ field: 'primary_email', hashField: 'primary_email_hash' }],
      isActive: true,
      updatedAt: null,
    }
  })

  renderManager({ entityFieldsById: { [entityId]: ['primary_email', 'primary_email_hash', 'primary_phone', 'display_name', 'status'] } })
  await screen.findByRole('table')
  const combos = await screen.findAllByRole('combobox')
  const [emailHash, phoneHash, nameHash] = [combos[2], combos[4], combos[6]]

  expect(nameHash).toHaveProperty('disabled', true)
  expect(phoneHash.textContent).toBe('phone_digest')

  fireEvent.click(emailHash)
  fireEvent.click(await screen.findByRole('option', { name: 'Primary Email Hash' }))
  expect(emailHash.textContent).toBe('Primary Email Hash')

  fireEvent.click(combos[1])
  fireEvent.click(await screen.findByRole('option', { name: 'Status' }))
  await waitFor(() => expect(emailHash).toHaveProperty('disabled', true))
})
