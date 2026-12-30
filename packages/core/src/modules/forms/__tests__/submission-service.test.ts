import { randomUUID } from 'node:crypto'
import { defaultFieldTypeRegistry } from '../schema/field-type-registry'
import { FormCompilationError, FormVersionCompiler } from '../services/form-version-compiler'
import {
  SubmissionService,
  SubmissionServiceError,
} from '../services/submission-service'
import { RolePolicyService } from '../services/role-policy-service'
import {
  Form,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
  FormVersion,
} from '../data/entities'
import { FormsEncryptionService } from '../services/encryption-service'

const ORG_ID = '00000000-0000-0000-0000-000000000111'
const TENANT_ID = '00000000-0000-0000-0000-000000000222'
const FORM_KEY = 'medical_intake'

type Row = Record<string, unknown> & { id: string }

const baseSchema = () => ({
  type: 'object',
  'x-om-roles': ['admin', 'patient', 'clinician'],
  'x-om-default-actor-role': 'patient',
  properties: {
    full_name: {
      type: 'string',
      minLength: 1,
      'x-om-type': 'text',
      'x-om-editable-by': ['patient'],
      'x-om-visible-to': ['patient', 'clinician', 'admin'],
    },
    diagnosis: {
      type: 'string',
      'x-om-type': 'textarea',
      'x-om-editable-by': ['clinician'],
      'x-om-visible-to': ['clinician', 'admin'],
    },
  },
  additionalProperties: false,
})

class FakeEntityManager {
  private tables = new Map<string, Row[]>()

  create<T>(entity: { name: string }, data: Record<string, unknown>): T {
    const id = (data.id as string | undefined) ?? randomUUID()
    const row = {
      id,
      ...data,
      // keep references stable so tests can mutate via the same proxy
    } as Row
    return row as unknown as T
  }

  persist(row: Row | Row[]): void {
    const rows = Array.isArray(row) ? row : [row]
    for (const entry of rows) this.persistOne(entry)
  }

  private persistOne(row: Row) {
    const table = this.tableForRow(row)
    const list = this.tables.get(table) ?? []
    const idx = list.findIndex((entry) => entry.id === row.id)
    if (idx >= 0) list[idx] = row
    else list.push(row)
    this.tables.set(table, list)
  }

  private tableForRow(row: Row): string {
    if ('keyVersion' in row && 'wrappedDek' in row) return 'forms_encryption_key'
    if ('subjectType' in row && 'subjectId' in row) return 'forms_form_submission'
    if ('userId' in row && 'role' in row && 'submissionId' in row) return 'forms_form_submission_actor'
    if ('revisionNumber' in row) return 'forms_form_submission_revision'
    if ('versionNumber' in row && 'schema' in row) return 'forms_form_version'
    if ('key' in row && 'defaultLocale' in row) return 'forms_form'
    return 'unknown'
  }

  async flush(): Promise<void> {
    // No-op — persist already writes to the in-memory store.
  }

  async findOne<T>(
    entity: { name: string },
    where: Record<string, unknown>,
    opts?: { orderBy?: Record<string, 'asc' | 'desc'>; lockMode?: unknown },
  ): Promise<T | null> {
    void opts?.lockMode
    const table = this.entityToTable(entity.name)
    const list = this.tables.get(table) ?? []
    const matches = list.filter((row) => match(row, where))
    if (opts?.orderBy) {
      const [key, dir] = Object.entries(opts.orderBy)[0]
      matches.sort((a, b) => {
        const av = a[key] as number
        const bv = b[key] as number
        return dir === 'desc' ? bv - av : av - bv
      })
    }
    return (matches[0] as unknown as T) ?? null
  }

  async find<T>(
    entity: { name: string },
    where: Record<string, unknown>,
    opts?: { orderBy?: Record<string, 'asc' | 'desc'> },
  ): Promise<T[]> {
    const table = this.entityToTable(entity.name)
    const list = this.tables.get(table) ?? []
    const matches = list.filter((row) => match(row, where))
    if (opts?.orderBy) {
      const [key, dir] = Object.entries(opts.orderBy)[0]
      matches.sort((a, b) => {
        const av = a[key] as number
        const bv = b[key] as number
        return dir === 'desc' ? bv - av : av - bv
      })
    }
    return matches as unknown as T[]
  }

  async findAndCount<T>(
    entity: { name: string },
    where: Record<string, unknown>,
    opts?: { orderBy?: Record<string, 'asc' | 'desc'>; limit?: number; offset?: number },
  ): Promise<[T[], number]> {
    const all = await this.find<T>(entity, where, opts)
    const offset = opts?.offset ?? 0
    const limit = opts?.limit ?? all.length
    return [all.slice(offset, offset + limit), all.length]
  }

  async transactional<T>(callback: (trx: FakeEntityManager) => Promise<T>): Promise<T> {
    return callback(this)
  }

  private entityToTable(name: string): string {
    if (name === 'Form') return 'forms_form'
    if (name === 'FormVersion') return 'forms_form_version'
    if (name === 'FormSubmission') return 'forms_form_submission'
    if (name === 'FormSubmissionActor') return 'forms_form_submission_actor'
    if (name === 'FormSubmissionRevision') return 'forms_form_submission_revision'
    if (name === 'FormsEncryptionKey') return 'forms_encryption_key'
    return 'unknown'
  }
}

