/**
 * Thin Microsoft Graph mail wrapper. Same trade-off as `oauth.ts`: raw `fetch`
 * so the adapter carries no Graph SDK, and a `setGraphMailClient(...)` hook so
 * tests never touch the network.
 *
 * Only the endpoints the adapter calls are exposed:
 *   - startInboxDelta / continueDelta   → /me/mailFolders/inbox/messages/delta
 *   - listInboxMessages / continueList  → /me/mailFolders/inbox/messages (historical import)
 *   - getMessageMime                    → /me/messages/{id}/$value (raw RFC2822)
 *   - findMessageIdByInternetMessageId  → /me/messages?$filter=internetMessageId eq …
 *   - createDraftFromMime               → POST /me/messages (text/plain, base64 MIME)
 *   - sendDraft                         → POST /me/messages/{id}/send
 *   - deleteMessage                     → DELETE /me/messages/{id} (orphan draft cleanup)
 *   - moveMessage                       → POST /me/messages/{id}/move (soft delete)
 *
 * Every call sends `Prefer: IdType="ImmutableId"` so message ids survive folder
 * moves (spec D5). Delta/list calls add `odata.maxpagesize` for the page size.
 */

import { resolveGraphBaseUrl } from './oauth'
import {
  assertGraphLink,
  escapeODataString,
  GRAPH_MAIL_RETRY_PROFILE,
  GraphApiError,
  graphRequest,
  type GraphAuth,
  type GraphRequestOptions,
} from './graph-request'

export {
  escapeODataString,
  GRAPH_MESSAGE_TOO_LARGE_CODE,
  GRAPH_NETWORK_ERROR_CODE,
  GraphApiError,
  resolveGraphMaxMimeBytes,
} from './graph-request'
export type { GraphAuth } from './graph-request'

/** Projection we ask for on delta + list responses (`$select`). */
export const GRAPH_MESSAGE_SELECT = 'id,internetMessageId,receivedDateTime,isDraft,conversationId'

export interface GraphMessageStub {
  id: string
  internetMessageId?: string
  /** ISO 8601 — server clock, used for the ingest watermark. */
  receivedDateTime?: string
  isDraft?: boolean
  conversationId?: string
  /** Present on delta tombstones (`{"reason":"deleted"}`). */
  '@removed'?: { reason?: string }
}

export interface GraphDeltaPage {
  value: GraphMessageStub[]
  nextLink?: string
  deltaLink?: string
}

export interface GraphListPage {
  value: GraphMessageStub[]
  nextLink?: string
  /** `@odata.count` when `includeCount` was requested and Graph honoured it. */
  count?: number
}

export interface GraphStartDeltaInput {
  /** Initial-request `$filter=receivedDateTime ge {value}`; omit for the full folder. */
  receivedSince?: Date
  pageSize?: number
}

export interface GraphListInboxInput {
  /** Raw OData `$filter` expression (built by the adapter). */
  filter: string
  top: number
  orderBy?: string
  includeCount?: boolean
}

export interface GraphDraftResult {
  id: string
  internetMessageId?: string
  conversationId?: string
}

/** Minimal message state used to verify whether a draft was actually sent. */
export interface GraphMessageState {
  id: string
  isDraft?: boolean
  sentDateTime?: string
}

export interface GraphMailClient {
  startInboxDelta(auth: GraphAuth, input: GraphStartDeltaInput): Promise<GraphDeltaPage>
  continueDelta(auth: GraphAuth, link: string, pageSize?: number): Promise<GraphDeltaPage>
  listInboxMessages(auth: GraphAuth, input: GraphListInboxInput): Promise<GraphListPage>
  continueList(auth: GraphAuth, nextLink: string): Promise<GraphListPage>
  getMessageMime(auth: GraphAuth, messageId: string): Promise<Buffer>
  findMessageIdByInternetMessageId(auth: GraphAuth, internetMessageId: string): Promise<string | null>
  createDraftFromMime(auth: GraphAuth, mime: Buffer): Promise<GraphDraftResult>
  sendDraft(auth: GraphAuth, messageId: string): Promise<void>
  /**
   * Read a message's draft/sent state; `null` when it no longer exists. With
   * immutable ids the draft keeps its id after `/send`, so this tells whether
   * a send whose response was lost actually went out.
   */
  getMessageState(auth: GraphAuth, messageId: string): Promise<GraphMessageState | null>
  deleteMessage(auth: GraphAuth, messageId: string): Promise<void>
  moveMessage(auth: GraphAuth, messageId: string, destinationId: string): Promise<void>
}

