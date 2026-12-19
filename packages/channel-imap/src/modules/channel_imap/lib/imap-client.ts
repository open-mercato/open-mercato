import type { ImapCredentials } from './credentials'
import { resolveSafeHostAddress } from './host-pinning'
import { assertTransportAllowed } from './transport'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'

/**
 * Thin wrapper around `imapflow` so the adapter and tests can stay agnostic of
 * the SDK shape. We only expose the operations the adapter actually performs:
 *   - `connectAndValidate` — open + LOGIN + LIST capabilities (used by `validateCredentials`)
 *   - `selectInbox` — open the INBOX mailbox and read UIDVALIDITY / UIDNEXT
 *   - `fetchUidRange` — fetch RFC822 bodies for a UID range (used by polling worker)
 *   - `appendSent` — append a sent message to the Sent folder if available
 *
 * The wrapper avoids leaking `imapflow` types to callers so we can swap to
 * `node-imap` or a mock without touching adapter code.
 */

export type ImapTransport = 'tls' | 'starttls' | 'none'

export interface ImapConnectionOptions {
  host: string
  port: number
  user: string
  pass: string
  transport: ImapTransport
  /** Connection + greeting timeout (ms). Default 60000 (Spec B). */
  timeoutMs?: number
  /**
   * TCP+TLS connect + greeting timeout (ms). Default 15000. The health probe
   * passes a tighter value so it fails fast within the hub's 10s budget.
   */
  connectTimeoutMs?: number
}

export interface ImapFolderState {
  uidValidity?: number
  uidNext?: number
  exists?: number
}

export interface ImapMailboxInfo {
  path: string
  name: string
  delimiter?: string
  specialUse?: string
  flags: string[]
}

export type ImapMailboxStatus =
  | { path: string; state: ImapFolderState }
  | { path: string; error: { code: 'not_found' | 'unavailable'; message: string } }

/**
 * Thrown by `fetchUidRange` / `searchUidsByFromAndSince` when the caller passed
 * `expectedUidValidity` and the mailbox it selected reports another UIDVALIDITY:
 * the mailbox was rebuilt, so UIDs read under the expected epoch now name
 * different messages.
 */
export class ImapUidValidityChangedError extends Error {
  readonly code = 'uid_validity_changed'
  constructor(
    readonly mailbox: string,
    readonly expected: number,
    readonly actual: number,
  ) {
    super('[internal] mailbox UIDVALIDITY changed since its UIDs were read')
    this.name = 'ImapUidValidityChangedError'
  }
}

export interface ImapFetchedMessage {
  uid: number
  rawBody: Buffer
  /** Server-reported INTERNALDATE — fallback when MIME date headers are missing. */
  internalDate?: Date
  /** Server flags (`\Seen`, `\Answered`, …). */
  flags?: string[]
}

/**
 * Result of `fetchUidRange`. `skippedUids` are messages whose RFC822.SIZE is over
 * `OM_CHANNEL_IMAP_MAX_MIME_BYTES`: never downloaded, and not offered again.
 * `deferredUids` are messages left for the next call because the raw bytes of
 * this call reached `OM_CHANNEL_IMAP_MAX_PAGE_BYTES`. Both lists are optional so
 * a client that returns a plain array keeps satisfying the contract.
 */
export type ImapFetchResult = ImapFetchedMessage[] & { skippedUids?: number[]; deferredUids?: number[] }

export interface ImapFetchUidRangeOptions {
  limit?: number
  mailbox?: string
  expectedUidValidity?: number
  /**
   * Raw bytes the caller already holds in the current sync call. The page budget
   * applies to the call as a whole, and a fetch that starts with bytes already
   * held does not force its first message through.
   */
  heldBytes?: number
}

const IMAP_DEFAULT_MAX_MIME_BYTES = 50 * 1024 * 1024
const IMAP_DEFAULT_MAX_PAGE_BYTES = 100 * 1024 * 1024

