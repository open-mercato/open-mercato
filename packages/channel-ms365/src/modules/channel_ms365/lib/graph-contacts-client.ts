/**
 * Read-only Microsoft Graph client for the user's Outlook contacts. Every call
 * is a `GET` (spec D5) with `Prefer: IdType="ImmutableId"`, so contact ids stay
 * stable when a contact moves between folders of the same mailbox
 * (https://learn.microsoft.com/graph/outlook-immutable-id). Paging is
 * client-side through `$top` / `$skip`; Graph `nextLink` values are never
 * handed out. Responses are parsed with zod and reduced to the `$select`
 * projection.
 */

import { z } from 'zod'
import { isTestChannelSeedingEnabled } from '@open-mercato/core/modules/communication_channels/lib/test-seed'
import { resolveGraphBaseUrl } from './credentials'
import {
  assertGraphLink,
  GRAPH_REQUEST_RETRY_PROFILE,
  GRAPH_WORKER_RETRY_PROFILE,
  GraphApiError,
  graphRequestJson,
  type GraphAuth,
  type GraphRetryProfile,
} from './graph-request'

export const GRAPH_CONTACT_SELECT_FIELDS = [
  'id',
  'displayName',
  'givenName',
  'surname',
  'emailAddresses',
  'companyName',
  'jobTitle',
  'department',
  'mobilePhone',
  'businessPhones',
  'categories',
  'parentFolderId',
] as const

export const GRAPH_CONTACT_SELECT = GRAPH_CONTACT_SELECT_FIELDS.join(',')
export const GRAPH_CONTACT_ORDER_BY = 'displayName'
export const GRAPH_CONTACTS_MAX_TOP = 1000
export const GRAPH_CONTACTS_MAX_SKIP = 100_000
const GRAPH_CONTACT_FOLDERS_PAGE_SIZE = 100
const GRAPH_CONTACT_FOLDERS_MAX_PAGES = 10

export const GRAPH_CONTACTS_SCOPE_MISSING_CODE = 'scope_missing'

export type GraphContactsRetryMode = 'request' | 'worker'

const nullableText = z.unknown().optional().transform((value) => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
})

const textList = z.unknown().optional().transform((values) =>
  (Array.isArray(values) ? values : [])
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim()),
)

const graphEmailAddressSchema = z.object({ address: nullableText, name: nullableText })

const emailAddressList = z.unknown().optional().transform((values) => {
  const result: Array<{ address: string; name: string | null }> = []
  for (const value of Array.isArray(values) ? values : []) {
    const parsed = graphEmailAddressSchema.safeParse(value)
    if (parsed.success && parsed.data.address) {
      result.push({ address: parsed.data.address, name: parsed.data.name })
    }
  }
  return result
})

export const graphContactSchema = z.object({
  id: z.string().min(1),
  displayName: nullableText,
  givenName: nullableText,
  surname: nullableText,
  emailAddresses: emailAddressList,
  companyName: nullableText,
  jobTitle: nullableText,
  department: nullableText,
  mobilePhone: nullableText,
  businessPhones: textList,
  categories: textList,
  parentFolderId: nullableText,
})

export type GraphContact = z.output<typeof graphContactSchema>
export type GraphContactInput = z.input<typeof graphContactSchema>

const graphContactFolderSchema = z.object({
  id: z.string().min(1),
  displayName: nullableText,
  parentFolderId: nullableText,
})

export type GraphContactFolder = z.output<typeof graphContactFolderSchema>

const graphCollectionSchema = z.object({
  value: z.array(z.unknown()).nullish(),
  '@odata.nextLink': z.string().nullish(),
})

export type GraphContactsListInput = {
  /** Raw Graph offset (`$skip`), a non-negative integer. */
  skip: number
  /** Page size (`$top`), 1..`GRAPH_CONTACTS_MAX_TOP`. */
  top: number
  /** Contact folder id; omitted reads the default Contacts folder (`/me/contacts`). */
  folderId?: string | null
  retry?: GraphContactsRetryMode
}

export type GraphContactsPage = {
  contacts: GraphContact[]
  /** Graph announced a further page (`@odata.nextLink`); the link itself is never exposed. */
  hasMoreFromGraph: boolean
}

export interface GraphContactsClient {
  listContacts(input: GraphContactsListInput): Promise<GraphContactsPage>
  /** `null` when the contact no longer exists (404). */
  getContact(contactId: string, options?: { retry?: GraphContactsRetryMode }): Promise<GraphContact | null>
  listContactFolders(options?: { retry?: GraphContactsRetryMode }): Promise<GraphContactFolder[]>
}

