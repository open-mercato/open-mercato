/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import { NextRequest } from 'next/server'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import '../commands/submission'
import { PATCH as publicSave } from '../api/public/submissions/[id]/route'
import { POST as publicSubmit } from '../api/public/submissions/[id]/submit/route'
import {
  Form,
  FormDistribution,
  FormInvitation,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
  FormVersion,
} from '../data/entities'
import { defaultFieldTypeRegistry } from '../schema/field-type-registry'
import { DistributionService } from '../services/distribution-service'
import { DevDeterministicKmsAdapter, FormsEncryptionService } from '../services/encryption-service'
import { FormVersionCompiler } from '../services/form-version-compiler'
import { RolePolicyService } from '../services/role-policy-service'
import { SubmissionService } from '../services/submission-service'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const FORM_KEY = 'limited_survey'

type Row = Record<string, unknown> & { id: string }

function cloneValue<T>(value: T): T {
  if (value instanceof Date) return new Date(value.getTime()) as T
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T
  if (value && typeof value === 'object') {
    const copy: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = cloneValue(entry)
    }
    return copy as T
  }
  return value
}

function matchRow(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (value === null) {
      if (row[key] !== null && row[key] !== undefined) return false
      continue
    }
    if (row[key] !== value) return false
  }
  return true
}

/**
 * Rollback-capable in-memory EntityManager for testing cross-entity transaction
 * atomicity between SubmissionService.submit and DistributionService.reserveResponseSlot.
 */
class TransactionalFakeEntityManager {
  tables: Map<string, Row[]>
  transactionalCalls = 0
  flushCountInActiveTx = 0
  failFlushOnCallInTx: number | null = null
  recordedLockModes: Array<{ entity: string; lockMode: unknown; refresh?: boolean }> = []
  recordedTransactionalOptions: Array<Record<string, unknown> | undefined> = []
  private readonly parent: TransactionalFakeEntityManager | null

  constructor(
    tables?: Map<string, Row[]>,
    parent: TransactionalFakeEntityManager | null = null,
  ) {
    this.tables = tables ?? new Map<string, Row[]>()
    this.parent = parent
  }

  private snapshotTables(): Map<string, Row[]> {
    const snap = new Map<string, Row[]>()
    for (const [table, rows] of this.tables.entries()) {
      snap.set(table, rows.map((row) => cloneValue(row)))
    }
    return snap
  }

  create<T>(entity: { name: string }, data: Record<string, unknown>): T {
    const id = (data.id as string | undefined) ?? randomUUID()
    const row = { id, ...data, __entity: entity.name } as Row
    return row as unknown as T
  }

  persist(row: Row | Row[]): void {
    const rows = Array.isArray(row) ? row : [row]
    for (const entry of rows) {
      const table = this.tableForRow(entry)
      const list = this.tables.get(table) ?? []
      const idx = list.findIndex((existing) => existing.id === entry.id)
      if (idx >= 0) list[idx] = entry
      else list.push(entry)
      this.tables.set(table, list)
    }
  }

  async flush(): Promise<void> {
    const root = this.parent ?? this
    if (this.parent) {
      root.flushCountInActiveTx += 1
      if (root.failFlushOnCallInTx !== null && root.flushCountInActiveTx === root.failFlushOnCallInTx) {
        throw new Error('simulated flush failure')
      }
    }
  }

  async findOne<T>(
    entity: { name: string },
    where: Record<string, unknown>,
    opts?: { lockMode?: unknown; refresh?: boolean },
  ): Promise<T | null> {
    if (opts?.lockMode !== undefined) {
      const root = this.parent ?? this
      root.recordedLockModes.push({ entity: entity.name, lockMode: opts.lockMode, refresh: opts.refresh })
    }
    const table = this.entityToTable(entity.name)
    const list = this.tables.get(table) ?? []
    const found = list.find((row) => matchRow(row, where))
    return (found as unknown as T) ?? null
  }

  async find<T>(entity: { name: string }, where: Record<string, unknown>): Promise<T[]> {
    const table = this.entityToTable(entity.name)
    const list = this.tables.get(table) ?? []
    return list.filter((row) => matchRow(row, where)) as unknown as T[]
  }

  async transactional<T>(
    callback: (trx: TransactionalFakeEntityManager) => Promise<T>,
    options?: Record<string, unknown>,
  ): Promise<T> {
    const root = this.parent ?? this
    root.transactionalCalls += 1
    root.recordedTransactionalOptions.push(options)
    root.flushCountInActiveTx = 0
    const workingTables = this.snapshotTables()
    const trx = new TransactionalFakeEntityManager(workingTables, root)
    const result = await callback(trx)
    // Commit only if callback completed without throwing.
    this.tables = trx.tables
    return result
  }