function match(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (value && typeof value === 'object' && '$in' in value) {
      const list = (value as { $in: unknown[] }).$in
      if (!list.includes(row[key])) return false
      continue
    }
    if (value === null) {
      if (row[key] !== null && row[key] !== undefined) return false
      continue
    }
    if (row[key] !== value) return false
  }
  return true
}

const visibilitySchema = () => ({
  type: 'object',
  'x-om-roles': ['admin', 'patient', 'clinician'],
  'x-om-default-actor-role': 'patient',
  properties: {
    has_condition: {
      type: 'boolean',
      'x-om-type': 'boolean',
      'x-om-editable-by': ['patient'],
      'x-om-visible-to': ['patient', 'clinician', 'admin'],
    },
    details: {
      type: 'string',
      'x-om-type': 'textarea',
      'x-om-editable-by': ['patient'],
      'x-om-visible-to': ['patient', 'clinician', 'admin'],
      'x-om-visibility-if': { '==': [{ var: 'has_condition' }, true] },
    },
  },
  additionalProperties: false,
})

function createTestSetup(options?: {
  autosaveIntervalMs?: number
  revisionCap?: number
  nowSequence?: number[]
  schema?: Record<string, unknown>
}) {
  process.env.FORMS_ENCRYPTION_KMS_KEY_ID = 'test-kms'
  const em = new FakeEntityManager()

  const formId = randomUUID()
  const formVersionId = randomUUID()
  em.persist({
    id: formId,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    key: FORM_KEY,
    name: 'Medical Intake',
    description: null,
    status: 'active',
    currentPublishedVersionId: formVersionId,
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdBy: randomUUID(),
    archivedAt: null,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as Row)

  em.persist({
    id: formVersionId,
    formId,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    versionNumber: 1,
    status: 'published',
    schema: options?.schema ?? baseSchema(),
    uiSchema: {},
    roles: ['admin', 'patient', 'clinician'],
    schemaHash: 'hash',
    registryVersion: 'v1:test',
    publishedAt: new Date(),
    publishedBy: randomUUID(),
    archivedAt: null,
    createdAt: new Date(),
    updatedAt: new Date('2026-05-01T00:00:00Z'),
  } as Row)

  const compiler = new FormVersionCompiler({ registry: defaultFieldTypeRegistry })
  const rolePolicyService = new RolePolicyService()
  const encryptionService = new FormsEncryptionService({
    emFactory: () => em as unknown as never,
  })

  let nowCounter = 0
  const nowSequence = options?.nowSequence ?? null
  const now = () => {
    if (!nowSequence) return new Date()
    const value = nowSequence[Math.min(nowCounter, nowSequence.length - 1)]
    nowCounter += 1
    return new Date(value)
  }

  const events: Array<{ id: string; payload: unknown; scope?: { tenantId: string; organizationId: string } }> = []
  const service = new SubmissionService({
    emFactory: () => em as unknown as never,
    formVersionCompiler: compiler,
    encryptionService,
    rolePolicyService,
    emitEvent: async (id, payload, scope) => {
      events.push({ id, payload, scope })
    },
    now,
    autosaveIntervalMs: options?.autosaveIntervalMs ?? 10_000,
    revisionCap: options?.revisionCap ?? 10_000,
  })

  return { em, service, events, formId, formVersionId, encryptionService }
}

describe('SubmissionService', () => {
  it('lists only in-progress drafts with saved progress for the selected form and subject', async () => {
    const { service, em, formId, formVersionId } = createTestSetup({ autosaveIntervalMs: 0 })
    const subject = { organizationId: ORG_ID, tenantId: TENANT_ID, subjectType: 'patient', subjectId: randomUUID() }
    const starter = { ...subject, formKey: FORM_KEY, startedBy: randomUUID() }
    async function createSavedDraft(args: typeof starter) {
      const view = await service.start(args)
      await service.save({
        organizationId: args.organizationId,
        tenantId: args.tenantId,
        submissionId: view.submission.id,
        baseRevisionId: view.revision.id,
        patch: { full_name: 'Saved answer' },
        savedBy: args.startedBy,
      })
      return view
    }
    const saved = await createSavedDraft(starter)

    const nextVersion = { ...saved.formVersion, id: randomUUID(), versionNumber: 2 }
    const form = await em.findOne<Row>(Form, { id: formId })
    em.persist(nextVersion as unknown as Row)
    em.persist({ ...form!, id: formId, currentPublishedVersionId: nextVersion.id })

    const untouched = await service.start({ ...starter, prefill: { full_name: 'Prefilled answer' } })
    const otherFormId = randomUUID()
    const otherVersionId = randomUUID()
    const otherFormKey = 'follow_up'
    em.persist({ ...form!, id: otherFormId, key: otherFormKey, currentPublishedVersionId: otherVersionId })
    em.persist({ ...nextVersion, id: otherVersionId, formId: otherFormId } as unknown as Row)
    const otherForm = await createSavedDraft({ ...starter, formKey: otherFormKey })
    await createSavedDraft({ ...starter, subjectId: randomUUID() })
    const reopened = await service.start(starter)
    reopened.submission.status = 'reopened'
    const submitted = await createSavedDraft(starter)
    submitted.submission.status = 'submitted'

    expect(saved.submission.formVersionId).toBe(formVersionId)
    expect(untouched.submission.formVersionId).toBe(nextVersion.id)
    const list = await service.listSubmissionsBySubject({ ...subject, resumeFormId: formId })
    expect(list.map((entry) => entry.id).sort()).toEqual([saved.submission.id, reopened.submission.id].sort())
    const legacyList = await service.listSubmissionsBySubject(subject)
    expect(legacyList.map((entry) => entry.id).sort()).toEqual([
      saved.submission.id, untouched.submission.id, otherForm.submission.id, reopened.submission.id, submitted.submission.id,
    ].sort())
  })

  it('recognizes progress when the revision cap coalesces a save into the initial revision', async () => {
    const { service, formId } = createTestSetup({ autosaveIntervalMs: 0, revisionCap: 1 })
    const subject = { organizationId: ORG_ID, tenantId: TENANT_ID, subjectType: 'patient', subjectId: randomUUID() }
    const startedBy = randomUUID()
    const draft = await service.start({ ...subject, formKey: FORM_KEY, startedBy })
    expect(await service.listSubmissionsBySubject({ ...subject, resumeFormId: formId })).toEqual([])

    const saved = await service.save({
      ...subject,
      submissionId: draft.submission.id,
      baseRevisionId: draft.revision.id,
      patch: { full_name: 'Saved answer' },
      savedBy: startedBy,
    })
    expect(saved.revision.revisionNumber).toBe(1)
    expect((await service.listSubmissionsBySubject({ ...subject, resumeFormId: formId })).map((entry) => entry.id))
      .toEqual([draft.submission.id])
  })

  it('starts a submission, assigns the default actor role, and emits started event', async () => {
    const { service, events } = createTestSetup()
    const startedBy = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy,
    })
    expect(view.submission.status).toBe('draft')
    expect(view.actors).toHaveLength(1)
    expect(view.actors[0].role).toBe('patient')
    expect(view.revision.revisionNumber).toBe(1)
    expect(events.some((event) => event.id === 'forms.submission.started')).toBe(true)
  })

  it('rejects PATCH with stale base_revision_id (409)', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })

    await expect(service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: '00000000-0000-0000-0000-000000000000',
      patch: { full_name: 'Jane' },
      savedBy: patient,
    })).rejects.toMatchObject({ code: 'STALE_BASE', httpStatus: 409 })
  })

  it('rejects an oversized patch before opening a database transaction', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    await expect(service.save({
      submissionId: randomUUID(),
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: randomUUID(),
      patch: { full_name: 'x'.repeat(300 * 1024) },
      savedBy: randomUUID(),
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED', httpStatus: 413 })
  })

  it('drops patch fields outside the actor editable set and emits a tampering marker', async () => {
    const warnLogs: Array<{ payload: Record<string, unknown>; message?: string }> = []
    const { service, em, formId, formVersionId } = createTestSetup({ autosaveIntervalMs: 0 })
    void formId; void formVersionId
    // Replace the service logger by accessing its internals — simpler in test
    ;(service as unknown as { logger: { warn: (p: Record<string, unknown>, m?: string) => void } }).logger = {
      info: () => {},
      warn: (payload, message) => warnLogs.push({ payload, message }),
      error: () => {},
    }

    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })

    const outcome = await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane', diagnosis: 'should-be-dropped' },
      savedBy: patient,
    })

    expect(outcome.coalesced).toBe(false)
    expect(outcome.revision.changedFieldKeys).toEqual(['full_name'])
    expect(warnLogs).toHaveLength(1)
    expect(warnLogs[0].payload).toMatchObject({
      event: 'forms.security.tampering_marker',
      droppedFieldKeys: ['diagnosis'],
      role: 'patient',
    })
    void em
  })

  it('seeds prefill values into the initial revision, role-filtered + AJV-valid', async () => {
    const { service, encryptionService } = createTestSetup()
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
      // `diagnosis` is editable only by clinician → dropped by the patient role
      // filter; `full_name` is editable by patient → seeded.
      prefill: { full_name: 'Jane Doe', diagnosis: 'should-be-dropped' },
    })

    expect(view.decodedData).toEqual({ full_name: 'Jane Doe' })

    const decoded = JSON.parse(
      (await encryptionService.decrypt(ORG_ID, view.revision.data as Buffer)).toString('utf8'),
    )
    expect(decoded).toEqual({ full_name: 'Jane Doe' })
  })

  it('starts with an empty payload when no prefill is provided (backward-compatible)', async () => {
    const { service, encryptionService } = createTestSetup()
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })
    expect(view.decodedData).toEqual({})
    const decoded = JSON.parse(
      (await encryptionService.decrypt(ORG_ID, view.revision.data as Buffer)).toString('utf8'),
    )
    expect(decoded).toEqual({})
  })

  it('drops a prefill seed that fails AJV validation and opens empty', async () => {
    const { service, encryptionService } = createTestSetup()
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
      // full_name has minLength: 1 — an empty string violates AJV, so the whole
      // seed is dropped and the submission opens with an empty payload.
      prefill: { full_name: '' },
    })
    expect(view.decodedData).toEqual({})
    const decoded = JSON.parse(
      (await encryptionService.decrypt(ORG_ID, view.revision.data as Buffer)).toString('utf8'),
    )
    expect(decoded).toEqual({})
  })

  it('rejects rapid PATCHes with 429 RATE_LIMITED', async () => {
    let counter = 0
    const sequence = [0, 1000, 2000, 3000] // saves at +1s and +2s — both inside autosave interval
    const { service } = createTestSetup({
      autosaveIntervalMs: 10_000,
      nowSequence: sequence.map((entry) => Date.parse('2026-05-08T00:00:00Z') + entry),
    })
    void counter

    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })

    // First save — uses next now() entry, elapsed = +1s; min interval = 5s → rate limited.
    await expect(service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane' },
      savedBy: patient,
    })).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 })
  })

  it('returns 422 VALIDATION_FAILED when merged payload violates the schema', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })

    // full_name has minLength=1 → empty string fails AJV
    await expect(service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: '' },
      savedBy: patient,
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED', httpStatus: 422 })
  })

  it('coalesces revisions in place after the cap is reached', async () => {
    const { service, em } = createTestSetup({ autosaveIntervalMs: 0, revisionCap: 3 })
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })

    let baseRevisionId = view.revision.id
    // Save 1 → revision 2; save 2 → revision 3 (== cap); save 3 → coalesce on revision 3.
    for (let i = 0; i < 2; i += 1) {
      const outcome = await service.save({
        submissionId: view.submission.id,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        baseRevisionId,
        patch: { full_name: `Jane ${i}` },
        savedBy: patient,
      })
      expect(outcome.coalesced).toBe(false)
      baseRevisionId = outcome.revision.id
    }

    const coalesce = await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId,
      patch: { full_name: 'Jane Final' },
      savedBy: patient,
    })
    expect(coalesce.coalesced).toBe(true)

    const revisions = await em.find<FormSubmissionRevision>({ name: 'FormSubmissionRevision' } as never, {
      submissionId: view.submission.id,
    })
    expect(revisions).toHaveLength(3)
    const sorted = revisions.sort((a, b) => (a.revisionNumber as number) - (b.revisionNumber as number))
    expect(sorted[sorted.length - 1].changeSource).toBe('system')
  })

  it('refuses save when the user has no active actor row (403 NO_ACTOR)', async () => {
    const { service, em } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })

    const otherUser = randomUUID()
    await expect(service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane' },
      savedBy: otherUser,
    })).rejects.toMatchObject({ code: 'NO_ACTOR', httpStatus: 403 })
    void em
  })

  it('refuses save on a submitted submission, and allows it again after reopen', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })
    const saved = await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane' },
      savedBy: patient,
    })
    const submitted = await service.submit({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: saved.revision.id,
      submittedBy: patient,
    })
    expect(submitted.status).toBe('submitted')

    // A submitted submission is a signed record. `save()` guarded only
    // `archived`, so a participant holding a live token could keep appending
    // revisions while `submittedAt`/`submitMetadata` still attested to the
    // original submit.
    await expect(service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: saved.revision.id,
      patch: { full_name: 'Tampered' },
      savedBy: patient,
    })).rejects.toMatchObject({ code: 'INVALID_STATUS', httpStatus: 422 })

    // The audited re-edit path still works: reopen sets `reopened`, which is
    // savable, so the guard must not block it.
    await service.reopen({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      reopenedBy: patient,
    })
    const afterReopen = await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: saved.revision.id,
      patch: { full_name: 'Legitimately revised' },
      savedBy: patient,
    })
    expect(afterReopen.revision.revisionNumber).toBeGreaterThan(saved.revision.revisionNumber)
  })

  it('refuses submit when the user has no active actor row (403 NO_ACTOR)', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })

    // `submit()` checked status and stale-base but never the actor, so a caller
    // who may not EDIT a submission could still freeze someone else's draft by
    // submitting it — twelve lines from where `save()` refuses the same caller.
    const otherUser = randomUUID()
    await expect(service.submit({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      submittedBy: otherUser,
    })).rejects.toMatchObject({ code: 'NO_ACTOR', httpStatus: 403 })

    // The starter, who does hold an actor row, still submits.
    const submitted = await service.submit({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      submittedBy: patient,
    })
    expect(submitted.status).toBe('submitted')
  })

  it('refuses a portal customer submit of a self-started draft on a foreign subject (403 SUBJECT_FORBIDDEN, #7224)', async () => {
    const { service, em } = createTestSetup({ autosaveIntervalMs: 0 })
    const customer = randomUUID()
    const cases = [
      { subjectType: 'customer', subjectId: randomUUID() },
      { subjectType: 'patient', subjectId: customer },
    ]
    for (const subject of cases) {
      const view = await service.start({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        formKey: FORM_KEY,
        ...subject,
        startedBy: customer,
      })
      await expect(service.submit({
        submissionId: view.submission.id,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        baseRevisionId: view.revision.id,
        submittedBy: customer,
        submittedByPortalCustomer: true,
      })).rejects.toMatchObject({ code: 'SUBJECT_FORBIDDEN', httpStatus: 403 })
      const stored = await em.findOne<FormSubmission>({ name: 'FormSubmission' } as never, { id: view.submission.id })
      expect(stored?.status).toBe('draft')
      expect(stored?.submittedBy ?? null).toBeNull()
    }
  })

  it('lets a portal customer submit their own customer subject and a staff-assigned foreign one (#7224)', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const customer = randomUUID()
    const own = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'customer',
      subjectId: customer.toUpperCase(),
      startedBy: customer,
    })
    const ownSubmitted = await service.submit({
      submissionId: own.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: own.revision.id,
      submittedBy: customer,
      submittedByPortalCustomer: true,
    })
    expect(ownSubmitted.status).toBe('submitted')

    const staff = randomUUID()
    const assigned = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: staff,
    })
    await service.assignActor({
      submissionId: assigned.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      userId: customer,
      role: 'patient',
      assignedBy: staff,
    })
    const assignedSubmitted = await service.submit({
      submissionId: assigned.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: assigned.revision.id,
      submittedBy: customer,
      submittedByPortalCustomer: true,
    })
    expect(assignedSubmitted.status).toBe('submitted')
  })

  it('does not apply the portal subject policy when the caller is not a portal customer (#7224)', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const invitation = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'customer',
      subjectId: randomUUID(),
      startedBy: invitation,
    })
    const submitted = await service.submit({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      submittedBy: invitation,
    })
    expect(submitted.status).toBe('submitted')
  })

  it('refuses cross-tenant access by returning 404 NOT_FOUND', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })

    const foreignTenant = randomUUID()
    await expect(service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: foreignTenant,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 })
  })

  it('survives encryption rotation mid-submission and decrypts old + new revisions', async () => {
    const { service, em, encryptionService: encryption } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })
    const after1 = await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane' },
      savedBy: patient,
    })
    await encryption.rotate(ORG_ID)
    const after2 = await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: after1.revision.id,
      patch: { full_name: 'Jane V2' },
      savedBy: patient,
    })

    const v1 = await em.findOne<FormSubmissionRevision>({ name: 'FormSubmissionRevision' } as never, { id: after1.revision.id })
    const v2 = await em.findOne<FormSubmissionRevision>({ name: 'FormSubmissionRevision' } as never, { id: after2.revision.id })
    if (!v1 || !v2) throw new Error('expected revisions')
    expect(v1.encryptionKeyVersion).toBe(1)
    expect(v2.encryptionKeyVersion).toBe(2)

    const plain1 = await encryption.decrypt(ORG_ID, v1.data as Buffer)
    const plain2 = await encryption.decrypt(ORG_ID, v2.data as Buffer)
    expect(JSON.parse(plain1.toString('utf8'))).toEqual({ full_name: 'Jane' })
    expect(JSON.parse(plain2.toString('utf8'))).toEqual({ full_name: 'Jane V2' })
  })

  it('marks submission as submitted and emits forms.submission.submitted', async () => {
    const { service, events } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })

    const after = await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane' },
      savedBy: patient,
    })

    const submitted = await service.submit({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: after.revision.id,
      submittedBy: patient,
      submitMetadata: { locale: 'en' },
    })

    expect(submitted.status).toBe('submitted')
    expect(events).toContainEqual({
      id: 'forms.submission.submitted',
      payload: { submissionId: submitted.id },
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    })
  })

  it('redacts sensitive log payloads via tampering marker (no raw values)', async () => {
    const warnLogs: Array<Record<string, unknown>> = []
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    ;(service as unknown as { logger: { warn: (p: Record<string, unknown>, m?: string) => void; info: () => void; error: () => void } }).logger = {
      info: () => {},
      warn: (payload) => warnLogs.push(payload),
      error: () => {},
    }
    const patient = randomUUID()
    const subjectId = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId,
      startedBy: patient,
    })
    await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane', diagnosis: 'severe peanut allergy' },
      savedBy: patient,
    })
    expect(warnLogs).toHaveLength(1)
    const captured = JSON.stringify(warnLogs[0])
    // Tampering marker MUST not include the offending value (the diagnosis text).
    expect(captured).not.toContain('peanut')
  })

  it('omits a visibility-gated field value from getCurrent when its condition is false', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0, schema: visibilitySchema() })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })

    // Persist both the gating answer (false) and a value for the gated field.
    await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { has_condition: false, details: 'hidden secret' },
      savedBy: patient,
    })

    const current = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      viewerRole: 'patient',
    })

    // The gated field is hidden by its condition → its value is omitted.
    expect(current.decodedData).toEqual({ has_condition: false })
    expect('details' in current.decodedData).toBe(false)
  })

  it('includes a visibility-gated field value from getCurrent when its condition is true', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0, schema: visibilitySchema() })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })

    await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { has_condition: true, details: 'now visible' },
      savedBy: patient,
    })

    const current = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      viewerRole: 'patient',
    })

    expect(current.decodedData).toEqual({ has_condition: true, details: 'now visible' })
  })

  it('persists hidden-field values on write even when the gating condition is false (read-only slicing)', async () => {
    const { service, encryptionService } = createTestSetup({ autosaveIntervalMs: 0, schema: visibilitySchema() })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })

    const after = await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { has_condition: false, details: 'hidden secret' },
      savedBy: patient,
    })

    // The stored revision keeps the hidden value verbatim — slicing is READ-only.
    const decoded = JSON.parse(
      (await encryptionService.decrypt(ORG_ID, after.revision.data as Buffer)).toString('utf8'),
    )
    expect(decoded).toEqual({ has_condition: false, details: 'hidden secret' })

    // ...and a reader who names the role the form grants still sees it sliced.
    const patientView = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      viewerRole: 'patient',
    })
    expect(patientView.decodedData).toEqual({ has_condition: false })
  })

  it('derives the slice from the actor row when only viewerUserId is given', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })
    await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane' },
      savedBy: patient,
    })

    // An invitation resume passes `viewerUserId` and a `viewerRole` that is
    // null for every invitation the admin UI creates (it posts only
    // { email, name }). The actor row is the authority — without deriving from
    // it the respondent got `decoded_data: {}` and a blank form.
    const resumed = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      viewerRole: null,
      viewerUserId: patient,
    })
    expect(resumed.decodedData).toEqual({ full_name: 'Jane' })

    // A viewerUserId with no actor row still denies.
    const stranger = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      viewerRole: null,
      viewerUserId: randomUUID(),
    })
    expect(stranger.decodedData).toEqual({})
  })

  it('returns the full payload only for an explicit unsliced read', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })
    await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane' },
      savedBy: patient,
    })

    // The consent projector has no viewer and must see every answer, including
    // fields the participant role cannot read, to write consent rows.
    const projected = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      unsliced: true,
    })
    expect(projected.decodedData).toEqual({ full_name: 'Jane' })
  })

  it('returns nothing from getCurrent when the reader names no role', async () => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0, schema: visibilitySchema() })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })
    await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { has_condition: true, details: 'hidden secret' },
      savedBy: patient,
    })

    // An absent viewerRole used to SKIP slicing and hand back the full
    // decrypted payload, so a portal customer with no actor row on the
    // submission read everything. It must now deny instead.
    const noRoleView = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(noRoleView.decodedData).toEqual({})

    // An unknown role is denied on the same path, not silently unrestricted.
    const strangerView = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      viewerRole: 'not-a-declared-role',
    })
    expect(strangerView.decodedData).toEqual({})
  })

  it.each(['patient', 'admin'])('preserves getCurrent role slicing for an explicit %s role', async (viewerRole) => {
    const { service } = createTestSetup({ autosaveIntervalMs: 0 })
    const patient = randomUUID()
    const view = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })

    await service.save({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: view.revision.id,
      patch: { full_name: 'Jane' },
      savedBy: patient,
    })

    const current = await service.getCurrent({
      submissionId: view.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      viewerRole,
    })

    expect(current.decodedData).toEqual({ full_name: 'Jane' })
  })
})

