import type { ContactsAccessDenied, ContactsAccessGranted } from '../../lib/contacts-access'
import type { GraphContactsClient } from '../../lib/graph-contacts-client'

export const TENANT = '11111111-1111-4111-8111-111111111111'
export const ORG = '22222222-2222-4222-8222-222222222222'
export const OTHER_ORG = '33333333-3333-4333-8333-333333333333'
export const USER = '44444444-4444-4444-8444-444444444444'
export const OTHER_USER = '55555555-5555-4555-8555-555555555555'
export const CHANNEL_ID = '66666666-6666-4666-8666-666666666666'
export const IMPORT_ID = '77777777-7777-4777-8777-777777777777'
export const JOB_ID = '88888888-8888-4888-8888-888888888888'
export const COMPANY_ID = '99999999-9999-4999-8999-999999999999'
export const OTHER_COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

export type FakeServices = Record<string, unknown>

export function createRbac(granted: string[]) {
  const features = new Set(granted)
  return {
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) =>
      required.every((feature) => features.has(feature) || features.has('*')),
    ),
  }
}

export function createEm() {
  const em: { fork: jest.Mock; getKysely: jest.Mock } = {
    fork: jest.fn(() => em),
    getKysely: jest.fn(),
  }
  return em
}

export function createContainer(services: FakeServices) {
  return {
    resolve: jest.fn((name: string) => services[name]),
  }
}

export function routeContext(options: { auth?: Record<string, unknown> | null; params?: Record<string, string> } = {}) {
  const auth = options.auth === undefined ? { sub: USER, tenantId: TENANT, orgId: ORG } : options.auth
  return {
    auth: auth as never,
    ...(options.params ? { params: Promise.resolve(options.params) } : {}),
  }
}

export function grantedAccess(client: Partial<GraphContactsClient> = {}, overrides: Partial<ContactsAccessGranted> = {}): ContactsAccessGranted {
  const fullClient: GraphContactsClient = {
    listContacts: jest.fn(async () => ({ contacts: [], hasMoreFromGraph: false })),
    getContact: jest.fn(async () => null),
    listContactFolders: jest.fn(async () => []),
    ...client,
  }
  const granted: ContactsAccessGranted = {
    ok: true,
    channel: { id: CHANNEL_ID, email: 'alice@contoso.com', status: 'connected', organizationId: ORG },
    mailboxEmails: ['alice@contoso.com'],
    contactsImportEnabled: true,
    scopeGranted: true,
    credentials: { accessToken: 'token' },
    credentialsScope: { tenantId: TENANT, organizationId: ORG, userId: USER },
    client: fullClient,
    withClient: async (operation) => operation(fullClient),
    renewCredentials: jest.fn(async () => true),
    ...overrides,
  }
  return granted
}

function deniedChannelOrganization(code: ContactsAccessDenied['code']): string | null {
  if (code === 'channel_in_other_organization') return OTHER_ORG
  if (code === 'channel_without_organization') return null
  return ORG
}

export function deniedAccess(code: ContactsAccessDenied['code'], extra: Partial<ContactsAccessDenied> = {}): ContactsAccessDenied {
  const base = {
    channel: code === 'channel_not_connected'
      ? null
      : { id: CHANNEL_ID, email: 'alice@contoso.com', status: 'connected', organizationId: deniedChannelOrganization(code) },
    mailboxEmails: code === 'channel_not_connected' ? [] : ['alice@contoso.com'],
    contactsImportEnabled: code !== 'contacts_import_disabled',
    scopeGranted: code === 'reauth_required',
    ok: false as const,
  }
  if (code === 'channel_in_other_organization') {
    return { ...base, code, organizationId: OTHER_ORG, ...extra } as ContactsAccessDenied
  }
  return { ...base, code, ...extra } as ContactsAccessDenied
}

export function importRow(overrides: Record<string, unknown> = {}) {
  return {
    id: IMPORT_ID,
    tenantId: TENANT,
    organizationId: ORG,
    userId: USER,
    channelId: CHANNEL_ID,
    progressJobId: JOB_ID,
    status: 'queued',
    attemptId: null,
    cancelRequestedAt: null,
    itemCount: 2,
    requestItems: null,
    resultItems: [] as unknown[],
    createdCount: 0,
    skippedCount: 0,
    failedCount: 0,
    errorCode: null,
    createdAt: new Date('2026-12-02T10:00:00.000Z'),
    updatedAt: new Date(),
    completedAt: null,
    ...overrides,
  }
}

export async function readJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}