/** `OM_CHANNEL_IMAP_MAX_MIME_BYTES` — cap for one raw message download. */
export function resolveImapMaxMimeBytes(): number {
  const raw = Number(process.env.OM_CHANNEL_IMAP_MAX_MIME_BYTES)
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  return IMAP_DEFAULT_MAX_MIME_BYTES
}

/** `OM_CHANNEL_IMAP_MAX_PAGE_BYTES` — raw message bytes one sync call may hold in memory. */
export function resolveImapMaxPageBytes(): number {
  const raw = Number(process.env.OM_CHANNEL_IMAP_MAX_PAGE_BYTES)
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  return IMAP_DEFAULT_MAX_PAGE_BYTES
}

/** Raw bytes held by a fetched batch, for callers that carry the page budget across fetches. */
export function fetchedRawBytes(messages: ImapFetchedMessage[]): number {
  return messages.reduce((sum, message) => sum + message.rawBody.byteLength, 0)
}

export interface ImapClient {
  connectAndValidate(options: ImapConnectionOptions): Promise<{ capabilities: string[] }>
  selectInbox(
    options: ImapConnectionOptions,
  ): Promise<ImapFolderState>
  fetchUidRange(
    options: ImapConnectionOptions,
    range: string,
    opts?: ImapFetchUidRangeOptions,
  ): Promise<ImapFetchResult>
  /**
   * Run an IMAP `SEARCH` (with `UID` flag) and return matching UIDs.
   * Supports `OR FROM` chaining (server-side sender filter) and `SINCE` date
   * narrowing. Used by the inbound poll path to avoid pulling the entire
   * mailbox when the hub only cares about messages from known CRM contacts.
   *
   * `fromAddresses` is OR'd: `OR FROM "a@x.com" OR FROM "b@y.com" FROM "c@z.com"`.
   * `sinceDate` is formatted as IMAP date (`DD-Mon-YYYY`) for the SINCE clause.
   * Returns UIDs in mailbox order (typically ascending). Empty array = no match.
   */
  searchUidsByFromAndSince(
    options: ImapConnectionOptions,
    criteria: { fromAddresses?: string[]; sinceDate?: Date; mailbox?: string; expectedUidValidity?: number },
  ): Promise<number[]>
  /** `LIST` every mailbox with its SPECIAL-USE attribute and flags. */
  listMailboxes?(options: ImapConnectionOptions): Promise<ImapMailboxInfo[]>
  /**
   * `STATUS (UIDVALIDITY UIDNEXT MESSAGES)` for each path on one connection.
   * A mailbox that cannot be read is reported per path instead of failing the call.
   */
  statusMailboxes?(options: ImapConnectionOptions, paths: string[]): Promise<ImapMailboxStatus[]>
  appendSent(
    options: ImapConnectionOptions,
    rawMessage: Buffer,
  ): Promise<void>
}

/**
 * Default IMAP client backed by `imapflow`. Imported lazily so test environments
 * that don't install `imapflow` (the unit tests use a hand-rolled mock) keep working.
 */