const GRAPH_DEFAULT_PAGE_SIZE = 50
const GRAPH_MAX_PAGE_SIZE = 200
/** Graph error codes that mean the delta token is dead and the folder must be re-synced. */
const RESYNC_ERROR_CODES = new Set(['syncstatenotfound', 'resyncrequired', 'syncstateinvalid'])

/** Operator override for the delta/list page size, clamped to Graph's 1..200. */
export function resolveGraphPageSize(preferred?: number): number {
  const fromEnv = Number.parseInt(process.env.OM_CHANNEL_MS365_DELTA_PAGE_SIZE ?? '', 10)
  const candidate = preferred ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : GRAPH_DEFAULT_PAGE_SIZE)
  return Math.min(Math.max(1, Math.floor(candidate)), GRAPH_MAX_PAGE_SIZE)
}

/** True when Graph says the delta token expired / became invalid (re-bootstrap needed). */
export function isResyncRequiredError(error: unknown): boolean {
  if (!(error instanceof GraphApiError)) return false
  if (error.status === 410) return true
  return typeof error.code === 'string' && RESYNC_ERROR_CODES.has(error.code.toLowerCase())
}

type RequestOptions = Omit<GraphRequestOptions, 'retry'>

class FetchGraphMailClient implements GraphMailClient {
  private baseUrl(): string {
    return resolveGraphBaseUrl()
  }

  private assertGraphLink(link: string): URL {
    return assertGraphLink(link, this.baseUrl())
  }

  async startInboxDelta(auth: GraphAuth, input: GraphStartDeltaInput): Promise<GraphDeltaPage> {
    const url = new URL(`${this.baseUrl()}/me/mailFolders/inbox/messages/delta`)
    url.searchParams.set('$select', GRAPH_MESSAGE_SELECT)
    if (input.receivedSince) {
      url.searchParams.set('$filter', `receivedDateTime ge ${input.receivedSince.toISOString()}`)
    }
    const page = await this.requestJson<GraphRawDeltaPage>(auth, url, {
      method: 'GET',
      prefer: [`odata.maxpagesize=${resolveGraphPageSize(input.pageSize)}`],
    })
    return toDeltaPage(page)
  }

  async continueDelta(auth: GraphAuth, link: string, pageSize?: number): Promise<GraphDeltaPage> {
    const url = this.assertGraphLink(link)
    const page = await this.requestJson<GraphRawDeltaPage>(auth, url, {
      method: 'GET',
      prefer: [`odata.maxpagesize=${resolveGraphPageSize(pageSize)}`],
    })
    return toDeltaPage(page)
  }

  async listInboxMessages(auth: GraphAuth, input: GraphListInboxInput): Promise<GraphListPage> {
    const url = new URL(`${this.baseUrl()}/me/mailFolders/inbox/messages`)
    url.searchParams.set('$select', GRAPH_MESSAGE_SELECT)
    url.searchParams.set('$filter', input.filter)
    url.searchParams.set('$top', String(resolveGraphPageSize(input.top)))
    if (input.orderBy) url.searchParams.set('$orderby', input.orderBy)
    if (input.includeCount) url.searchParams.set('$count', 'true')
    const page = await this.requestJson<GraphRawListPage>(auth, url, {
      method: 'GET',
      // `$count=true` on a filtered/ordered mail query is an advanced query and
      // requires the standalone `ConsistencyLevel: eventual` header.
      extraHeaders: input.includeCount ? { ConsistencyLevel: 'eventual' } : undefined,
    })
    return toListPage(page)
  }

  async continueList(auth: GraphAuth, nextLink: string): Promise<GraphListPage> {
    const url = this.assertGraphLink(nextLink)
    const page = await this.requestJson<GraphRawListPage>(auth, url, { method: 'GET' })
    return toListPage(page)
  }

