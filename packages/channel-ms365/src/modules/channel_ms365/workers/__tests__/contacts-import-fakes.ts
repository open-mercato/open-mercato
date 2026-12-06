import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ProgressJob } from '@open-mercato/core/modules/progress/data/entities'
import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'
import type { CommandExecutionOptions } from '@open-mercato/shared/lib/commands/types'
import type {
  Ms365ContactImport,
  Ms365ContactImportLink,
  Ms365ContactImportResultEntry,
  Ms365ContactImportStatus,
} from '../../data/entities'
import {
  CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS,
  CONTACT_IMPORT_QUEUED_ABANDON_SECONDS,
  CONTACT_IMPORT_RUNNING_ABANDON_SECONDS,
  type ContactImportAttempt,
  type ContactImportRef,
  type ContactImportResultCounter,
} from '../../lib/contact-import-store'
import type { GraphContact, GraphContactsClient } from '../../lib/graph-contacts-client'
import type {
  ContactsImportAccess,
  ContactsImportImporter,
  ContactsImportItemAccessCheck,
  ContactsImportMatchResult,
  ContactsImportMatchService,
  ContactsImportMatchSession,
  ContactsImportProgressPort,
  ContactsImportRunnerDeps,
  ContactsImportStorePort,
} from '../../lib/contacts-import-runner'

export const TENANT_ID = '11111111-1111-4111-8111-111111111111'
export const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
export const USER_ID = '33333333-3333-4333-8333-333333333333'
export const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'
export const IMPORT_ID = '55555555-5555-4555-8555-555555555555'
export const OTHER_IMPORT_ID = '66666666-6666-4666-8666-666666666666'
export const CHANNEL_ID = '77777777-7777-4777-8777-777777777777'
export const JOB_ID = '88888888-8888-4888-8888-888888888888'
export const COMPANY_ID = '99999999-9999-4999-8999-999999999999'

let sequence = 0

export function nextId(prefix: string): string {
  sequence += 1
  return `${prefix}-${sequence}`
}

export class FakeClock {
  value = Date.parse('2026-12-01T10:00:00.000Z')

  now(): number {
    return this.value
  }

  advance(ms: number): void {
    this.value += ms
  }
}

export type FakeRow = {
  id: string
  tenantId: string
  organizationId: string
  userId: string
  channelId: string
  progressJobId: string | null
  status: Ms365ContactImportStatus
  attemptId: string | null
  cancelRequestedAt: Date | null
  itemCount: number
  requestItems: unknown
  resultItems: Ms365ContactImportResultEntry[] | null
  createdCount: number
  skippedCount: number
  failedCount: number
  errorCode: string | null
  createdAt: number
  updatedAt: number
}

export type FakeLink = {
  userId: string
  graphContactId: string
  state: 'pending' | 'done'
  personEntityId: string | null
  companyEntityId: string | null
  importId: string
  updatedAt: Date
}

export class FakeStore {
  readonly rows = new Map<string, FakeRow>()
  readonly links = new Map<string, FakeLink>()
  readonly calls: string[] = []
  failFinalize: Error | null = null
  failTerminalWrite: Error | null = null
  onAppend: ((entry: Ms365ContactImportResultEntry) => void) | null = null

  constructor(private readonly clock: FakeClock) {}

  addRow(row: Partial<FakeRow> & { requestItems: unknown }): FakeRow {
    const full: FakeRow = {
      id: IMPORT_ID,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      channelId: CHANNEL_ID,
      progressJobId: JOB_ID,
      status: 'queued',
      attemptId: null,
      cancelRequestedAt: null,
      itemCount: Array.isArray(row.requestItems) ? row.requestItems.length : 0,
      resultItems: null,
      createdCount: 0,
      skippedCount: 0,
      failedCount: 0,
      errorCode: null,
      createdAt: this.clock.now(),
      updatedAt: this.clock.now(),
      ...row,
    }
    this.rows.set(full.id, full)
    return full
  }

  addLink(link: Omit<FakeLink, 'userId'> & { userId?: string }): FakeLink {
    const full: FakeLink = { userId: USER_ID, ...link }
    this.links.set(this.linkKey(full.userId, full.graphContactId), full)
    return full
  }