class ImapflowClient implements ImapClient {
  private async openConnection(options: ImapConnectionOptions): Promise<ImapflowConnection> {
    const { ImapFlow } = await loadImapFlow()
    // Resolve + pin the host to a validated public IP at connect time, so a
    // hostname that (re)resolves to an internal address can't be abused for
    // SSRF. We dial the IP but keep the hostname as the TLS servername so SNI +
    // certificate hostname verification still target the real host.
    const pinned = await resolveSafeHostAddress(options.host)
    const client = new ImapFlow({
      host: pinned.host,
      port: options.port,
      secure: options.transport === 'tls',
      auth: { user: options.user, pass: options.pass },
      // Enforce certificate verification on every encrypted transport (implicit
      // TLS and STARTTLS). Only cleartext ('none', gated behind an env opt-in)
      // omits the TLS options. Mirrors the SMTP client so an upstream default
      // change can't silently disable cert checks.
      tls:
        options.transport === 'none'
          ? undefined
          : { rejectUnauthorized: true, ...(pinned.servername ? { servername: pinned.servername } : {}) },
      logger: false,
      // Gmail's IMAP can take 15-30s to respond to NAMESPACE under load even
      // after a successful AUTHENTICATE — observed during demo with valid
      // credentials and clean TLS. A 10s socket timeout aborts the command
      // mid-stream and surfaces as "NoConnection"/"Unexpected close" to the
      // worker, which then marks the channel as 'error'. 60s is enough for
      // any reasonable IMAP server while still bailing on truly dead hosts.
      socketTimeout: options.timeoutMs ?? 60_000,
      // Initial TCP+TLS handshake is usually fast; cap at 15s so a non-responsive
      // host bails before the UI flow stalls. Greeting can be slow on some
      // providers (Gmail occasionally takes 5-10s), so allow 15s there too.
      connectionTimeout: options.connectTimeoutMs ?? 15_000,
      greetingTimeout: options.connectTimeoutMs ?? 15_000,
      // Backstop for a server whose RFC822.SIZE understates the body it sends:
      // imapflow refuses a literal over this size instead of buffering it. The
      // response cap keeps room for large SEARCH / LIST answers when an operator
      // lowers the per-message cap.
      maxLiteralSize: resolveImapMaxMimeBytes(),
      maxResponseSize: Math.max(resolveImapMaxMimeBytes(), IMAP_DEFAULT_MAX_MIME_BYTES) + IMAP_RESPONSE_FRAMING_BYTES,
    } as Record<string, unknown>)
    // Attach a defensive 'error' listener so tcp-level errors emitted on the
    // EventEmitter (e.g. socket reset during an idle lock) don't crash the
    // Node process via `unhandledError`. The error still bubbles up through
    // the awaited operation; the listener exists purely to satisfy Node's
    // EventEmitter contract.
    const eventClient = client as unknown as { on?: (event: string, listener: (err: unknown) => void) => void }
    if (typeof eventClient.on === 'function') {
      eventClient.on('error', () => {
        // Swallow — surfaced to the caller via the awaited promise.
      })
    }
    await client.connect()
    if (options.transport === 'starttls') {
      // Verify STARTTLS actually upgraded the connection. ImapFlow exposes the
      // negotiated state via `secureConnection` (true after STARTTLS) — refuse
      // to proceed if the server didn't advertise it.
      const secured = (client as unknown as { secureConnection?: boolean }).secureConnection === true
      if (!secured) {
        await client.logout().catch(() => undefined)
        throw new Error(
          'IMAP server did not advertise STARTTLS — cannot authenticate over cleartext. Switch transport to tls (port 993) or contact the mailbox provider.',
        )
      }
    }
    return client
  }

  async connectAndValidate(options: ImapConnectionOptions): Promise<{ capabilities: string[] }> {
    const client = await this.openConnection(options)
    try {
      // imapflow exposes capabilities as a `Map<string, boolean | string>` —
      // iterating yields `[key, value]` tuples which break `.map(String)`.
      // Read the keys explicitly so consumers get the capability names.
      const capabilityKeys = extractCapabilityKeys(client)
      return { capabilities: capabilityKeys }
    } finally {
      await client.logout().catch(() => undefined)
    }
  }

  async selectInbox(options: ImapConnectionOptions): Promise<ImapFolderState> {
    const client = await this.openConnection(options)
    try {
      const lock = await client.getMailboxLock('INBOX')
      try {
        const mailbox = client.mailbox as { uidValidity?: number | bigint; uidNext?: number | bigint; exists?: number } | null
        if (!mailbox) return {}
        return {
          uidValidity: typeof mailbox.uidValidity === 'bigint' ? Number(mailbox.uidValidity) : mailbox.uidValidity,
          uidNext: typeof mailbox.uidNext === 'bigint' ? Number(mailbox.uidNext) : mailbox.uidNext,
          exists: mailbox.exists,
        }
      } finally {
        lock.release()
      }
    } finally {
      await client.logout().catch(() => undefined)
    }
  }