  async getMessageMime(auth: GraphAuth, messageId: string): Promise<Buffer> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}/$value`)
    return this.requestBuffer(auth, url)
  }

  async findMessageIdByInternetMessageId(auth: GraphAuth, internetMessageId: string): Promise<string | null> {
    const url = new URL(`${this.baseUrl()}/me/messages`)
    url.searchParams.set('$filter', `internetMessageId eq '${escapeODataString(internetMessageId)}'`)
    url.searchParams.set('$select', 'id')
    url.searchParams.set('$top', '1')
    const page = await this.requestJson<GraphRawListPage>(auth, url, { method: 'GET' })
    const first = page.value?.[0]
    return typeof first?.id === 'string' && first.id.length > 0 ? first.id : null
  }

  async createDraftFromMime(auth: GraphAuth, mime: Buffer): Promise<GraphDraftResult> {
    const url = new URL(`${this.baseUrl()}/me/messages`)
    const draft = await this.requestJson<GraphDraftResult>(auth, url, {
      method: 'POST',
      contentType: 'text/plain',
      body: mime.toString('base64'),
    })
    if (!draft || typeof draft.id !== 'string' || draft.id.length === 0) {
      throw new GraphApiError('Graph did not return a draft id', 502, 'missing draft id')
    }
    return draft
  }

  async sendDraft(auth: GraphAuth, messageId: string): Promise<void> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}/send`)
    await this.requestJson<undefined>(auth, url, { method: 'POST', responseType: 'none' })
  }

  async getMessageState(auth: GraphAuth, messageId: string): Promise<GraphMessageState | null> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}`)
    url.searchParams.set('$select', 'id,isDraft,sentDateTime')
    try {
      const state = await this.requestJson<GraphMessageState>(auth, url, { method: 'GET' })
      return state && typeof state.id === 'string' ? state : null
    } catch (error) {
      if (error instanceof GraphApiError && error.status === 404) return null
      throw error
    }
  }

  async deleteMessage(auth: GraphAuth, messageId: string): Promise<void> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}`)
    await this.requestJson<undefined>(auth, url, { method: 'DELETE', responseType: 'none' })
  }

  async moveMessage(auth: GraphAuth, messageId: string, destinationId: string): Promise<void> {
    const url = new URL(`${this.baseUrl()}/me/messages/${encodeURIComponent(messageId)}/move`)
    await this.requestJson<undefined>(auth, url, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ destinationId }),
      responseType: 'none',
    })
  }

  private async requestJson<T>(auth: GraphAuth, url: URL, options: RequestOptions): Promise<T> {
    const result = await this.request(auth, url, { ...options, responseType: options.responseType ?? 'json' })
    return result as T
  }

  private async requestBuffer(auth: GraphAuth, url: URL): Promise<Buffer> {
    const result = await this.request(auth, url, { method: 'GET', responseType: 'buffer' })
    return result as Buffer
  }

  private request(auth: GraphAuth, url: URL, options: RequestOptions): Promise<unknown> {
    return graphRequest(auth, url, { ...options, retry: GRAPH_MAIL_RETRY_PROFILE })
  }
}

type GraphRawDeltaPage = {
  value?: GraphMessageStub[]
  '@odata.nextLink'?: string
  '@odata.deltaLink'?: string
}

type GraphRawListPage = {
  value?: GraphMessageStub[]
  '@odata.nextLink'?: string
  '@odata.count'?: number
}

function toDeltaPage(raw: GraphRawDeltaPage | undefined): GraphDeltaPage {
  return {
    value: Array.isArray(raw?.value) ? raw.value : [],
    nextLink: typeof raw?.['@odata.nextLink'] === 'string' ? raw['@odata.nextLink'] : undefined,
    deltaLink: typeof raw?.['@odata.deltaLink'] === 'string' ? raw['@odata.deltaLink'] : undefined,
  }
}

function toListPage(raw: GraphRawListPage | undefined): GraphListPage {
  return {
    value: Array.isArray(raw?.value) ? raw.value : [],
    nextLink: typeof raw?.['@odata.nextLink'] === 'string' ? raw['@odata.nextLink'] : undefined,
    count: typeof raw?.['@odata.count'] === 'number' ? raw['@odata.count'] : undefined,
  }
}

let cachedClient: GraphMailClient | null = null

export function getGraphMailClient(): GraphMailClient {
  if (!cachedClient) cachedClient = new FetchGraphMailClient()
  return cachedClient
}

/** Test-only hook to swap the default Graph client with a stub. */
export function setGraphMailClient(client: GraphMailClient | null): void {
  cachedClient = client
}
