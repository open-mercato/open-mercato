/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import '../commands/submission'
import { POST as portalStart } from '../api/form-submissions/route'
import { POST as portalSubmit } from '../api/form-submissions/[id]/submit/route'
import { POST as publicSubmit } from '../api/public/submissions/[id]/submit/route'
import {
  Form,
  FormDistribution,
  FormSubmission,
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
const CUSTOMER_A_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_B_ID = '44444444-4444-4444-8444-444444444444'
const FORM_KEY = 'signin_limited_form'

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
    if (value && typeof value === 'object' && !Array.isArray(value) && '$in' in value) {
      const allowed = (value as { $in: unknown[] }).$in
      if (!allowed.includes(row[key])) return false
      continue
    }
    if (row[key] !== value) return false
  }
  return true
}

class TransactionalFakeEntityManager {
  tables: Map<string, Row[]>
  private readonly parent: TransactionalFakeEntityManager | null

  constructor(tables?: Map<string, Row[]>, parent: TransactionalFakeEntityManager | null = null) {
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
    void this.parent
  }

  async findOne<T>(entity: { name: string }, where: Record<string, unknown>): Promise<T | null> {
    const table = this.entityToTable(entity.name)
    const list = this.tables.get(table) ?? []
    const found = list.find((row) => matchRow(row, where))
    return (found as unknown as T) ?? null
  }

  async find<T>(
    entity: { name: string },
    where: Record<string, unknown>,
    opts?: { orderBy?: Record<string, 'ASC' | 'DESC'> },
  ): Promise<T[]> {
    const table = this.entityToTable(entity.name)
    const list = (this.tables.get(table) ?? []).filter((row) => matchRow(row, where))
    if (opts?.orderBy) {
      const entries = Object.entries(opts.orderBy)
      list.sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = a[field]
          const bv = b[field]
          const an = av instanceof Date ? av.getTime() : String(av ?? '')
          const bn = bv instanceof Date ? bv.getTime() : String(bv ?? '')
          if (an < bn) return dir === 'ASC' ? -1 : 1
          if (an > bn) return dir === 'ASC' ? 1 : -1
        }
        return 0
      })
    }
    return list as unknown as T[]
  }

  async transactional<T>(callback: (trx: TransactionalFakeEntityManager) => Promise<T>): Promise<T> {
    const root = this.parent ?? this
    const trx = new TransactionalFakeEntityManager(this.snapshotTables(), root)
    const result = await callback(trx)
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
let activeCustomerAuth: {
  sub: string
  tenantId: string
  orgId: string
  email: string
  displayName: string
} | null = null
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

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: async () => activeCustomerAuth,
}))
jest.mock('../lib/runtime-principal', () => ({
  resolveRuntimePrincipal: async () => activePrincipal,
}))
jest.mock('../api/public/rate-limit', () => ({
  buildPublicRateLimitKey: jest.fn(),
  enforcePublicRateLimit: async () => null,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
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
      ['formsPrefillResolver', () => ({ resolve: async () => ({}) })],
    ])
    return {
      hasRegistration: (name: string) => services.has(name),
      resolve: (name: string) => services.get(name)?.(),
    }
  },
}))

const NOW = new Date('2026-12-29T12:00:00Z')

function setCustomer(customerId: string) {
  activeCustomerAuth = {
    sub: customerId,
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    email: `${customerId}@test.local`,
    displayName: 'Customer',
  }
}

function buildStartRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('https://example.test/api/forms/form-submissions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function buildSubmitRequest(url: string, baseRevisionId: string, submitMetadata?: Record<string, unknown>): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      base_revision_id: baseRevisionId,
      ...(submitMetadata ? { submit_metadata: submitMetadata } : {}),
    }),
  })
}