  async fetchUidRange(
    options: ImapConnectionOptions,
    range: string,
    opts: ImapFetchUidRangeOptions = {},
  ): Promise<ImapFetchResult> {
    const client = await this.openConnection(options)
    const out: ImapFetchResult = []
    try {
      const mailbox = opts.mailbox ?? 'INBOX'
      const lock = await client.getMailboxLock(mailbox)
      try {
        assertSelectedUidValidity(client, mailbox, opts.expectedUidValidity)
        // `{ uid: true }` as the THIRD arg (FetchOptions) makes imapflow treat
        // `range` as a UID range. Without it the range is read as message-sequence
        // numbers, and a sequence range like "200:*" collapses to the single newest
        // message ("*") — so each poll would fetch only the latest mail and silently
        // skip every other message that arrived in the same gap. The `uid: true` in
        // the SECOND arg (FetchQueryObject) is unrelated: it only asks to include the
        // UID field in each response row.
        //
        // Sizes are read first so a body is only downloaded when it fits the
        // per-message cap and the call's byte budget.
        const plan = await planSourceFetch(client, range, opts, mailbox)
        if (plan.skippedUids.length > 0) out.skippedUids = plan.skippedUids
        if (plan.deferredUids.length > 0) out.deferredUids = plan.deferredUids
        if (plan.selectedUids.length === 0) return out
        const iterator = client.fetch(
          plan.selectedUids.join(','),
          { uid: true, source: true, internalDate: true, flags: true },
          { uid: true },
        )
        const maxPageBytes = resolveImapMaxPageBytes()
        let heldBytes = Math.max(0, opts.heldBytes ?? 0)
        const received = new Set<number>()
        for await (const message of iterator) {
          if (!message.source) continue
          const rawBody = Buffer.isBuffer(message.source) ? message.source : Buffer.from(message.source)
          const uid = Number(message.uid)
          out.push({
            uid,
            rawBody,
            internalDate: message.internalDate ? new Date(message.internalDate) : undefined,
            flags: message.flags ? Array.from(message.flags as Iterable<string>) : undefined,
          })
          received.add(uid)
          heldBytes += rawBody.byteLength
          if (heldBytes >= maxPageBytes && received.size < plan.selectedUids.length) {
            const pending = plan.selectedUids.filter((candidate) => !received.has(candidate))
            out.deferredUids = [...pending, ...(out.deferredUids ?? [])]
            break
          }
        }
      } finally {
        lock.release()
      }
    } finally {
      await client.logout().catch(() => undefined)
    }
    return out
  }

  async searchUidsByFromAndSince(
    options: ImapConnectionOptions,
    criteria: { fromAddresses?: string[]; sinceDate?: Date; mailbox?: string; expectedUidValidity?: number },
  ): Promise<number[]> {
    const client = await this.openConnection(options)
    try {
      const lock = await client.getMailboxLock(criteria.mailbox ?? 'INBOX')
      try {
        assertSelectedUidValidity(client, criteria.mailbox ?? 'INBOX', criteria.expectedUidValidity)
        // imapflow's search() takes a SearchQuery object. We construct one that
        // mirrors `SEARCH (OR FROM ... FROM ...) SINCE DD-Mon-YYYY` using its
        // documented shapes:
        //   - `from` accepts a single string; for multiple we use `or: [{from}, {from}]`
        //     (recursive — imapflow flattens to `OR (FROM a) (FROM b)` IMAP syntax).
        //   - `since` accepts a Date and imapflow formats as `SINCE DD-Mon-YYYY`.
        const query: Record<string, unknown> = {}
        const addresses = (criteria.fromAddresses ?? [])
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter((s) => s.length > 0)
        if (addresses.length === 1) {
          query.from = addresses[0]
        } else if (addresses.length > 1) {
          // Build nested OR: imapflow's `or` field expects an array of SearchQuery
          // objects. With 2 entries: `OR (FROM a) (FROM b)`. With N > 2 entries
          // we chain right-associatively: `OR (FROM a) (OR (FROM b) (FROM c) ...)`.
          let acc: Record<string, unknown> = { from: addresses[addresses.length - 1] }
          for (let i = addresses.length - 2; i >= 0; i--) {
            acc = { or: [{ from: addresses[i] }, acc] }
          }
          Object.assign(query, acc)
        }
        if (criteria.sinceDate instanceof Date && !Number.isNaN(criteria.sinceDate.getTime())) {
          query.since = criteria.sinceDate
        }
        if (Object.keys(query).length === 0) return []

        const searchFn = (client as unknown as {
          search?: (q: Record<string, unknown>, opts?: { uid?: boolean }) => Promise<Array<number | bigint> | false>
        }).search
        if (typeof searchFn !== 'function') return []
        const raw = await searchFn.call(client, query, { uid: true })
        if (raw === false || !Array.isArray(raw)) return []
        return raw.map((u) => (typeof u === 'bigint' ? Number(u) : u)).filter((u) => Number.isFinite(u))
      } finally {
        lock.release()
      }
    } finally {
      await client.logout().catch(() => undefined)
    }
  }