  private tableForRow(row: Row): string {
    if (typeof row.__entity === 'string') return this.entityToTable(row.__entity)
    if ('keyVersion' in row && 'wrappedDek' in row) return 'forms_encryption_key'
    if ('responseCount' in row) return 'forms_distribution'
    if ('distributionId' in row && 'sendCount' in row) return 'forms_invitation'
    if ('subjectType' in row && 'subjectId' in row) return 'forms_form_submission'
    if ('userId' in row && 'role' in row && 'submissionId' in row) return 'forms_form_submission_actor'
    if ('revisionNumber' in row) return 'forms_form_submission_revision'
    if ('versionNumber' in row && 'schema' in row) return 'forms_form_version'
    if ('key' in row && 'defaultLocale' in row) return 'forms_form'
    return 'unknown'
  }

  private entityToTable(name: string): string {
    switch (name) {
      case 'Form': return 'forms_form'
      case 'FormVersion': return 'forms_form_version'
      case 'FormSubmission': return 'forms_form_submission'
      case 'FormSubmissionActor': return 'forms_form_submission_actor'
      case 'FormSubmissionRevision': return 'forms_form_submission_revision'
      case 'FormsEncryptionKey': return 'forms_encryption_key'
      case 'FormDistribution': return 'forms_distribution'
      case 'FormInvitation': return 'forms_invitation'
      default: return 'unknown'
    }
  }
}

let activeEm: TransactionalFakeEntityManager
let activeSubmissionService: SubmissionService
let activeDistributionService: DistributionService
let activePrincipal: {
  source: 'token' | 'customer'
  principal: string
  role: string | null
  organizationId: string
  tenantId: string
  submissionId: string
} | null = null
const mockCommandBus = new CommandBus()
const mockActionLog = jest.fn()
const mockOperationStore = { get: jest.fn(), set: jest.fn() }
const emittedSubmissionEvents: Array<{ eventId: string; payload: unknown }> = []
const emittedDistributionEvents: Array<{ eventId: string; payload: unknown }> = []

jest.mock('../lib/runtime-principal', () => ({
  resolveRuntimePrincipal: async () => activePrincipal,
}))
jest.mock('../api/public/rate-limit', () => ({
  buildPublicRateLimitKey: jest.fn(),
  enforcePublicRateLimit: async () => null,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    const services = new Map<string, () => unknown>([
      ['em', () => activeEm],
      ['commandBus', () => mockCommandBus],
      ['commandOperationStore', () => mockOperationStore],
      ['actionLogService', () => ({ log: mockActionLog })],
      ['formsSubmissionService', () => activeSubmissionService],
      ['formsDistributionService', () => activeDistributionService],
    ])
    return {
      hasRegistration: (name: string) => services.has(name),
      resolve: (name: string) => services.get(name)?.(),
    }
  },
}))

function buildSubmitRequest(baseRevisionId: string): NextRequest {
  return new NextRequest('https://example.test/api/forms/public/submissions/sub/submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ base_revision_id: baseRevisionId }),
  })
}