  link(graphContactId: string, userId: string = USER_ID): FakeLink | undefined {
    return this.links.get(this.linkKey(userId, graphContactId))
  }

  row(id: string = IMPORT_ID): FakeRow {
    const row = this.rows.get(id)
    if (!row) throw new Error(`[internal] missing fake row ${id}`)
    return row
  }

  private linkKey(userId: string, graphContactId: string): string {
    return `${userId}:${graphContactId}`
  }

  private find(ref: ContactImportRef): FakeRow | undefined {
    const row = this.rows.get(ref.importId)
    if (!row || row.tenantId !== ref.tenantId || row.organizationId !== ref.organizationId) return undefined
    return row
  }

  private expired(row: FakeRow): boolean {
    return row.updatedAt < this.clock.now() - CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS * 1000
  }

  isDead(row: FakeRow): boolean {
    if (row.status === 'queued') return row.createdAt < this.clock.now() - CONTACT_IMPORT_QUEUED_ABANDON_SECONDS * 1000
    if (row.status === 'running') return row.updatedAt < this.clock.now() - CONTACT_IMPORT_RUNNING_ABANDON_SECONDS * 1000
    return false
  }

  private held(attempt: ContactImportAttempt): FakeRow | undefined {
    const row = this.find(attempt)
    return row && row.status === 'running' && row.attemptId === attempt.attemptId ? row : undefined
  }

  private append(
    row: FakeRow,
    entry: Ms365ContactImportResultEntry,
    counter: ContactImportResultCounter,
  ): boolean {
    const results = row.resultItems ?? []
    if (results.some((existing) => existing.index === entry.index)) return false
    row.resultItems = [...results, entry]
    if (counter === 'created') row.createdCount += 1
    if (counter === 'skipped') row.skippedCount += 1
    if (counter === 'failed') row.failedCount += 1
    row.updatedAt = this.clock.now()
    this.onAppend?.(entry)
    return true
  }