describe('SubmissionService — already-published patternProperties protection (#13930)', () => {
  const BACKTRACKING_REGEX = Array.from(['^', '(a', '+)', '+$']).join('')
  const legacyMaliciousSchema = () => ({
    type: 'object',
    'x-om-roles': ['admin', 'patient'],
    'x-om-default-actor-role': 'patient',
    properties: {
      a: {
        type: 'object',
        'x-om-type': 'matrix',
        'x-om-editable-by': ['patient'],
        'x-om-visible-to': ['patient', 'admin'],
        patternProperties: {
          [BACKTRACKING_REGEX]: { type: 'number' },
        },
      },
    },
  })

  it('refuses to compile or run backtracking patternProperties on start() prefill for an already-published version', async () => {
    const { service } = createTestSetup({
      autosaveIntervalMs: 0,
      schema: legacyMaliciousSchema(),
    })

    const startedAt = Date.now()
    await expect(
      service.start({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        formKey: FORM_KEY,
        subjectType: 'patient',
        subjectId: randomUUID(),
        startedBy: randomUUID(),
        prefill: { a: { [`${'a'.repeat(30)}!`]: 1 } },
      }),
    ).rejects.toBeInstanceOf(FormCompilationError)
    expect(Date.now() - startedAt).toBeLessThan(500)
  })

  it('refuses to compile or run backtracking patternProperties on save() for an existing submission of an already-published version', async () => {
    const { em, service } = createTestSetup({
      autosaveIntervalMs: 0,
      schema: legacyMaliciousSchema(),
    })

    // Seed an existing draft submission + actor + revision as if created before the fix.
    const patient = randomUUID()
    const formVersion = await em.findOne<FormVersion>(FormVersion, { organizationId: ORG_ID })
    const submissionId = randomUUID()
    const revisionId = randomUUID()
    em.persist({
      id: submissionId,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formVersionId: formVersion!.id,
      subjectType: 'patient',
      subjectId: randomUUID(),
      status: 'draft',
      currentRevisionId: revisionId,
      startedBy: patient,
      firstSavedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      erasedAt: null,
      anonymizedAt: null,
    } as Row)
    em.persist({
      id: randomUUID(),
      submissionId,
      organizationId: ORG_ID,
      userId: patient,
      role: 'patient',
      assignedAt: new Date(),
      revokedAt: null,
      deletedAt: null,
    } as Row)
    em.persist({
      id: revisionId,
      submissionId,
      organizationId: ORG_ID,
      revisionNumber: 1,
      data: Buffer.from('{}', 'utf8'),
      encryptionKeyVersion: 1,
      savedAt: new Date(Date.now() - 60_000),
      savedBy: patient,
      savedByRole: 'patient',
      changeSource: 'user',
      changedFieldKeys: [],
      changeSummary: null,
      anonymizedAt: null,
    } as Row)

    const startedAt = Date.now()
    await expect(
      service.save({
        submissionId,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        baseRevisionId: revisionId,
        patch: { a: { [`${'a'.repeat(30)}!`]: 1 } },
        savedBy: patient,
      }),
    ).rejects.toBeInstanceOf(FormCompilationError)
    expect(Date.now() - startedAt).toBeLessThan(500)
  })

  it('continues to validate linear pattern controls in save() cleanly and quickly', async () => {
    const { service } = createTestSetup({
      autosaveIntervalMs: 0,
      schema: {
        type: 'object',
        'x-om-roles': ['admin', 'patient'],
        'x-om-default-actor-role': 'patient',
        properties: {
          code: {
            type: 'string',
            pattern: '^a+$',
            'x-om-type': 'text',
            'x-om-editable-by': ['patient'],
            'x-om-visible-to': ['patient', 'admin'],
          },
        },
        additionalProperties: false,
      },
    })

    const patient = randomUUID()
    // Prefill failing the field pattern must be rejected by buildInitialPayload -> starts empty.
    const startedWithBadPrefill = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
      prefill: { code: `${'a'.repeat(25)}!` },
    })
    expect(startedWithBadPrefill.decodedData).toEqual({})

    const started = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })

    const saved = await service.save({
      submissionId: started.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: started.revision.id,
      patch: { code: 'a'.repeat(25) },
      savedBy: patient,
    })
    expect(saved.revision.revisionNumber).toBe(2)

    const startedAt = Date.now()
    await expect(
      service.save({
        submissionId: started.submission.id,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        baseRevisionId: saved.revision.id,
        patch: { code: `${'a'.repeat(25)}!` },
        savedBy: patient,
      }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      httpStatus: 422,
    })
    expect(Date.now() - startedAt).toBeLessThan(500)
  })

  it('preserves x-om-pattern precedence and x-om-validation-messages overrides on save()', async () => {
    const { service } = createTestSetup({
      autosaveIntervalMs: 0,
      schema: {
        type: 'object',
        'x-om-roles': ['admin', 'patient'],
        'x-om-default-actor-role': 'patient',
        properties: {
          code: {
            type: 'string',
            pattern: '^[0-9]+$',
            'x-om-pattern': '^[A-Z0-9-]+$',
            'x-om-validation-messages': {
              en: { pattern: 'Use uppercase letters, digits, or hyphens only.' },
            },
            'x-om-type': 'text',
            'x-om-editable-by': ['patient'],
            'x-om-visible-to': ['patient', 'admin'],
          },
        },
        additionalProperties: false,
      },
    })

    const patient = randomUUID()
    const started = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })

    // Matches x-om-pattern even though stale JSON Schema pattern is ^[0-9]+$.
    const saved = await service.save({
      submissionId: started.submission.id,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      baseRevisionId: started.revision.id,
      patch: { code: 'ABC-123' },
      savedBy: patient,
    })
    expect(saved.revision.revisionNumber).toBe(2)

    // Violating x-om-pattern surfaces the localized x-om-validation-messages override.
    await expect(
      service.save({
        submissionId: started.submission.id,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        baseRevisionId: saved.revision.id,
        patch: { code: 'lowercase!' },
        savedBy: patient,
      }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      httpStatus: 422,
      details: {
        errors: [
          {
            fieldKey: 'code',
            rule: 'pattern',
            message: 'Use uppercase letters, digits, or hyphens only.',
          },
        ],
      },
    })
  })

  it('refuses stored published form versions containing uniqueItems on start() (#14958)', async () => {
    const { service } = createTestSetup({
      autosaveIntervalMs: 0,
      schema: {
        type: 'object',
        'x-om-roles': ['admin', 'patient'],
        'x-om-default-actor-role': 'patient',
        properties: {
          meds: {
            type: 'array',
            uniqueItems: true,
            'x-om-type': 'group',
            'x-om-editable-by': ['patient'],
            'x-om-visible-to': ['patient', 'admin'],
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', 'x-om-type': 'text' },
              },
            },
          },
        },
        additionalProperties: false,
      },
    })

    await expect(
      service.start({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        formKey: FORM_KEY,
        subjectType: 'patient',
        subjectId: randomUUID(),
        startedBy: randomUUID(),
      }),
    ).rejects.toThrow(/uniqueItems/)
  })

  it('refuses stored published form versions containing uniqueItems on save() for an existing submission (#14958)', async () => {
    const { em, service, formVersionId } = createTestSetup({
      autosaveIntervalMs: 0,
      schema: {
        type: 'object',
        'x-om-roles': ['admin', 'patient'],
        'x-om-default-actor-role': 'patient',
        properties: {
          meds: {
            type: 'array',
            uniqueItems: true,
            'x-om-type': 'group',
            'x-om-editable-by': ['patient'],
            'x-om-visible-to': ['patient', 'admin'],
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', 'x-om-type': 'text' },
              },
            },
          },
        },
        additionalProperties: false,
      },
    })

    const patient = randomUUID()
    const submissionId = randomUUID()
    const revisionId = randomUUID()
    em.persist({
      id: submissionId,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formVersionId,
      subjectType: 'patient',
      subjectId: randomUUID(),
      status: 'draft',
      startedBy: patient,
      currentRevisionId: revisionId,
      firstSavedAt: new Date(Date.now() - 60_000),
      createdAt: new Date(Date.now() - 60_000),
      updatedAt: new Date(Date.now() - 60_000),
      deletedAt: null,
    } as Row)
    em.persist({
      id: randomUUID(),
      submissionId,
      organizationId: ORG_ID,
      userId: patient,
      role: 'patient',
      assignedAt: new Date(),
      revokedAt: null,
      deletedAt: null,
    } as Row)
    em.persist({
      id: revisionId,
      submissionId,
      organizationId: ORG_ID,
      revisionNumber: 1,
      data: Buffer.from('{}', 'utf8'),
      encryptionKeyVersion: 1,
      savedAt: new Date(Date.now() - 60_000),
      savedBy: patient,
      savedByRole: 'patient',
      changeSource: 'user',
      changedFieldKeys: [],
      changeSummary: null,
      anonymizedAt: null,
    } as Row)

    const startedAt = Date.now()
    await expect(
      service.save({
        submissionId,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        baseRevisionId: revisionId,
        patch: { meds: Array.from({ length: 100 }, (_, idx) => ({ name: `item-${idx}` })) },
        savedBy: patient,
      }),
    ).rejects.toBeInstanceOf(FormCompilationError)
    expect(Date.now() - startedAt).toBeLessThan(500)
  })

  it('enforces standard maxItems and stricter min(maxItems, x-om-max-items) including nested arrays before AJV (#14958)', async () => {
    const { service } = createTestSetup({
      autosaveIntervalMs: 0,
      schema: {
        type: 'object',
        'x-om-roles': ['admin', 'patient'],
        'x-om-default-actor-role': 'patient',
        properties: {
          meds: {
            type: 'array',
            maxItems: 5,
            'x-om-type': 'group',
            'x-om-max-items': 2,
            'x-om-editable-by': ['patient'],
            'x-om-visible-to': ['patient', 'admin'],
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', 'x-om-type': 'text' },
                tags: {
                  type: 'array',
                  maxItems: 1,
                  'x-om-type': 'multiselect',
                  items: { type: 'string' },
                },
              },
            },
          },
        },
        additionalProperties: false,
      },
    })

    const patient = randomUUID()
    const started = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
    })

    const originalCompile = FormVersionCompiler.prototype.compile
    const ajvSpy = jest.fn(() => true)
    const compileSpy = jest.spyOn(FormVersionCompiler.prototype, 'compile').mockImplementation(function (
      this: FormVersionCompiler,
      input,
    ) {
      const compiled = originalCompile.call(this, input)
      return {
        ...compiled,
        ajv: ajvSpy as unknown as typeof compiled.ajv,
      }
    })

    try {
      // Stricter x-om-max-items (2) beats looser maxItems (5) before AJV.
      await expect(
        service.save({
          submissionId: started.submission.id,
          organizationId: ORG_ID,
          tenantId: TENANT_ID,
          baseRevisionId: started.revision.id,
          patch: { meds: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] },
          savedBy: patient,
        }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        httpStatus: 422,
        details: { errors: [{ instancePath: '/meds', keyword: 'maxItems', params: { limit: 2 } }] },
      })

      // Nested array exceeding standard maxItems (1) is also caught before AJV.
      await expect(
        service.save({
          submissionId: started.submission.id,
          organizationId: ORG_ID,
          tenantId: TENANT_ID,
          baseRevisionId: started.revision.id,
          patch: { meds: [{ name: 'A', tags: ['x', 'y'] }] },
          savedBy: patient,
        }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        httpStatus: 422,
        details: { errors: [{ instancePath: '/meds/0/tags', keyword: 'maxItems', params: { limit: 1 } }] },
      })
      expect(ajvSpy).not.toHaveBeenCalled()
    } finally {
      compileSpy.mockRestore()
    }
  })

  it('enforces x-om-max-items and maxItems before invoking AJV on save and prefill (#14958)', async () => {
    const { service } = createTestSetup({
      autosaveIntervalMs: 0,
      schema: {
        type: 'object',
        'x-om-roles': ['admin', 'patient'],
        'x-om-default-actor-role': 'patient',
        properties: {
          meds: {
            type: 'array',
            'x-om-type': 'group',
            'x-om-max-items': 2,
            'x-om-editable-by': ['patient'],
            'x-om-visible-to': ['patient', 'admin'],
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', 'x-om-type': 'text' },
              },
            },
          },
        },
        additionalProperties: false,
      },
    })

    const patient = randomUUID()
    const started = await service.start({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      formKey: FORM_KEY,
      subjectType: 'patient',
      subjectId: randomUUID(),
      startedBy: patient,
      prefill: {
        meds: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
      },
    })
    // Oversized prefill must be dropped before AJV runs.
    expect(started.decodedData).toEqual({})

    // Spy on compiled.ajv to verify the pre-AJV bound check rejects before AJV runs.
    const originalCompile = FormVersionCompiler.prototype.compile
    const ajvSpy = jest.fn(() => true)
    const compileSpy = jest.spyOn(FormVersionCompiler.prototype, 'compile').mockImplementation(function (
      this: FormVersionCompiler,
      input,
    ) {
      const compiled = originalCompile.call(this, input)
      return {
        ...compiled,
        ajv: ajvSpy as unknown as typeof compiled.ajv,
      }
    })

    try {
      await expect(
        service.save({
          submissionId: started.submission.id,
          organizationId: ORG_ID,
          tenantId: TENANT_ID,
          baseRevisionId: started.revision.id,
          patch: {
            meds: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
          },
          savedBy: patient,
        }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        httpStatus: 422,
        details: {
          errors: [
            {
              instancePath: '/meds',
              keyword: 'maxItems',
              params: { limit: 2 },
            },
          ],
        },
      })
      expect(ajvSpy).not.toHaveBeenCalled()

      // Control: within x-om-max-items proceeds to AJV and saves cleanly.
      const saved = await service.save({
        submissionId: started.submission.id,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        baseRevisionId: started.revision.id,
        patch: {
          meds: [{ name: 'A' }, { name: 'B' }],
        },
        savedBy: patient,
      })
      expect(ajvSpy).toHaveBeenCalledTimes(1)
      expect(saved.revision.revisionNumber).toBe(2)
    } finally {
      compileSpy.mockRestore()
    }
  })
})

describe('SubmissionServiceError', () => {
  it('preserves code, status, and details', () => {
    const error = new SubmissionServiceError('STALE_BASE', 'stale', 409, { foo: 'bar' })
    expect(error.code).toBe('STALE_BASE')
    expect(error.httpStatus).toBe(409)
    expect(error.details).toEqual({ foo: 'bar' })
  })
})

// Make sure unused imports don't trip ts-jest in strict mode
void Form
void FormVersion
void FormSubmission
void FormSubmissionActor