async function createFixture(maxResponses: number | null) {
  emittedSubmissionEvents.length = 0
  emittedDistributionEvents.length = 0
  activeEm = new TransactionalFakeEntityManager()
  const now = new Date('2026-12-26T12:00:00Z')
  const compiler = new FormVersionCompiler({ registry: defaultFieldTypeRegistry })
  const encryption = new FormsEncryptionService({
    emFactory: () => activeEm as never,
    kmsAdapter: new DevDeterministicKmsAdapter('test-kms'),
  })
  const rolePolicy = new RolePolicyService()

  activeSubmissionService = new SubmissionService({
    emFactory: () => activeEm as never,
    formVersionCompiler: compiler,
    encryptionService: encryption,
    rolePolicyService: rolePolicy,
    emitEvent: (eventId, payload) => {
      emittedSubmissionEvents.push({ eventId, payload })
    },
    now: () => now,
    autosaveIntervalMs: 0,
  })
  activeDistributionService = new DistributionService({
    emFactory: () => activeEm as never,
    submissionService: activeSubmissionService,
    emitEvent: (eventId, payload) => {
      emittedDistributionEvents.push({ eventId, payload })
    },
    now: () => now,
  })

  const formId = randomUUID()
  const versionId = randomUUID()
  const distributionId = randomUUID()

  const form = activeEm.create<Form>(Form, {
    id: formId,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    key: FORM_KEY,
    name: 'Limited Survey',
    status: 'active',
    defaultLocale: 'en',
    supportedLocales: ['en'],
    currentPublishedVersionId: versionId,
    createdAt: now,
    updatedAt: now,
  })
  const version = activeEm.create<FormVersion>(FormVersion, {
    id: versionId,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    formId,
    versionNumber: 1,
    status: 'published',
    roles: ['admin', 'participant'],
    schema: {
      type: 'object',
      'x-om-roles': ['admin', 'participant'],
      'x-om-default-actor-role': 'participant',
      properties: {
        full_name: {
          type: 'string',
          'x-om-type': 'text',
          'x-om-editable-by': ['participant'],
          'x-om-visible-to': ['admin', 'participant'],
        },
      },
      additionalProperties: false,
    },
    uiSchema: {},
    createdAt: now,
    updatedAt: now,
  })
  const distribution = activeEm.create<FormDistribution>(FormDistribution, {
    id: distributionId,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    formId,
    mode: 'open',
    status: 'active',
    publicSlug: 'limited-survey-slug',
    defaultLocale: 'en',
    maxResponses,
    responseCount: 0,
    requireCustomerAuth: false,
    allowMultipleSubmissions: true,
    createdAt: now,
    updatedAt: now,
  })
  activeEm.persist([form as unknown as Row, version as unknown as Row, distribution as unknown as Row])

  const startVisitor = async () => {
    const currentDist = await activeEm.findOne<FormDistribution>(FormDistribution, {
      id: distributionId,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
    })
    return activeDistributionService.beginAnonymous({
      distribution: currentDist as FormDistribution,
    })
  }

  const readDistribution = async () =>
    activeEm.findOne<FormDistribution>(FormDistribution, {
      id: distributionId,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
    })

  const readSubmission = async (submissionId: string) =>
    activeEm.findOne<FormSubmission>(FormSubmission, {
      id: submissionId,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
    })

  const readInvitation = async (invitationId: string) =>
    activeEm.findOne<FormInvitation>(FormInvitation, {
      id: invitationId,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
    })

  return {
    distributionId,
    startVisitor,
    readDistribution,
    readSubmission,
    readInvitation,
  }
}

const originalTokenSecret = process.env.FORMS_DISTRIBUTION_TOKEN_SECRET

beforeAll(() => {
  process.env.FORMS_DISTRIBUTION_TOKEN_SECRET = 'test-distribution-token-secret-13995'
})

afterAll(() => {
  if (originalTokenSecret === undefined) delete process.env.FORMS_DISTRIBUTION_TOKEN_SECRET
  else process.env.FORMS_DISTRIBUTION_TOKEN_SECRET = originalTokenSecret
})

beforeEach(() => {
  jest.clearAllMocks()
  activePrincipal = null
})

describe('public submission submit re-checks its invitation', () => {
  async function submitAs(changes: Partial<FormInvitation>, submissionStatus: FormSubmission['status'] = 'draft') {
    const fixture = await createFixture(3)
    const visitor = await fixture.startVisitor()
    const submissionId = visitor.view.submission.id
    activePrincipal = {
      source: 'token', principal: visitor.invitation.id, role: 'participant',
      organizationId: ORG_ID, tenantId: TENANT_ID, submissionId,
    }
    Object.assign((await fixture.readInvitation(visitor.invitation.id)) as FormInvitation, changes)
    Object.assign((await fixture.readSubmission(submissionId)) as FormSubmission, { status: submissionStatus })
    const response = await publicSubmit(buildSubmitRequest(visitor.view.revision.id), { params: { id: submissionId } })
    return { fixture, response, submissionId }
  }

  it.each([
    ['revoked', { status: 'revoked' as const }, 410],
    ['expired', { expiresAt: new Date('2026-12-26T12:00:00Z') }, 410],
    ['linked to another submission', { submissionId: randomUUID() }, 404],
  ])('refuses the response when the invitation is %s', async (_state, changes, status) => {
    const { fixture, response, submissionId } = await submitAs(changes)

    expect(response.status).toBe(status)
    expect((await fixture.readSubmission(submissionId))?.status).toBe('draft')
    expect((await fixture.readDistribution())?.responseCount).toBe(0)
  })

  it('accepts the same response again after staff reopened it', async () => {
    const { response } = await submitAs({ status: 'submitted' }, 'reopened')
    expect(response.status).toBe(200)
  })

  it('locks the submission, then the invitation, then the distribution', async () => {
    await submitAs({})
    const locked = activeEm.recordedLockModes.map((entry) => entry.entity)
    expect(locked.slice(locked.indexOf('FormSubmission'), locked.indexOf('FormSubmission') + 3))
      .toEqual(['FormSubmission', 'FormInvitation', 'FormDistribution'])
  })
})