  port(): ContactsImportStorePort {
    const track = (name: string) => this.calls.push(name)
    return {
      acquireContactImportLease: async (_em, attempt) => {
        track('acquire')
        const row = this.find(attempt)
        if (!row) return false
        const takeover = row.status === 'running' && this.expired(row) && !this.isDead(row)
        if ((row.status === 'queued' && !this.isDead(row)) || takeover) {
          row.status = 'running'
          row.attemptId = attempt.attemptId
          row.updatedAt = this.clock.now()
          return true
        }
        return false
      },
      readContactImportLeaseState: async (_em, ref) => {
        track('readLeaseState')
        const row = this.find(ref)
        if (!row) return null
        return {
          id: row.id,
          userId: row.userId,
          status: row.status,
          attemptId: row.attemptId,
          progressJobId: row.progressJobId,
          cancelRequestedAt: row.cancelRequestedAt,
          leaseExpired: this.expired(row),
          dead: this.isDead(row),
        }
      },
      findContactImport: async (_em, ref) => {
        track('findImport')
        const row = this.find(ref)
        if (!row) return null
        const record = {
          ...row,
          createdAt: new Date(row.createdAt),
          updatedAt: new Date(row.updatedAt),
          resultItems: row.resultItems ? [...row.resultItems] : null,
        }
        return record as unknown as Ms365ContactImport
      },
      touchContactImportLease: async (_em, attempt) => {
        track('touch')
        const row = this.held(attempt)
        if (!row) return { held: false }
        const cutOff = row.cancelRequestedAt !== null
          && row.cancelRequestedAt.getTime() < this.clock.now() - CONTACT_IMPORT_LEASE_TAKEOVER_SECONDS * 1000
        if (!cutOff) row.updatedAt = this.clock.now()
        return { held: true, renewed: !cutOff, cancelRequestedAt: row.cancelRequestedAt }
      },
      isContactImportLeaseHeld: async (_em, attempt) => {
        track('isHeld')
        return this.held(attempt) !== undefined
      },
      finishContactImportAttempt: async (_em, input) => {
        track(`finish:${input.status}`)
        const row = this.held(input)
        if (!row) return false
        row.status = input.status
        row.errorCode = input.errorCode ?? null
        row.requestItems = null
        row.attemptId = null
        row.updatedAt = this.clock.now()
        return true
      },
      failContactImportAttempt: async (_em, input) => {
        track('fail')
        if (this.failTerminalWrite) throw this.failTerminalWrite
        const row = this.held(input)
        if (!row) return null
        const status = row.cancelRequestedAt || input.jobCancelRequested ? 'cancelled' : 'failed'
        row.status = status
        row.errorCode = status === 'failed' ? input.errorCode : null
        row.requestItems = null
        row.attemptId = null
        row.updatedAt = this.clock.now()
        return status
      },
      appendContactImportResult: async (_em, input) => {
        track('append')
        const row = this.held(input)
        if (!row) return false
        return this.append(row, input.entry, input.counter)
      },
      findContactImportLink: async (_em, input) => {
        track('findLink')
        const link = this.link(input.graphContactId, input.userId)
        return link ? ({ ...link } as unknown as Ms365ContactImportLink) : null
      },
      upsertPendingContactImportLink: async (_em, input) => {
        track('upsertPending')
        const row = this.held(input)
        if (!row) return false
        this.addLink({
          userId: row.userId,
          graphContactId: input.graphContactId,
          state: 'pending',
          personEntityId: null,
          companyEntityId: null,
          importId: input.importId,
          updatedAt: new Date(this.clock.now()),
        })
        return true
      },
      finalizeContactImportItem: async (em, input, isPersonLive) => {
        track('finalize')
        if (this.failFinalize) throw this.failFinalize
        const row = this.held(input)
        if (!row) return { held: false }
        const live = await isPersonLive(em)
        const link = this.link(input.graphContactId, row.userId)
        if (link && link.importId === input.importId) {
          if (live) {
            link.state = 'done'
            link.personEntityId = input.personEntityId
            link.companyEntityId = input.companyEntityId ?? null
            link.updatedAt = new Date(this.clock.now())
          } else {
            this.links.delete(this.linkKey(row.userId, input.graphContactId))
          }
        }
        const entry = { ...input.entry }
        if (!live) delete entry.personEntityId
        const appended = this.append(row, entry, input.counter)
        return { held: true, link: live ? 'done' : 'deleted', appended }
      },
      recordRejectedContactImportItem: async (_em, input) => {
        track('recordRejected')
        const row = this.held(input)
        if (!row) return { held: false }
        const link = this.link(input.graphContactId, row.userId)
        if (link && link.importId === input.importId && link.state === 'pending') {
          this.links.delete(this.linkKey(row.userId, input.graphContactId))
        }
        return { held: true, appended: this.append(row, input.entry, input.counter) }
      },
      resolvePendingContactImportLinkAsExisting: async (_em, input) => {
        track('resolvePendingExisting')
        const row = this.held(input)
        if (!row) return { held: false }
        const link = this.link(input.graphContactId, row.userId)
        if (link && link.state === 'pending' && link.importId === input.pendingImportId) {
          this.links.delete(this.linkKey(row.userId, input.graphContactId))
        }
        return { held: true, appended: this.append(row, input.entry, input.counter) }
      },
      hasOtherUserDoneContactImportLink: async (_em, input) => {
        track('otherUserLink')
        return Array.from(this.links.values()).some((link) =>
          link.state === 'done' && link.personEntityId === input.personEntityId && link.userId !== input.userId)
      },
    }
  }
}

export type FakePerson = { id: string; email: string | null; source: string | null; createdAt: number; deleted: boolean }
export type FakeCompany = { id: string; domain: string; deleted: boolean; indexed: boolean }

export class FakeCrm {
  readonly people = new Map<string, FakePerson>()
  readonly companies = new Map<string, FakeCompany>()
  readonly sessions: Array<{ excludeDomains: string[] }> = []
  freeMail = new Set(['gmail.com'])
  indexCreatedCompanies = true

  constructor(private readonly clock: FakeClock) {}

  addPerson(person: Partial<FakePerson> & { email: string | null }): FakePerson {
    const full: FakePerson = { id: nextId('person'), source: null, createdAt: this.clock.now(), deleted: false, ...person }
    this.people.set(full.id, full)
    return full
  }

