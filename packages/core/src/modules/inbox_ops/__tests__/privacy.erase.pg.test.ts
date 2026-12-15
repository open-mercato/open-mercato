import { randomUUID } from 'node:crypto'
import { MikroORM, ReflectMetadataProvider } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  InboxDiscrepancy,
  InboxEmail,
  InboxEmailAttachment,
  InboxProposal,
  InboxProposalAction,
  type InboxEmailAttachmentsStatus,
  type InboxEmailStatus,
} from '../data/entities'
import { createInboxOpsPrivacyHandler } from '../lib/privacy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('inbox ops subject erasure of inbound attachments on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'inbox_ops_privacy_test',
        POSTGRES_USER: 'inbox_ops_privacy_test',
        POSTGRES_PASSWORD: 'inbox_ops_privacy_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'inbox_ops_privacy_test',
      user: 'inbox_ops_privacy_test',
      password: 'inbox_ops_privacy_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [InboxEmail, InboxEmailAttachment, InboxProposal, InboxProposalAction, InboxDiscrepancy],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  async function seed(values: { status: InboxEmailStatus; attachmentsStatus: InboxEmailAttachmentsStatus | null }) {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const storedFileId = randomUUID()
    const repointedFileId = randomUUID()
    const email = em.create(InboxEmail, {
      ...scope,
      forwardedByAddress: 'jan@example.test',
      toAddress: 'ops@example.test',
      subject: 'Offer',
      receivedAt: new Date(),
      status: values.status,
      isActive: true,
      attachmentIds: [storedFileId],
      attachmentsStatus: values.attachmentsStatus,
      attachmentsClaimToken: values.attachmentsStatus === 'processing' ? randomUUID() : null,
    })
    await em.flush()
    const part = (partKey: string, status: InboxEmailAttachment['status'], attachmentId: string | null) => em.create(InboxEmailAttachment, {
      ...scope,
      inboxEmailId: email.id,
      partKey,
      fileName: `${partKey}.pdf`,
      declaredMimeType: 'application/pdf',
      sizeBytes: 3,
      disposition: 'attachment',
      status,
      attachmentId,
      extractedText: status === 'stored' ? 'text' : null,
    })
    part('resend:stored', 'stored', storedFileId)
    part('resend:repointed', 'released', repointedFileId)
    part('resend:pending', 'pending', null)
    await em.flush()
    return {
      request: { scope, lookup: { emails: ['jan@example.test'] } },
      emailId: email.id,
      storedFileId,
      repointedFileId,
    }
  }

  async function readEmail(id: string): Promise<InboxEmail> {
    return orm.em.fork().findOneOrFail(InboxEmail, { id })
  }

  it('fences a running ingest, fails the email waiting on it and deletes only files inbox_ops still owns', async () => {
    const { request, emailId, storedFileId } = await seed({ status: 'received', attachmentsStatus: 'processing' })
    const handler = createInboxOpsPrivacyHandler(orm.em.fork())

    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })

    expect(result.filesToDelete).toEqual([storedFileId])
    const email = await readEmail(emailId)
    expect(email).toMatchObject({
      status: 'failed',
      attachmentsStatus: 'completed',
      attachmentsClaimToken: null,
      attachmentIds: null,
      subject: '',
      forwardedByAddress: '',
    })
    const parts = await orm.em.fork().find(InboxEmailAttachment, { inboxEmailId: emailId }, { orderBy: { partKey: 'asc' } })
    expect(parts.map((row) => [row.partKey, row.status, row.fileName, row.extractedText])).toEqual([
      ['resend:pending', 'released', null, null],
      ['resend:repointed', 'released', null, null],
      ['resend:stored', 'released', null, null],
    ])
  })

  it('deletes the stored parts of a soft-deleted email whose release has not run, but not its mirrored ids', async () => {
    const { request, emailId, storedFileId, repointedFileId } = await seed({ status: 'processed', attachmentsStatus: 'completed' })
    await orm.em.fork().nativeUpdate(InboxEmail, { id: emailId }, { deletedAt: new Date(), attachmentIds: [storedFileId, repointedFileId] })
    const handler = createInboxOpsPrivacyHandler(orm.em.fork())

    expect((await handler.exportSubject(request)).files).toEqual([{ attachmentId: storedFileId, fileName: `inbox-attachment-${storedFileId}` }])
    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })

    expect(result.filesToDelete).toEqual([storedFileId])
    expect(await orm.em.fork().count(InboxEmailAttachment, { inboxEmailId: emailId, status: { $ne: 'released' } })).toBe(0)
  })

  it('keeps the processing status of an email whose ingest already finished', async () => {
    const { request, emailId } = await seed({ status: 'processed', attachmentsStatus: 'completed' })
    await createInboxOpsPrivacyHandler(orm.em.fork()).eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(await readEmail(emailId)).toMatchObject({ status: 'processed', attachmentsStatus: 'completed' })
  })

  it('leaves the attachment status of an email without inbound attachments null', async () => {
    const { request, emailId } = await seed({ status: 'received', attachmentsStatus: null })
    await createInboxOpsPrivacyHandler(orm.em.fork()).eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(await readEmail(emailId)).toMatchObject({ status: 'received', attachmentsStatus: null })
  })
})