async function setupHarness(distributions: Array<Partial<FormDistribution>> = []) {
  activeEm = new TransactionalFakeEntityManager()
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
    emitEvent: () => {},
    now: () => NOW,
    autosaveIntervalMs: 0,
  })
  activeDistributionService = new DistributionService({
    emFactory: () => activeEm as never,
    submissionService: activeSubmissionService,
    emitEvent: () => {},
    now: () => NOW,
  })

  const formId = randomUUID()
  const versionId = randomUUID()
  const form = activeEm.create<Form>(Form, {
    id: formId,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    key: FORM_KEY,
    name: 'Sign-In Limited Form',
    status: 'active',
    defaultLocale: 'en',
    supportedLocales: ['en'],
    currentPublishedVersionId: versionId,
    createdAt: NOW,
    updatedAt: NOW,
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
    createdAt: NOW,
    updatedAt: NOW,
  })
  activeEm.persist([form as unknown as Row, version as unknown as Row])

  const createdDistributions: FormDistribution[] = []
  for (let idx = 0; idx < distributions.length; idx += 1) {
    const spec = distributions[idx]
    const dist = activeEm.create<FormDistribution>(FormDistribution, {
      id: spec.id ?? randomUUID(),
      organizationId: spec.organizationId ?? ORG_ID,
      tenantId: spec.tenantId ?? TENANT_ID,
      formId: spec.formId ?? formId,
      mode: spec.mode ?? 'open',
      status: spec.status ?? 'active',
      publicSlug: spec.publicSlug ?? `signin-slug-${idx + 1}`,
      defaultLocale: 'en',
      requireCustomerAuth: spec.requireCustomerAuth ?? true,
      allowMultipleSubmissions: spec.allowMultipleSubmissions ?? false,
      maxResponses: spec.maxResponses ?? null,
      responseCount: spec.responseCount ?? 0,
      opensAt: spec.opensAt ?? null,
      closesAt: spec.closesAt ?? null,
      redirectUrl: spec.redirectUrl ?? null,
      createdAt: spec.createdAt ?? new Date(NOW.getTime() + idx * 1000),
      updatedAt: NOW,
    })
    activeEm.persist(dist as unknown as Row)
    createdDistributions.push(dist)
  }

  return {
    formId,
    versionId,
    distributions: createdDistributions,
    readDistribution: (id: string) =>
      activeEm.findOne<FormDistribution>(FormDistribution, {
        id,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
      }),
    readSubmission: (id: string) =>
      activeEm.findOne<FormSubmission>(FormSubmission, {
        id,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
      }),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  setCustomer(CUSTOMER_A_ID)
  activePrincipal = null
})

