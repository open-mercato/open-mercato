import { randomUUID } from 'node:crypto'
import { encryptWithAesGcm, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { MikroORM, ReflectMetadataProvider } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  WarrantyClaim,
  WarrantyClaimEvent,
  WarrantyClaimLine,
  WarrantyClaimRegistration,
  WarrantyClaimReturnLabelOperation,
} from '../data/entities'
import { createWarrantyClaimsPrivacyHandler } from '../lib/privacy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('warranty claim hard deletion on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'warranty_test', POSTGRES_USER: 'warranty_test', POSTGRES_PASSWORD: 'warranty_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'warranty_test',
      user: 'warranty_test',
      password: 'warranty_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [
        WarrantyClaim,
        WarrantyClaimLine,
        WarrantyClaimEvent,
        WarrantyClaimRegistration,
        WarrantyClaimReturnLabelOperation,
        EncryptionMap,
      ],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  async function seed(options: { shared?: boolean; commercial?: boolean } = {}) {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person', id: randomUUID() }
    const claim = em.create(WarrantyClaim, {
      ...scope,
      claimNumber: randomUUID(),
      claimType: 'warranty',
      status: 'closed',
      customerId: subject.id,
      contactEmail: 'owner@example.invalid',
      ...(options.commercial ? { orderId: randomUUID() } : {}),
    })
    const line = em.create(WarrantyClaimLine, { ...scope, claim, lineNo: 1, faultDescription: 'fixture' })
    const event = em.create(WarrantyClaimEvent, {
      ...scope,
      claim,
      kind: 'comment',
      body: 'Private warranty note',
      actorCustomerId: options.shared ? randomUUID() : subject.id,
    })
    await em.flush()
    return { request: { scope, subject, lookup: {} }, claim, line, event }
  }

  it('deletes a sole-subject closed claim and its dependent rows, then replays without effects', async () => {
    const { request, claim, line, event } = await seed()
    const unrelated = await seed()
    const handler = createWarrantyClaimsPrivacyHandler({ em: orm.em.fork() })
    const preview = await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: true })

    expect(preview).toMatchObject({ deleted: 3, anonymized: 0, blockers: [] })
    expect(await orm.em.fork().count(WarrantyClaim, { id: claim.id })).toBe(1)
    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false })).toEqual(preview)

    const verification = orm.em.fork()
    expect(await verification.count(WarrantyClaim, { id: claim.id })).toBe(0)
    expect(await verification.count(WarrantyClaimLine, { id: line.id })).toBe(0)
    expect(await verification.count(WarrantyClaimEvent, { id: event.id })).toBe(0)
    expect(await verification.count(WarrantyClaim, { id: unrelated.claim.id })).toBe(1)
    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false }))
      .toMatchObject({ deleted: 0, blockers: [] })
  })

  it('refuses strict deletion of a linked commercial claim and scrubs it on fallback', async () => {
    const { request, claim } = await seed({ commercial: true })
    const handler = createWarrantyClaimsPrivacyHandler({ em: orm.em.fork() })

    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false }))
      .toMatchObject({ deleted: 0, blockers: [{ canFallbackAnonymize: true }] })
    expect(await orm.em.fork().findOneOrFail(WarrantyClaim, claim.id))
      .toMatchObject({ customerId: request.subject.id, orderId: claim.orderId })
    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false, fallbackToAnonymize: true }))
      .toMatchObject({ deleted: 0, anonymized: 3, retained: [{ reason: 'other_party' }], blockers: [] })
    expect(await orm.em.fork().findOneOrFail(WarrantyClaim, claim.id))
      .toMatchObject({ customerId: null, contactEmail: null, orderId: claim.orderId })
  })

  it('preserves a closed source claim referenced by another customer’s claim', async () => {
    const { request, claim } = await seed()
    const fixture = orm.em.fork()
    const otherCustomer = randomUUID()
    const linkedClaim = fixture.create(WarrantyClaim, {
      ...request.scope,
      claimNumber: randomUUID(),
      claimType: 'warranty',
      status: 'closed',
      customerId: otherCustomer,
      sourceClaimId: claim.id,
    })
    await fixture.flush()
    const handler = createWarrantyClaimsPrivacyHandler({ em: orm.em.fork() })

    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: true }))
      .toMatchObject({ deleted: 0, blockers: [{ canFallbackAnonymize: true }] })
    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false, fallbackToAnonymize: true }))
      .toMatchObject({ deleted: 0, anonymized: 3, retained: [{ reason: 'other_party' }], blockers: [] })

    const verification = orm.em.fork()
    expect(await verification.findOneOrFail(WarrantyClaim, claim.id))
      .toMatchObject({ customerId: null, contactEmail: null })
    expect(await verification.findOneOrFail(WarrantyClaim, linkedClaim.id))
      .toMatchObject({ customerId: otherCustomer, sourceClaimId: claim.id })
  })

  it('resolves encrypted contact data and scrubs encrypted claim, line, and event columns', async () => {
    const { request, claim, line, event } = await seed()
    const { scope } = request
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: randomUUID(),
      VAULT_ADDR: '',
    })
    resetKmsServiceForTests()
    registerEntityIds({
      warranty_claims: {
        warranty_claim: 'warranty_claims:warranty_claim',
        warranty_claim_line: 'warranty_claims:warranty_claim_line',
        warranty_claim_event: 'warranty_claims:warranty_claim_event',
      },
    })
    try {
      const tenantDek = await createKmsService().getTenantDek(scope.tenantId)
      if (!tenantDek) throw new Error('[internal] Warranty fixture encryption key is unavailable')
      const { key } = tenantDek
      const fixture = orm.em.fork()
      for (const [entityId, field] of [
        ['warranty_claims:warranty_claim', 'contact_email'],
        ['warranty_claims:warranty_claim_line', 'fault_description'],
        ['warranty_claims:warranty_claim_event', 'body'],
      ]) {
        fixture.create(EncryptionMap, { ...scope, entityId, fieldsJson: [{ field }] })
      }
      await fixture.flush()
      const email = 'owner@example.invalid'
      const contactCiphertext = encryptWithAesGcm(email, key).value
      await fixture.nativeUpdate(WarrantyClaim, claim.id, { contactEmail: contactCiphertext })
      await fixture.nativeUpdate(WarrantyClaimLine, line.id, { faultDescription: encryptWithAesGcm('Private line', key).value })
      await fixture.nativeUpdate(WarrantyClaimEvent, event.id, { body: encryptWithAesGcm('Private event', key).value })
      const before = orm.em.fork()
      expect(looksLikeEncryptedPayload((await before.findOneOrFail(WarrantyClaim, claim.id)).contactEmail)).toBe(true)
      const [decrypted] = await findWithDecryption(orm.em.fork(), WarrantyClaim, { ...scope, id: claim.id }, undefined, scope)
      expect(decrypted.contactEmail).toBe(email)

      const handler = createWarrantyClaimsPrivacyHandler({ em: orm.em.fork() })
      const erasureRequest = { ...request, lookup: { emails: [email] } }
      const result = await handler.eraseSubject!(erasureRequest, { mode: 'anonymize', dryRun: false })
      expect(result).toMatchObject({ deleted: 0, anonymized: 3, blockers: [] })

      const verification = orm.em.fork()
      expect(await verification.findOneOrFail(WarrantyClaim, claim.id)).toMatchObject({ contactEmail: null })
      expect(await verification.findOneOrFail(WarrantyClaimLine, line.id)).toMatchObject({ faultDescription: null })
      expect(await verification.findOneOrFail(WarrantyClaimEvent, event.id)).toMatchObject({ body: null })
    } finally {
      env.restore()
      resetKmsServiceForTests()
    }
  })

  it('preserves a shared claim and reports the surviving root during fallback', async () => {
    const { request, claim, event } = await seed({ shared: true })
    const handler = createWarrantyClaimsPrivacyHandler({ em: orm.em.fork() })

    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false }))
      .toMatchObject({ blockers: [{ reason: 'other_party', requiresRootRef: request.subject }] })
    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false, fallbackToAnonymize: true }))
      .toMatchObject({
        deleted: 0, anonymized: 0, blockers: [], retained: [{ reason: 'other_party', requiresRootRef: request.subject }],
      })
    expect(await orm.em.fork().count(WarrantyClaim, { id: claim.id })).toBe(1)
    expect(await orm.em.fork().findOneOrFail(WarrantyClaimEvent, event.id))
      .toMatchObject({ actorCustomerId: event.actorCustomerId, body: event.body })
  })
})