describe('public submission autosave re-checks its invitation', () => {
  async function saveAs(changes: Partial<FormInvitation>) {
    const fixture = await createFixture(3)
    const visitor = await fixture.startVisitor()
    const submissionId = visitor.view.submission.id
    activePrincipal = {
      source: 'token', principal: visitor.invitation.id, role: 'participant',
      organizationId: ORG_ID, tenantId: TENANT_ID, submissionId,
    }
    Object.assign((await fixture.readInvitation(visitor.invitation.id)) as FormInvitation, changes)
    activeEm.recordedLockModes = []
    const response = await publicSave(new NextRequest('https://example.test/api/forms/public/submissions/sub', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ base_revision_id: visitor.view.revision.id, patch: { full_name: 'Jan Kowalski' } }),
    }), { params: { id: submissionId } })
    const revisions = await activeEm.find<FormSubmissionRevision>(FormSubmissionRevision, { submissionId })
    return { response, revisions }
  }

  it.each([
    ['revoked', { status: 'revoked' as const }, 410],
    ['expired', { expiresAt: new Date('2026-12-26T12:00:00Z') }, 410],
    ['linked to another submission', { submissionId: randomUUID() }, 404],
  ])('stores no revision when the invitation is %s', async (_state, changes, status) => {
    const { response, revisions } = await saveAs(changes)

    expect(response.status).toBe(status)
    expect(revisions).toHaveLength(1)
    expect(emittedSubmissionEvents.map((event) => event.eventId)).not.toContain('forms.submission.revision_appended')
  })

  it('stores a revision for a live invitation and locks the submission before the invitation', async () => {
    const { response, revisions } = await saveAs({})

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ access_token: expect.any(String) })
    expect(revisions).toHaveLength(2)
    expect(activeEm.recordedLockModes.map((entry) => entry.entity)).toEqual(['FormSubmission', 'FormInvitation'])
  })
})

