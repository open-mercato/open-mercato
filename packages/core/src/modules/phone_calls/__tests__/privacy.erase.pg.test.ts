import { randomUUID } from 'node:crypto'
import { MikroORM, ReflectMetadataProvider } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { PhoneCall, PhoneCallParticipant, PhoneCallTranscriptVersion } from '../data/entities'
import { createPhoneCallsPrivacyHandler } from '../lib/privacy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('phone call subject hard deletion on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'phone_calls_privacy_test',
        POSTGRES_USER: 'phone_calls_privacy_test',
        POSTGRES_PASSWORD: 'phone_calls_privacy_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'phone_calls_privacy_test',
      user: 'phone_calls_privacy_test',
      password: 'phone_calls_privacy_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [PhoneCall, PhoneCallParticipant, PhoneCallTranscriptVersion],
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
    const call = em.create(PhoneCall, {
      ...scope,
      providerKey: 'fixture',
      externalCallId: randomUUID(),
      direction: 'inbound',
      status: 'completed',
      deletedAt: new Date(),
    })
    await em.flush()
    em.create(PhoneCallParticipant, {
      ...scope,
      phoneCallId: call.id,
      role: 'caller',
      metadata: { personId: subject.id },
    })
    if (shared) {
      em.create(PhoneCallParticipant, {
        ...scope,
        phoneCallId: call.id,
        role: 'callee',
        email: 'other@example.invalid',
      })
    }
    em.create(PhoneCallTranscriptVersion, {
      ...scope,
      phoneCallId: call.id,
      version: 1,
      providerKey: 'fixture',
      segments: [],
      text: 'transcript text',
      segmentCount: 0,
      contentHash: randomUUID(),
    })
    await em.flush()
    return { request: { scope, subject, lookup: {} }, call }
  }

  it('physically deletes a sole-subject call, its participants and transcripts, and replays without effects', async () => {
    const { request, call } = await seed()
    const unrelated = await seed()
    const handler = createPhoneCallsPrivacyHandler(orm.em.fork())
    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(preview.deleted).toBe(3)
    expect(await orm.em.fork().count(PhoneCall, { id: call.id })).toBe(1)
    expect(await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })).toEqual(preview)
    const verification = orm.em.fork()
    expect(await verification.count(PhoneCall, { id: call.id })).toBe(0)
    expect(await verification.count(PhoneCallParticipant, { phoneCallId: call.id })).toBe(0)
    expect(await verification.count(PhoneCallTranscriptVersion, { phoneCallId: call.id })).toBe(0)
    expect(await verification.count(PhoneCallTranscriptVersion, { phoneCallId: unrelated.call.id })).toBe(1)
    expect(await verification.count(PhoneCall, { id: unrelated.call.id })).toBe(1)
    expect(await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' }))
      .toMatchObject({ deleted: 0, blockers: [] })
  })

  it('retains shared calls and protects both participant rows', async () => {
    const { request, call } = await seed(true)
    const handler = createPhoneCallsPrivacyHandler(orm.em.fork())
    expect(await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' }))
      .toMatchObject({ deleted: 0, blockers: [{ reason: 'other_party', requiresRootRef: request.subject }] })
    expect(await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true }))
      .toMatchObject({ deleted: 0, retained: [{ reason: 'other_party', requiresRootRef: request.subject }] })
    expect(await orm.em.fork().count(PhoneCallParticipant, { phoneCallId: call.id })).toBe(2)
    expect(await orm.em.fork().count(PhoneCallTranscriptVersion, { phoneCallId: call.id })).toBe(1)
  })
})