/** A Graph 403 on the contacts API: the token lacks `Contacts.Read` (authoritative over the stored scope list). */
export class GraphContactsScopeMissingError extends GraphApiError {
  readonly reason = GRAPH_CONTACTS_SCOPE_MISSING_CODE

  constructor(source: GraphApiError) {
    super(source.message, source.status, source.detail, { code: source.code, retryAfterMs: source.retryAfterMs })
    this.name = 'GraphContactsScopeMissingError'
  }
}

export function isGraphContactsScopeMissingError(error: unknown): error is GraphContactsScopeMissingError {
  return error instanceof GraphContactsScopeMissingError
}

function resolveRetryProfile(mode: GraphContactsRetryMode | undefined, fallback: GraphContactsRetryMode): GraphRetryProfile {
  return (mode ?? fallback) === 'worker' ? GRAPH_WORKER_RETRY_PROFILE : GRAPH_REQUEST_RETRY_PROFILE
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(min, Math.floor(value)), max)
}

function parseContacts(values: unknown[] | null | undefined): GraphContact[] {
  const contacts: GraphContact[] = []
  for (const value of values ?? []) {
    const parsed = graphContactSchema.safeParse(value)
    if (parsed.success) contacts.push(parsed.data)
  }
  return contacts
}

function parseCollection(raw: unknown): { values: unknown[]; nextLink: string | null } {
  const parsed = graphCollectionSchema.safeParse(raw)
  if (!parsed.success) {
    throw new GraphApiError('[internal] Microsoft Graph returned an unexpected contacts payload', 502, 'unexpected payload')
  }
  return { values: parsed.data.value ?? [], nextLink: parsed.data['@odata.nextLink'] ?? null }
}

function mapScopeError(error: unknown): unknown {
  if (error instanceof GraphApiError && error.status === 403 && !(error instanceof GraphContactsScopeMissingError)) {
    return new GraphContactsScopeMissingError(error)
  }
  return error
}

class FetchGraphContactsClient implements GraphContactsClient {
  constructor(private readonly auth: GraphAuth) {}

  private baseUrl(): string {
    return resolveGraphBaseUrl()
  }

  private async get(url: URL, retry: GraphRetryProfile): Promise<unknown> {
    try {
      return await graphRequestJson<unknown>(this.auth, url, { method: 'GET', retry })
    } catch (error) {
      throw mapScopeError(error)
    }
  }

  async listContacts(input: GraphContactsListInput): Promise<GraphContactsPage> {
    const folderId = typeof input.folderId === 'string' && input.folderId.length > 0 ? input.folderId : null
    const path = folderId ? `/me/contactFolders/${encodeURIComponent(folderId)}/contacts` : '/me/contacts'
    const url = new URL(`${this.baseUrl()}${path}`)
    url.searchParams.set('$select', GRAPH_CONTACT_SELECT)
    url.searchParams.set('$orderby', GRAPH_CONTACT_ORDER_BY)
    url.searchParams.set('$top', String(clampInteger(input.top, 1, GRAPH_CONTACTS_MAX_TOP)))
    const skip = clampInteger(input.skip, 0, GRAPH_CONTACTS_MAX_SKIP)
    if (skip > 0) url.searchParams.set('$skip', String(skip))
    const raw = await this.get(url, resolveRetryProfile(input.retry, 'request'))
    const { values, nextLink } = parseCollection(raw)
    return { contacts: parseContacts(values), hasMoreFromGraph: nextLink !== null }
  }

  async getContact(contactId: string, options?: { retry?: GraphContactsRetryMode }): Promise<GraphContact | null> {
    if (!contactId) return null
    const url = new URL(`${this.baseUrl()}/me/contacts/${encodeURIComponent(contactId)}`)
    url.searchParams.set('$select', GRAPH_CONTACT_SELECT)
    let raw: unknown
    try {
      raw = await this.get(url, resolveRetryProfile(options?.retry, 'worker'))
    } catch (error) {
      if (error instanceof GraphApiError && error.status === 404) return null
      throw error
    }
    const parsed = graphContactSchema.safeParse(raw)
    if (!parsed.success) {
      throw new GraphApiError('[internal] Microsoft Graph returned an unexpected contact payload', 502, 'unexpected payload')
    }
    return parsed.data
  }