  async listMailboxes(options: ImapConnectionOptions): Promise<ImapMailboxInfo[]> {
    const client = await this.openConnection(options)
    try {
      const mailboxes = typeof client.list === 'function' ? await client.list() : []
      return mailboxes
        .filter((mailbox): mailbox is ImapflowListEntry & { path: string } => typeof mailbox?.path === 'string' && mailbox.path.length > 0)
        .map((mailbox) => ({
          path: mailbox.path,
          name: typeof mailbox.name === 'string' && mailbox.name.length > 0 ? mailbox.name : mailbox.path,
          ...(typeof mailbox.delimiter === 'string' ? { delimiter: mailbox.delimiter } : {}),
          ...(typeof mailbox.specialUse === 'string' ? { specialUse: mailbox.specialUse } : {}),
          flags: mailbox.flags ? Array.from(mailbox.flags as Iterable<string>).map(String) : [],
        }))
    } finally {
      await client.logout().catch(() => undefined)
    }
  }

  async statusMailboxes(options: ImapConnectionOptions, paths: string[]): Promise<ImapMailboxStatus[]> {
    const client = await this.openConnection(options)
    const out: ImapMailboxStatus[] = []
    let unavailableCount = 0
    let firstUnavailableName: string | undefined
    try {
      for (const path of paths) {
        try {
          if (typeof client.status !== 'function') throw new Error('[internal] IMAP client does not support STATUS')
          const status = await client.status(path, { uidValidity: true, uidNext: true, messages: true })
          out.push({
            path,
            state: {
              uidValidity: toOptionalNumber(status?.uidValidity),
              uidNext: toOptionalNumber(status?.uidNext),
              exists: toOptionalNumber(status?.messages),
            },
          })
        } catch (error) {
          const classified = classifyMailboxError(error)
          if (classified.code === 'unavailable') {
            unavailableCount += 1
            firstUnavailableName ??= error instanceof Error ? error.name : typeof error
          }
          out.push({ path, error: classified })
        }
      }
    } finally {
      await client.logout().catch(() => undefined)
    }
    if (unavailableCount > 0) reportMailboxStatusFailure(unavailableCount, paths.length, firstUnavailableName)
    return out
  }

  async appendSent(options: ImapConnectionOptions, rawMessage: Buffer): Promise<void> {
    const client = await this.openConnection(options)
    try {
      const sentMailbox = await resolveSentMailbox(client)
      await client.append(sentMailbox, rawMessage, ['\\Seen'])
    } finally {
      await client.logout().catch(() => undefined)
    }
  }
}

/**
 * Pick the server's Sent folder from a `LIST` response. Providers expose it
 * under different paths ('[Gmail]/Sent Mail', localized names, …) so we match
 * the RFC 6154 SPECIAL-USE `\Sent` attribute rather than assuming 'Sent'.
 */
