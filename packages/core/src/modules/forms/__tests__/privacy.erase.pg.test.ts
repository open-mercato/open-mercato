import { randomUUID } from 'node:crypto'
import { MikroORM, ReflectMetadataProvider } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  FormAccessAudit,
  FormAttachment,
  FormConsentRecord,
  FormInvitation,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
} from '../data/entities'
import { createFormsPrivacyHandler } from '../lib/privacy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('forms subject hard deletion on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'forms_privacy_test',
        POSTGRES_USER: 'forms_privacy_test',
        POSTGRES_PASSWORD: 'forms_privacy_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'forms_privacy_test',
      user: 'forms_privacy_test',
      password: 'forms_privacy_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [
        FormAccessAudit,
        FormAttachment,
        FormConsentRecord,
        FormInvitation,
        FormSubmission,
        FormSubmissionActor,
        FormSubmissionRevision,
      ],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  async function seed(shared = false) {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person', id: randomUUID() }
    const submission = em.create(FormSubmission, {
      ...scope,
      subjectId: subject.id,
      subjectType: subject.kind,
      formVersionId: randomUUID(),
      startedBy: subject.id,
      deletedAt: new Date(),
    })
    await em.flush()
    const revision = em.create(FormSubmissionRevision, {
      submissionId: submission.id,
      organizationId: scope.organizationId,
      revisionNumber: 1,
      data: Buffer.from('opaque encrypted bytes'),
      savedBy: subject.id,
      savedByRole: 'respondent',
      encryptionKeyVersion: 1,
    })
    em.create(FormSubmissionActor, {
      submissionId: submission.id,
      organizationId: scope.organizationId,
      userId: shared ? randomUUID() : subject.id,
      role: 'respondent',
    })
    await em.flush()
    return { request: { scope, subject, lookup: {} }, submission, revision }
  }

  it('physically deletes scoped soft-deleted submissions and revisions and safely retries', async () => {
    const { request, submission, revision } = await seed()
    const unrelated = await seed()
    const handler = createFormsPrivacyHandler(orm.em.fork())
    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(preview.deleted).toBe(3)
    expect(await orm.em.fork().count(FormSubmission, { id: submission.id })).toBe(1)
    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(result).toEqual(preview)
    const verification = orm.em.fork()
    expect(await verification.count(FormSubmission, { id: submission.id })).toBe(0)
    expect(await verification.count(FormSubmissionRevision, { id: revision.id })).toBe(0)
    expect(await verification.count(FormSubmissionActor, { submissionId: submission.id })).toBe(0)
    expect(await verification.count(FormSubmission, { id: unrelated.submission.id })).toBe(1)
    const replay = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(replay).toMatchObject({ deleted: 0, anonymized: 0, blockers: [], filesToDelete: [] })
  })

  it('refuses deletion when a second respondent is linked and leaves the revision intact', async () => {
    const { request, submission, revision } = await seed(true)
    const handler = createFormsPrivacyHandler(orm.em.fork())
    const blocked = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(blocked.blockers).toEqual([expect.objectContaining({
      reason: 'other_party',
      requiresRootRef: request.subject,
    })])
    const verification = orm.em.fork()
    expect(await verification.count(FormSubmission, { id: submission.id })).toBe(1)
    expect(await verification.count(FormSubmissionRevision, { id: revision.id })).toBe(1)
  })
})