  async listContactFolders(options?: { retry?: GraphContactsRetryMode }): Promise<GraphContactFolder[]> {
    const retry = resolveRetryProfile(options?.retry, 'request')
    const first = new URL(`${this.baseUrl()}/me/contactFolders`)
    first.searchParams.set('$select', 'id,displayName,parentFolderId')
    first.searchParams.set('$top', String(GRAPH_CONTACT_FOLDERS_PAGE_SIZE))
    const folders: GraphContactFolder[] = []
    let next: URL | null = first
    for (let page = 0; next && page < GRAPH_CONTACT_FOLDERS_MAX_PAGES; page += 1) {
      const { values, nextLink } = parseCollection(await this.get(next, retry))
      for (const value of values) {
        const parsed = graphContactFolderSchema.safeParse(value)
        if (parsed.success) folders.push(parsed.data)
      }
      next = nextLink ? assertGraphLink(nextLink, this.baseUrl()) : null
    }
    return folders
  }
}

export type InMemoryGraphBehaviour = {
  /** Every call answers with this HTTP status (e.g. `401` for a revoked token, `403` for a missing scope). */
  status?: number | null
  /** Every call waits this long first, so a running import stays running long enough to be cancelled. */
  delayMs?: number | null
}

function waitFor(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

/**
 * In-memory client over `credentials.testContacts` for the integration-test
 * seam (only when `OM_ENABLE_TEST_CHANNEL_SEEDING` is on). Keeps the array
 * order and filters by `parentFolderId` like a folder-scoped Graph read. The
 * seeded `testGraphStatus` / `testGraphDelayMs` make every call fail with that
 * status or wait first.
 */
export function createInMemoryGraphContactsClient(
  contacts: readonly GraphContact[],
  behaviour: InMemoryGraphBehaviour = {},
): GraphContactsClient {
  const snapshot = contacts.slice()
  const simulate = async (): Promise<void> => {
    if (behaviour.delayMs && behaviour.delayMs > 0) await waitFor(behaviour.delayMs)
    if (behaviour.status) {
      throw mapScopeError(
        new GraphApiError(`[internal] test Graph status ${behaviour.status}`, behaviour.status, 'test seam'),
      )
    }
  }
  return {
    async listContacts(input) {
      await simulate()
      const folderId = typeof input.folderId === 'string' && input.folderId.length > 0 ? input.folderId : null
      const scoped = folderId ? snapshot.filter((contact) => contact.parentFolderId === folderId) : snapshot
      const skip = clampInteger(input.skip, 0, GRAPH_CONTACTS_MAX_SKIP)
      const top = clampInteger(input.top, 1, GRAPH_CONTACTS_MAX_TOP)
      return { contacts: scoped.slice(skip, skip + top), hasMoreFromGraph: skip + top < scoped.length }
    },
    async getContact(contactId) {
      try {
        await simulate()
      } catch (error) {
        if (error instanceof GraphApiError && error.status === 404) return null
        throw error
      }
      return snapshot.find((contact) => contact.id === contactId) ?? null
    },
    async listContactFolders() {
      await simulate()
      const ids = Array.from(
        new Set(snapshot.map((contact) => contact.parentFolderId).filter((id): id is string => typeof id === 'string')),
      )
      return ids.map((id) => ({ id, displayName: id, parentFolderId: null }))
    },
  }
}

export type GraphContactsCredentials = {
  accessToken: string
  testContacts?: unknown
  testGraphStatus?: unknown
  testGraphDelayMs?: unknown
}

function readTestContacts(credentials: GraphContactsCredentials): GraphContact[] | null {
  if (!isTestChannelSeedingEnabled()) return null
  if (!Array.isArray(credentials.testContacts)) return null
  return parseContacts(credentials.testContacts)
}

function readPositiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

function readTestBehaviour(credentials: GraphContactsCredentials): InMemoryGraphBehaviour {
  return {
    status: readPositiveInteger(credentials.testGraphStatus),
    delayMs: readPositiveInteger(credentials.testGraphDelayMs),
  }
}

let overrideClient: GraphContactsClient | null = null

/**
 * The contacts client for one user's credentials: the in-memory test client
 * when test seeding is enabled and the credentials carry `testContacts`, else
 * the `setGraphContactsClient` override, else the real Graph client.
 */
export function getGraphContactsClient(credentials: GraphContactsCredentials): GraphContactsClient {
  const testContacts = readTestContacts(credentials)
  if (testContacts) return createInMemoryGraphContactsClient(testContacts, readTestBehaviour(credentials))
  if (overrideClient) return overrideClient
  return new FetchGraphContactsClient({ accessToken: credentials.accessToken })
}

/** Test-only hook to swap the Graph contacts client with a stub. */
export function setGraphContactsClient(client: GraphContactsClient | null): void {
  overrideClient = client
}