export function pickSentMailbox(
  mailboxes: Array<{ path?: string; specialUse?: string }> | null | undefined,
): string {
  if (Array.isArray(mailboxes)) {
    const sent = mailboxes.find(
      (mailbox) =>
        mailbox?.specialUse === '\\Sent' && typeof mailbox.path === 'string' && mailbox.path.length > 0,
    )
    if (sent?.path) return sent.path
  }
  return 'Sent'
}

async function resolveSentMailbox(client: ImapflowConnection): Promise<string> {
  // Discover the real Sent folder via SPECIAL-USE; fall back to the conventional
  // 'Sent' when listing is unsupported or no \Sent mailbox is advertised.
  try {
    const mailboxes = typeof client.list === 'function' ? await client.list() : undefined
    return pickSentMailbox(mailboxes)
  } catch {
    // LIST failed (server quirk / transient) — fall back to the conventional folder.
    return 'Sent'
  }
}

function assertSelectedUidValidity(client: ImapflowConnection, mailbox: string, expected: number | undefined): void {
  if (expected === undefined) return
  const selected = client.mailbox as { uidValidity?: number | bigint } | null
  const actual = toOptionalNumber(selected?.uidValidity)
  if (actual !== undefined && actual !== expected) throw new ImapUidValidityChangedError(mailbox, expected, actual)
}

function toOptionalNumber(value: unknown): number | undefined {
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return undefined
}