  addCompany(company: Partial<FakeCompany> & { domain: string }): FakeCompany {
    const full: FakeCompany = { id: nextId('company'), deleted: false, indexed: true, ...company }
    this.companies.set(full.id, full)
    return full
  }

  private businessDomain(emails: string[], excluded: Set<string>): { domain: string | null; reason: string } {
    if (emails.length === 0) return { domain: null, reason: 'no_email' }
    let reason = 'invalid_domain'
    for (const email of emails) {
      const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase()
      if (excluded.has(domain)) {
        reason = 'own_domain'
        continue
      }
      if (this.freeMail.has(domain)) {
        reason = 'free_mail'
        continue
      }
      return { domain, reason: '' }
    }
    return { domain: null, reason }
  }

  service(): ContactsImportMatchService {
    return {
      createMatchSession: (_scope, options) => {
        const excluded = new Set(options?.excludeDomains ?? [])
        this.sessions.push({ excludeDomains: options?.excludeDomains ?? [] })
        const personMemo = new Map<string, string>()
        const companyMemo = new Map<string, string>()
        const session: ContactsImportMatchSession = {
          matchContacts: async (candidates) => candidates.map((candidate): ContactsImportMatchResult => {
            const emails = candidate.emails.map((email) => email.toLowerCase())
            const existingPeople: Array<{ entityId: string }> = []
            for (const email of emails) {
              const memo = personMemo.get(email)
              const committed = Array.from(this.people.values()).find((person) => !person.deleted && person.email === email)
              const id = memo ?? committed?.id
              if (id && !existingPeople.some((entry) => entry.entityId === id)) existingPeople.push({ entityId: id })
            }
            const { domain, reason } = this.businessDomain(emails, excluded)
            if (!domain) {
              return { key: candidate.key, state: existingPeople.length ? 'existing' : 'new', existingPeople, company: { type: 'none', reason } }
            }
            const memo = companyMemo.get(domain)
            const committed = Array.from(this.companies.values())
              .filter((company) => !company.deleted && company.indexed && company.domain === domain)
              .map((company) => ({ entityId: company.id }))
            const companies = memo ? [{ entityId: memo }, ...committed.filter((entry) => entry.entityId !== memo)] : committed
            return {
              key: candidate.key,
              state: existingPeople.length ? 'existing' : 'new',
              existingPeople,
              company: companies.length ? { type: 'existing', domain, companies } : { type: 'new', domain },
            }
          }),
          rememberPerson: (email, entityId) => {
            personMemo.set(email.toLowerCase(), entityId)
          },
          rememberCompany: (domain, entityId) => {
            companyMemo.set(domain.toLowerCase(), entityId)
          },
        }
        return session
      },
      filterLivePersonIds: async (ids) => ids.filter((id) => {
        const person = this.people.get(id)
        return person !== undefined && !person.deleted
      }),
      describePeople: async (ids) => ids
        .map((id) => this.people.get(id))
        .filter((person): person is FakePerson => person !== undefined && !person.deleted)
        .map((person) => ({ entityId: person.id, source: person.source, createdAt: new Date(person.createdAt).toISOString() })),
      filterLiveCompanyIds: async (ids) => ids.filter((id) => {
        const company = this.companies.get(id)
        return company !== undefined && !company.deleted
      }),
    }
  }
}

export type RecordedCommand = { commandId: string; options: CommandExecutionOptions<unknown> }

export class FakeCommandBus {
  readonly calls: RecordedCommand[] = []
  handlers = new Map<string, (options: CommandExecutionOptions<unknown>) => Promise<unknown>>()

  constructor(private readonly crm: FakeCrm) {}