describe('public submission submit response-limit atomicity (#13995)', () => {
  it('does not consume response slots on repeated wrong base_revision_id (409), allowing an honest visitor to submit', async () => {
    const fixture = await createFixture(3)
    const attacker = await fixture.startVisitor()
    const honest = await fixture.startVisitor()

    activePrincipal = {
      source: 'token',
      principal: attacker.invitation.id,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: attacker.view.submission.id,
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await publicSubmit(buildSubmitRequest(randomUUID()), {
        params: { id: attacker.view.submission.id },
      })
      expect(res.status).toBe(409)
      await expect(res.json()).resolves.toMatchObject({ error: 'STALE_BASE' })
    }

    expect((await fixture.readDistribution())?.responseCount).toBe(0)
    expect((await fixture.readSubmission(attacker.view.submission.id))?.status).toBe('draft')

    activePrincipal = {
      source: 'token',
      principal: honest.invitation.id,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: honest.view.submission.id,
    }
    const honestRes = await publicSubmit(buildSubmitRequest(honest.view.revision.id), {
      params: { id: honest.view.submission.id },
    })
    expect(honestRes.status).toBe(200)
    expect((await fixture.readDistribution())?.responseCount).toBe(1)
    expect((await fixture.readSubmission(honest.view.submission.id))?.status).toBe('submitted')
    expect((await fixture.readInvitation(honest.invitation.id))?.status).toBe('submitted')
  })

  it('does not consume a response slot on repeated submit of an already-submitted submission (422)', async () => {
    const fixture = await createFixture(3)
    const visitor1 = await fixture.startVisitor()
    const visitor2 = await fixture.startVisitor()

    activePrincipal = {
      source: 'token',
      principal: visitor1.invitation.id,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: visitor1.view.submission.id,
    }

    const first = await publicSubmit(buildSubmitRequest(visitor1.view.revision.id), {
      params: { id: visitor1.view.submission.id },
    })
    expect(first.status).toBe(200)
    expect((await fixture.readDistribution())?.responseCount).toBe(1)

    for (let repeat = 0; repeat < 3; repeat += 1) {
      const dup = await publicSubmit(buildSubmitRequest(visitor1.view.revision.id), {
        params: { id: visitor1.view.submission.id },
      })
      expect(dup.status).toBe(422)
      await expect(dup.json()).resolves.toMatchObject({ error: 'INVALID_STATUS' })
    }

    expect((await fixture.readDistribution())?.responseCount).toBe(1)

    activePrincipal = {
      source: 'token',
      principal: visitor2.invitation.id,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: visitor2.view.submission.id,
    }
    const second = await publicSubmit(buildSubmitRequest(visitor2.view.revision.id), {
      params: { id: visitor2.view.submission.id },
    })
    expect(second.status).toBe(200)
    expect((await fixture.readDistribution())?.responseCount).toBe(2)
  })

  it('returns 410 GONE when capped without mutating the submission or emitting submitted events', async () => {
    const fixture = await createFixture(1)
    const visitor1 = await fixture.startVisitor()
    const visitor2 = await fixture.startVisitor()

    activePrincipal = {
      source: 'token',
      principal: visitor1.invitation.id,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: visitor1.view.submission.id,
    }
    const first = await publicSubmit(buildSubmitRequest(visitor1.view.revision.id), {
      params: { id: visitor1.view.submission.id },
    })
    expect(first.status).toBe(200)
    expect((await fixture.readDistribution())?.responseCount).toBe(1)

    activePrincipal = {
      source: 'token',
      principal: visitor2.invitation.id,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: visitor2.view.submission.id,
    }
    const second = await publicSubmit(buildSubmitRequest(visitor2.view.revision.id), {
      params: { id: visitor2.view.submission.id },
    })
    expect(second.status).toBe(410)
    await expect(second.json()).resolves.toMatchObject({ error: 'GONE' })
    expect((await fixture.readDistribution())?.responseCount).toBe(1)
    const rejectedSub = await fixture.readSubmission(visitor2.view.submission.id)
    expect(rejectedSub?.status).toBe('draft')
    expect(rejectedSub?.submittedBy ?? null).toBeNull()
    expect((await fixture.readInvitation(visitor2.invitation.id))?.status).toBe('started')
    expect(emittedSubmissionEvents.filter((event) => event.eventId === 'forms.submission.submitted')).toHaveLength(1)
  })

  it('rolls back responseCount when the shared submit transaction fails on flush', async () => {
    const fixture = await createFixture(3)
    const visitor = await fixture.startVisitor()

    activePrincipal = {
      source: 'token',
      principal: visitor.invitation.id,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: visitor.view.submission.id,
    }

    // Flush 1 is inside reserveResponseSlot; flush 2 is the submission update flush.
    activeEm.failFlushOnCallInTx = 2
    const res = await publicSubmit(buildSubmitRequest(visitor.view.revision.id), {
      params: { id: visitor.view.submission.id },
    })
    expect(res.status).toBe(500)
    expect((await fixture.readDistribution())?.responseCount).toBe(0)
    expect((await fixture.readSubmission(visitor.view.submission.id))?.status).toBe('draft')
    expect(emittedSubmissionEvents.filter((event) => event.eventId === 'forms.submission.submitted')).toHaveLength(0)
  })

  it('reuses a caller transaction in reserveResponseSlot without opening a nested transaction', async () => {
    const fixture = await createFixture(2)
    activeEm.transactionalCalls = 0
    activeEm.recordedLockModes = []
    activeEm.recordedTransactionalOptions = []

    await activeEm.transactional(async (trx) => {
      await activeDistributionService.reserveResponseSlot(
        { distributionId: fixture.distributionId, organizationId: ORG_ID, tenantId: TENANT_ID },
        trx as never,
      )
    })

    expect(activeEm.transactionalCalls).toBe(1)
    expect(activeEm.recordedLockModes).toContainEqual({
      entity: 'FormDistribution',
      lockMode: LockMode.PESSIMISTIC_WRITE,
      refresh: true,
    })
    expect((await fixture.readDistribution())?.responseCount).toBe(1)

    // Backward-compatible standalone call still opens its own isolated transaction.
    await activeDistributionService.reserveResponseSlot({
      distributionId: fixture.distributionId,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(activeEm.transactionalCalls).toBe(2)
    expect(activeEm.recordedTransactionalOptions[1]).toEqual({ clear: true })
    expect((await fixture.readDistribution())?.responseCount).toBe(2)
  })

  it('does not reserve a response slot for customer-session submits', async () => {
    const fixture = await createFixture(1)
    const customerId = randomUUID()
    const started = await activeSubmissionService.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'customer',
      subjectId: customerId,
      startedBy: customerId,
    })

    const reserveSpy = jest.spyOn(activeDistributionService, 'reserveResponseSlot')
    activePrincipal = {
      source: 'customer',
      principal: customerId,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: started.submission.id,
    }

    const res = await publicSubmit(buildSubmitRequest(started.revision.id), {
      params: { id: started.submission.id },
    })
    expect(res.status).toBe(200)
    expect(reserveSpy).not.toHaveBeenCalled()
    expect((await fixture.readDistribution())?.responseCount).toBe(0)
  })
})