const MISSING_MAILBOX_PATTERN = /nonexistent|does ?n[o']t exist|not exist|no such mailbox|unknown mailbox|mailbox not found/i

const mailboxStatusLogger = createLogger('channel_imap').child({ component: 'imap-client' })

function reportMailboxStatusFailure(failedCount: number, requestedCount: number, errorName: string | undefined): void {
  try {
    getTelemetryRuntime()?.reportError(new Error('[internal] IMAP STATUS failed for selected mailboxes'), {
      module: 'channel_imap',
      code: 'channel_imap.mailbox_status_failed',
      attributes: { failedCount, requestedCount, ...(errorName ? { errorName } : {}) },
    })
  } catch {
    mailboxStatusLogger.warn('could not report a mailbox status failure')
  }
}

/**
 * `not_found` when the server says the mailbox does not exist (RFC 5530
 * `NONEXISTENT`, or the usual response texts); anything else is `unavailable`.
 */
export function classifyMailboxError(error: unknown): { code: 'not_found' | 'unavailable'; message: string } {
  const candidate = error as { serverResponseCode?: unknown; responseText?: unknown; message?: unknown } | null
  const responseCode = typeof candidate?.serverResponseCode === 'string' ? candidate.serverResponseCode : ''
  const text = [candidate?.responseText, candidate?.message].filter((part): part is string => typeof part === 'string').join(' ')
  const notFound = responseCode.toUpperCase() === 'NONEXISTENT' || MISSING_MAILBOX_PATTERN.test(text)
  return { code: notFound ? 'not_found' : 'unavailable', message: (text || 'Mailbox could not be read').slice(0, 200) }
}

const IMAP_RESPONSE_FRAMING_BYTES = 64 * 1024

async function planSourceFetch(
  client: ImapflowConnection,
  range: string,
  opts: ImapFetchUidRangeOptions,
  mailbox: string,
): Promise<{ selectedUids: number[]; skippedUids: number[]; deferredUids: number[] }> {
  const maxMimeBytes = resolveImapMaxMimeBytes()
  const maxPageBytes = resolveImapMaxPageBytes()
  const startingBytes = Math.max(0, opts.heldBytes ?? 0)
  const selectedUids: number[] = []
  const skippedUids: number[] = []
  const deferredUids: number[] = []
  let plannedBytes = startingBytes
  let seen = 0
  for await (const message of client.fetch(range, { uid: true, size: true }, { uid: true })) {
    const uid = Number(message.uid)
    const size = Number(message.size ?? 0)
    if (deferredUids.length > 0) {
      deferredUids.push(uid)
    } else if (size > maxMimeBytes) {
      mailboxStatusLogger.warn('skipping an inbound message over the size cap', { mailbox, uid, bytes: size, maxBytes: maxMimeBytes })
      skippedUids.push(uid)
    } else if (plannedBytes + size <= maxPageBytes || (selectedUids.length === 0 && startingBytes === 0)) {
      selectedUids.push(uid)
      plannedBytes += size
    } else {
      deferredUids.push(uid)
    }
    seen += 1
    if (opts.limit && seen >= opts.limit) break
  }
  return { selectedUids, skippedUids, deferredUids }
}

function extractCapabilityKeys(client: ImapflowConnection): string[] {
  // imapflow's `client.capabilities` is a `Map<string, boolean | string>`
  // (see imapflow/lib/imap-flow.js — `this.capabilities = new Map()`). The
  // legacy `serverInfo?.capability` (set by the ID response) may be an
  // iterable of strings; prefer it when present, otherwise read the Map keys.
  const fromServerInfo = client.serverInfo?.capability
  if (fromServerInfo) {
    return Array.from(fromServerInfo).map((value) => String(value).toUpperCase())
  }
  const caps = client.capabilities
  if (!caps) return []
  if (caps instanceof Map) {
    return Array.from(caps.keys()).map((value) => String(value).toUpperCase())
  }
  // Fallback for non-Map iterables (test mocks).
  return Array.from(caps as Iterable<string>).map((value) => String(value).toUpperCase())
}

interface ImapflowConnection {
  serverInfo?: { capability?: Iterable<string> }
  capabilities?: Iterable<string> | Map<string, unknown>
  mailbox: unknown
  connect(): Promise<void>
  logout(): Promise<void>
  getMailboxLock(name: string): Promise<{ release(): void }>
  fetch(range: string, query: Record<string, unknown>, options?: Record<string, unknown>): AsyncIterable<{ uid: number; size?: number; source?: Buffer | string; internalDate?: Date | string; flags?: Iterable<string> }>
  append(mailbox: string, rawMessage: Buffer, flags?: string[]): Promise<void>
  list?(): Promise<ImapflowListEntry[]>
  status?(
    path: string,
    query: { uidValidity?: boolean; uidNext?: boolean; messages?: boolean },
  ): Promise<{ uidValidity?: number | bigint; uidNext?: number | bigint; messages?: number } | null>
}

interface ImapflowListEntry {
  path?: string
  name?: string
  delimiter?: string
  specialUse?: string
  flags?: Iterable<string>
}

async function loadImapFlow(): Promise<{ ImapFlow: new (options: Record<string, unknown>) => ImapflowConnection }> {
  // Dynamic import so unit tests that mock the client don't require `imapflow` installed.
  const mod = (await import('imapflow')) as unknown as { ImapFlow: new (options: Record<string, unknown>) => ImapflowConnection }
  return { ImapFlow: mod.ImapFlow }
}

let cachedClient: ImapClient | null = null

export function getImapClient(): ImapClient {
  if (!cachedClient) cachedClient = new ImapflowClient()
  return cachedClient
}

/**
 * Test-only hook to swap the default IMAP client with a mock implementation.
 * Production code never calls this.
 */
export function setImapClient(client: ImapClient | null): void {
  cachedClient = client
}

export function credentialsToConnection(credentials: ImapCredentials): ImapConnectionOptions {
  assertTransportAllowed(credentials)
  const timeoutMs = resolveSocketTimeoutMs()
  return {
    host: credentials.imapHost,
    port: Number(credentials.imapPort),
    user: credentials.imapUser,
    pass: credentials.imapPassword,
    transport: credentials.imapTls,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

/**
 * Operator override for the IMAP socket timeout. Defaults (when unset/invalid)
 * to `undefined` so the client falls back to its 60s default; the previous 10s
 * flaked under real-world IMAP latency. Spec § Configuration documents this knob.
 */
function resolveSocketTimeoutMs(): number | undefined {
  const raw = Number.parseInt(process.env.OM_CHANNEL_IMAP_SOCKET_TIMEOUT_MS ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : undefined
}