  readonly execute = async (commandId: string, options: CommandExecutionOptions<unknown>): Promise<{ result: unknown }> => {
    this.calls.push({ commandId, options })
    const override = this.handlers.get(commandId)
    if (override) return { result: await override(options) }
    const input = options.input as Record<string, unknown>
    if (commandId === 'customers.people.create') {
      const person = this.crm.addPerson({
        email: typeof input.primaryEmail === 'string' ? input.primaryEmail.toLowerCase() : null,
        source: typeof input.source === 'string' ? input.source : null,
      })
      return { result: { entityId: person.id, personId: `profile-${person.id}` } }
    }
    if (commandId === 'customers.companies.create') {
      const company = this.crm.addCompany({ domain: String(input.domain), indexed: this.crm.indexCreatedCompanies })
      return { result: { entityId: company.id, companyId: `profile-${company.id}` } }
    }
    throw new Error(`[internal] unexpected command ${commandId}`)
  }

  inputs(commandId: string): Array<Record<string, unknown>> {
    return this.calls
      .filter((call) => call.commandId === commandId)
      .map((call) => call.options.input as Record<string, unknown>)
  }
}

export function graphContact(
  id: string,
  options: { givenName?: string | null; surname?: string | null; emails?: string[]; companyName?: string | null } = {},
): GraphContact {
  const givenName = options.givenName === undefined ? 'Jan' : options.givenName
  const surname = options.surname === undefined ? 'Kowalski' : options.surname
  return {
    id,
    displayName: [givenName, surname].filter(Boolean).join(' ') || null,
    givenName,
    surname,
    emailAddresses: (options.emails ?? []).map((address) => ({ address, name: null })),
    companyName: options.companyName ?? null,
    jobTitle: null,
    department: null,
    mobilePhone: null,
    businessPhones: [],
    categories: [],
    parentFolderId: null,
  }
}

export class FakeGraph {
  readonly contacts = new Map<string, GraphContact>()
  readonly reads: string[] = []
  onRead: ((contactId: string) => Promise<void>) | null = null
  failures = new Map<string, unknown>()

  add(contact: GraphContact): void {
    this.contacts.set(contact.id, contact)
  }

  client(): GraphContactsClient {
    return {
      listContacts: async () => ({ contacts: [], hasMoreFromGraph: false }),
      getContact: async (contactId) => {
        this.reads.push(contactId)
        if (this.onRead) await this.onRead(contactId)
        const failure = this.failures.get(contactId)
        if (failure) throw failure
        return this.contacts.get(contactId) ?? null
      },
      listContactFolders: async () => [],
    }
  }
}

export function createProgress(): ContactsImportProgressPort & {
  cancelled: boolean
  mocks: Record<string, jest.Mock>
} {
  const job = { id: JOB_ID, status: 'running' } as unknown as ProgressJob
  const mocks = {
    startJob: jest.fn(async () => job),
    updateProgress: jest.fn(async () => job),
    incrementProgress: jest.fn(async () => job),
    completeJob: jest.fn(async () => job),
    failJob: jest.fn(async () => job),
    markCancelled: jest.fn(async () => job),
    getJob: jest.fn(async () => job),
    touchJobHeartbeat: jest.fn(async () => undefined),
    isCancellationRequested: jest.fn(async () => false),
  }
  const progress = {
    ...mocks,
    cancelled: false,
    mocks,
  }
  mocks.isCancellationRequested.mockImplementation(async () => progress.cancelled)
  return progress
}

export type RbacGrant = { features: string[]; organizations: string[] | null }

export function createRbac(grants: Map<string, RbacGrant>) {
  return {
    userHasAllFeaturesWithEntityManager: jest.fn(async (
      _em: EntityManager,
      userId: string,
      required: string[],
      scope: { tenantId: string | null; organizationId: string | null },
    ) => {
      const grant = grants.get(userId)
      if (!grant) return false
      if (grant.organizations !== null && (!scope.organizationId || !grant.organizations.includes(scope.organizationId))) {
        return false
      }
      return hasAllFeatures(required, grant.features)
    }),
  }
}