describe('portal sign-in link limits (#14657)', () => {
  it('returns 410 GONE on portal start when the sign-in link is closed by closesAt or status', async () => {
    await setupHarness([
      { closesAt: new Date(NOW.getTime() - 60_000), status: 'active' },
    ])

    const res = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(res.status).toBe(410)
    await expect(res.json()).resolves.toMatchObject({ error: 'GONE' })
  })

  it('returns 410 GONE with details.status="paused" when the sign-in link is paused', async () => {
    await setupHarness([
      { status: 'paused' },
    ])

    const res = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(res.status).toBe(410)
    await expect(res.json()).resolves.toMatchObject({
      error: 'GONE',
      details: { status: 'paused' },
    })
  })

  it('returns 410 GONE when the sign-in link is not yet open', async () => {
    await setupHarness([
      { opensAt: new Date(NOW.getTime() + 60_000), status: 'active' },
    ])

    const res = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(res.status).toBe(410)
    await expect(res.json()).resolves.toMatchObject({ error: 'GONE' })
  })

  it('enforces maxResponses=1 on portal submit, increments responseCount atomically, and blocks pre-started drafts and later starts', async () => {
    const harness = await setupHarness([
      { maxResponses: 1, allowMultipleSubmissions: true },
    ])
    const distId = harness.distributions[0].id

    setCustomer(CUSTOMER_A_ID)
    const startA = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(startA.status).toBe(201)
    const bodyA = await startA.json()

    setCustomer(CUSTOMER_B_ID)
    const startB = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_B_ID,
    }))
    expect(startB.status).toBe(201)
    const bodyB = await startB.json()

    // Wrong base_revision_id must NOT consume the slot.
    setCustomer(CUSTOMER_A_ID)
    const badSubmit = await portalSubmit(
      buildSubmitRequest('https://example.test/api/forms/form-submissions/sub/submit', randomUUID()),
      { params: { id: bodyA.submission.id } },
    )
    expect(badSubmit.status).toBe(409)
    expect((await harness.readDistribution(distId))?.responseCount).toBe(0)

    // Customer A submits -> 200 and responseCount becomes 1.
    const submitA = await portalSubmit(
      buildSubmitRequest('https://example.test/api/forms/form-submissions/sub/submit', bodyA.revision.id),
      { params: { id: bodyA.submission.id } },
    )
    expect(submitA.status).toBe(200)
    expect((await harness.readDistribution(distId))?.responseCount).toBe(1)

    // Customer B's pre-started draft is refused at submit with 410 GONE and remains draft.
    setCustomer(CUSTOMER_B_ID)
    const submitB = await portalSubmit(
      buildSubmitRequest('https://example.test/api/forms/form-submissions/sub/submit', bodyB.revision.id),
      { params: { id: bodyB.submission.id } },
    )
    expect(submitB.status).toBe(410)
    await expect(submitB.json()).resolves.toMatchObject({ error: 'GONE' })
    expect((await harness.readDistribution(distId))?.responseCount).toBe(1)
    expect((await harness.readSubmission(bodyB.submission.id))?.status).toBe('draft')

    // A new start after the cap is reached returns 410 GONE.
    const startAfterCap = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_B_ID,
    }))
    expect(startAfterCap.status).toBe(410)
    await expect(startAfterCap.json()).resolves.toMatchObject({ error: 'GONE' })
  })

  it('enforces maxResponses and increments responseCount on customer-session /api/forms/public/submissions/:id/submit', async () => {
    const harness = await setupHarness([
      { maxResponses: 1, allowMultipleSubmissions: true, redirectUrl: 'https://example.test/thanks' },
    ])
    const distId = harness.distributions[0].id

    setCustomer(CUSTOMER_A_ID)
    const startA = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(startA.status).toBe(201)
    const bodyA = await startA.json()

    setCustomer(CUSTOMER_B_ID)
    const startB = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_B_ID,
    }))
    expect(startB.status).toBe(201)
    const bodyB = await startB.json()

    activePrincipal = {
      source: 'customer',
      principal: CUSTOMER_A_ID,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: bodyA.submission.id,
    }
    const submitA = await publicSubmit(
      buildSubmitRequest('https://example.test/api/forms/public/submissions/sub/submit', bodyA.revision.id),
      { params: { id: bodyA.submission.id } },
    )
    expect(submitA.status).toBe(200)
    await expect(submitA.json()).resolves.toMatchObject({ redirect_url: 'https://example.test/thanks' })
    expect((await harness.readDistribution(distId))?.responseCount).toBe(1)

    activePrincipal = {
      source: 'customer',
      principal: CUSTOMER_B_ID,
      role: 'participant',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: bodyB.submission.id,
    }
    const submitB = await publicSubmit(
      buildSubmitRequest('https://example.test/api/forms/public/submissions/sub/submit', bodyB.revision.id),
      { params: { id: bodyB.submission.id } },
    )
    expect(submitB.status).toBe(410)
    await expect(submitB.json()).resolves.toMatchObject({ error: 'GONE' })
    expect((await harness.readDistribution(distId))?.responseCount).toBe(1)
  })

  it('enforces allowMultipleSubmissions=false at both start and submit without consuming slots on refusal', async () => {
    const harness = await setupHarness([
      { maxResponses: 5, allowMultipleSubmissions: false },
    ])
    const distId = harness.distributions[0].id

    // Customer A opens two drafts before submitting either.
    setCustomer(CUSTOMER_A_ID)
    const draft1Res = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(draft1Res.status).toBe(201)
    const draft1 = await draft1Res.json()

    const draft2Res = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(draft2Res.status).toBe(201)
    const draft2 = await draft2Res.json()

    // First submit succeeds.
    const submit1 = await portalSubmit(
      buildSubmitRequest('https://example.test/api/forms/form-submissions/sub/submit', draft1.revision.id),
      { params: { id: draft1.submission.id } },
    )
    expect(submit1.status).toBe(200)
    expect((await harness.readDistribution(distId))?.responseCount).toBe(1)

    // Second start by same customer is refused with 409 ALREADY_SUBMITTED.
    const startAgain = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(startAgain.status).toBe(409)
    await expect(startAgain.json()).resolves.toMatchObject({ error: 'ALREADY_SUBMITTED' })

    // Submitting the pre-started second draft is ALSO refused with 409 without reserving a slot.
    const reserveSpy = jest.spyOn(activeDistributionService, 'reserveResponseSlot')
    const submit2 = await portalSubmit(
      buildSubmitRequest('https://example.test/api/forms/form-submissions/sub/submit', draft2.revision.id),
      { params: { id: draft2.submission.id } },
    )
    expect(submit2.status).toBe(409)
    await expect(submit2.json()).resolves.toMatchObject({ error: 'ALREADY_SUBMITTED' })
    expect(reserveSpy).not.toHaveBeenCalled()
    expect((await harness.readDistribution(distId))?.responseCount).toBe(1)
    expect((await harness.readSubmission(draft2.submission.id))?.status).toBe('draft')

    // A different customer can still start and submit.
    setCustomer(CUSTOMER_B_ID)
    const startB = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_B_ID,
    }))
    expect(startB.status).toBe(201)
    const bodyB = await startB.json()
    const submitB = await portalSubmit(
      buildSubmitRequest('https://example.test/api/forms/form-submissions/sub/submit', bodyB.revision.id),
      { params: { id: bodyB.submission.id } },
    )
    expect(submitB.status).toBe(200)
    expect((await harness.readDistribution(distId))?.responseCount).toBe(2)
  })

  it('supports explicit distributionId and slug selection and rejects spoofed submit_metadata.distributionId', async () => {
    const harness = await setupHarness([
      { publicSlug: 'link-one', maxResponses: 2, allowMultipleSubmissions: false },
      { publicSlug: 'link-two', maxResponses: 2, allowMultipleSubmissions: false },
    ])
    const [dist1, dist2] = harness.distributions

    const startTwo = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
      slug: 'link-two',
    }))
    expect(startTwo.status).toBe(201)
    const bodyTwo = await startTwo.json()

    // Try to spoof distributionId in submit_metadata toward dist1 -> must be stripped; dist2 gets incremented.
    const submitTwo = await portalSubmit(
      buildSubmitRequest(
        'https://example.test/api/forms/form-submissions/sub/submit',
        bodyTwo.revision.id,
        { distributionId: dist1.id, locale: 'en' },
      ),
      { params: { id: bodyTwo.submission.id } },
    )
    expect(submitTwo.status).toBe(200)
    expect((await harness.readDistribution(dist1.id))?.responseCount).toBe(0)
    expect((await harness.readDistribution(dist2.id))?.responseCount).toBe(1)

    // Starting link-two again by distributionId is refused (409), while link-one still works.
    const dupTwo = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
      distributionId: dist2.id,
    }))
    expect(dupTwo.status).toBe(409)

    const startOne = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
      distribution_id: dist1.id,
    }))
    expect(startOne.status).toBe(201)

    // Unknown distributionId returns 404; whitespace-only slug returns 422.
    const unknownDist = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
      distributionId: randomUUID(),
    }))
    expect(unknownDist.status).toBe(404)

    const blankSlug = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
      slug: '   ',
    }))
    expect(blankSlug.status).toBe(422)

    const nulByteSlug = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
      slug: 'link-one\u0000injected',
    }))
    expect(nulByteSlug.status).toBe(422)

    await expect(
      activeDistributionService.resolvePortalStartDistribution({
        formKey: FORM_KEY,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        subjectType: 'customer',
        subjectId: CUSTOMER_A_ID,
        slug: 'link-one\u0000injected',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 })
  })

  it('preserves unrestricted portal start and submit when a form has NO sign-in distributions', async () => {
    const harness = await setupHarness([
      // Anonymous link only (requireCustomerAuth: false) must not restrict portal submissions.
      { requireCustomerAuth: false, status: 'paused', maxResponses: 1 },
    ])
    const anonDistId = harness.distributions[0].id

    const start1 = await portalStart(buildStartRequest({
      form_key: FORM_KEY,
      subject_type: 'customer',
      subject_id: CUSTOMER_A_ID,
    }))
    expect(start1.status).toBe(201)
    const body1 = await start1.json()
    const submit1 = await portalSubmit(
      buildSubmitRequest('https://example.test/api/forms/form-submissions/sub/submit', body1.revision.id),
      { params: { id: body1.submission.id } },
    )
    expect(submit1.status).toBe(200)
    expect((await harness.readDistribution(anonDistId))?.responseCount).toBe(0)
  })
})