export type Harness = {
  clock: FakeClock
  store: FakeStore
  crm: FakeCrm
  bus: FakeCommandBus
  graph: FakeGraph
  progress: ReturnType<typeof createProgress>
  rbac: ReturnType<typeof createRbac>
  grants: Map<string, RbacGrant>
  importers: Map<string, ContactsImportImporter>
  access: ContactsImportAccess | (() => Promise<ContactsImportAccess>)
  accessCalls: string[]
  itemCheck: jest.Mock<Promise<ContactsImportItemAccessCheck>, []>
  reconcile: jest.Mock
  keepaliveTicks: Array<() => Promise<void>>
  keepaliveStopped: number
  retention: jest.Mock
  enqueueRecheck: jest.Mock
  hasCommand: jest.Mock
  em: EntityManager
  container: AwilixContainer
  deps(overrides?: Partial<ContactsImportRunnerDeps>): ContactsImportRunnerDeps
  tick(): Promise<void>
}

export function createHarness(): Harness {
  const clock = new FakeClock()
  const store = new FakeStore(clock)
  const crm = new FakeCrm(clock)
  const bus = new FakeCommandBus(crm)
  const graph = new FakeGraph()
  const progress = createProgress()
  const grants = new Map<string, RbacGrant>([
    [USER_ID, { features: ['channel_ms365.contacts.import', 'customers.people.manage', 'customers.companies.manage'], organizations: null }],
    [OTHER_USER_ID, { features: ['channel_ms365.contacts.import', 'customers.people.manage', 'customers.companies.manage'], organizations: null }],
  ])
  const rbac = createRbac(grants)
  const importers = new Map<string, ContactsImportImporter>([
    [USER_ID, { tenantId: TENANT_ID, deletedAt: null }],
    [OTHER_USER_ID, { tenantId: TENANT_ID, deletedAt: null }],
  ])
  const em = { fork: () => em } as unknown as EntityManager
  const container = { resolve: () => undefined } as unknown as AwilixContainer
  let attempt = 0
  const harness: Harness = {
    clock,
    store,
    crm,
    bus,
    graph,
    progress,
    rbac,
    grants,
    importers,
    access: {
      ok: true,
      channelId: CHANNEL_ID,
      mailboxEmails: ['me@own.example'],
      withClient: (operation) => operation(graph.client()),
      prepareItem: () => harness.itemCheck(),
    },
    accessCalls: [],
    itemCheck: jest.fn(async (): Promise<ContactsImportItemAccessCheck> => ({ ok: true })),
    reconcile: jest.fn(async (_em: EntityManager, input: { candidate: { id: string } }) => {
      const row = store.rows.get(input.candidate.id)
      if (!row || !store.isDead(row)) return null
      const status = row.cancelRequestedAt ? 'cancelled' : 'failed'
      row.status = status
      row.errorCode = status === 'failed' ? 'abandoned' : null
      row.requestItems = null
      row.attemptId = null
      return status
    }),
    keepaliveTicks: [],
    keepaliveStopped: 0,
    retention: jest.fn(async () => undefined),
    enqueueRecheck: jest.fn(async () => 'recheck-job'),
    hasCommand: jest.fn(() => true),
    em,
    container,
    deps(overrides = {}) {
      return {
        em,
        commandContainer: container,
        progressService: progress,
        commandBus: bus,
        rbacService: rbac,
        matchService: crm.service(),
        credentialsService: null,
        store: store.port(),
        resolveAccess: async (scope) => {
          harness.accessCalls.push(scope.userId)
          return typeof harness.access === 'function' ? harness.access() : harness.access
        },
        findImporter: async (_em, scope) => importers.get(scope.userId) ?? null,
        runRetention: harness.retention,
        reconcileImport: harness.reconcile,
        enqueueRecheck: harness.enqueueRecheck,
        hasCommand: harness.hasCommand,
        startKeepalive: (tick) => {
          harness.keepaliveTicks.push(tick)
          return () => {
            harness.keepaliveStopped += 1
          }
        },
        createAttemptId: () => {
          attempt += 1
          return `attempt-${attempt}`
        },
        ...overrides,
      }
    },
    async tick() {
      const current = harness.keepaliveTicks[harness.keepaliveTicks.length - 1]
      if (current) await current()
    },
  }
  return harness
}

export function payload(overrides: { importId?: string; userId?: string; recheck?: true } = {}) {
  return {
    importId: overrides.importId ?? IMPORT_ID,
    scope: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, userId: overrides.userId ?? USER_ID },
    ...(overrides.recheck ? { recheck: true as const } : {}),
  }
}
