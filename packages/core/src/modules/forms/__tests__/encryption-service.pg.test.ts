/**
 * Real PostgreSQL concurrency regression for FormsEncryptionService initial key
 * creation (`forms_encryption_key_org_version_unique`).
 *
 * Run with:
 *   OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core jest src/modules/forms/__tests__/encryption-service.pg.test.ts
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  Form,
  FormsEncryptionKey,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
  FormVersion,
} from '../data/entities'
import { defaultFieldTypeRegistry } from '../schema/field-type-registry'
import { DevDeterministicKmsAdapter, FormsEncryptionService } from '../services/encryption-service'
import { FormVersionCompiler } from '../services/form-version-compiler'
import { RolePolicyService } from '../services/role-policy-service'
import { SubmissionService } from '../services/submission-service'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('FormsEncryptionService concurrent initial key initialization on PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'forms_enc_concurrency_test',
        POSTGRES_USER: 'forms_enc_concurrency_test',
        POSTGRES_PASSWORD: 'forms_enc_concurrency_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'forms_enc_concurrency_test',
      user: 'forms_enc_concurrency_test',
      password: 'forms_enc_concurrency_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [
        Form,
        FormVersion,
        FormSubmission,
        FormSubmissionActor,
        FormSubmissionRevision,
        FormsEncryptionKey,
      ],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  const kms = new DevDeterministicKmsAdapter('forms-enc-concurrency-pg-kms')

  it('initializes version 1 safely under concurrent first encrypt calls on a fresh organization', async () => {
    const orgId = randomUUID()
    const concurrency = 8

    const results = await Promise.all(
      Array.from({ length: concurrency }, async (_, index) => {
        const requestEm = orm.em.fork()
        const service = new FormsEncryptionService({
          emFactory: () => requestEm,
          kmsAdapter: kms,
        })
        const plaintext = Buffer.from(JSON.stringify({ slot: index, orgId }), 'utf8')
        const ciphertext = await service.encrypt(orgId, plaintext)
        const keyVersion = await service.currentKeyVersion(orgId)
        return { index, plaintext, ciphertext, keyVersion }
      }),
    )

    const keys = await orm.em.fork().find(FormsEncryptionKey, { organizationId: orgId })
    expect(keys).toHaveLength(1)
    expect(keys[0]?.keyVersion).toBe(1)

    const verifier = new FormsEncryptionService({
      emFactory: () => orm.em.fork(),
      kmsAdapter: kms,
    })
    for (const entry of results) {
      expect(entry.keyVersion).toBe(1)
      const decrypted = await verifier.decrypt(orgId, entry.ciphertext)
      expect(decrypted.toString('utf8')).toBe(entry.plaintext.toString('utf8'))
    }
  })

  it('supports concurrent SubmissionService.start requests on a fresh organization without unique-key failures', async () => {
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const authorId = randomUUID()
    const formKey = `concurrent-start-${randomUUID().slice(0, 8)}`

    const seedEm = orm.em.fork()
    const formId = randomUUID()
    const versionId = randomUUID()
    const schema = {
      type: 'object',
      'x-om-roles': ['participant'],
      properties: {
        full_name: {
          type: 'string',
          'x-om-type': 'text',
          'x-om-editable-by': ['participant'],
          'x-om-visible-to': ['participant'],
        },
      },
    }
    seedEm.persist(
      seedEm.create(Form, {
        id: formId,
        organizationId: orgId,
        tenantId,
        key: formKey,
        name: 'Concurrent Start Form',
        status: 'active',
        currentPublishedVersionId: versionId,
        defaultLocale: 'en',
        supportedLocales: ['en'],
        createdBy: authorId,
      }),
    )
    seedEm.persist(
      seedEm.create(FormVersion, {
        id: versionId,
        formId,
        organizationId: orgId,
        tenantId,
        versionNumber: 1,
        status: 'published',
        schema,
        uiSchema: {},
        roles: ['participant'],
        schemaHash: 'concurrent-start-hash',
        registryVersion: defaultFieldTypeRegistry.getRegistryVersion(),
        publishedAt: new Date(),
        publishedBy: authorId,
      }),
    )
    await seedEm.flush()

    const compiler = new FormVersionCompiler({ registry: defaultFieldTypeRegistry })
    const rolePolicy = new RolePolicyService()
    const started = await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        const requestEm = orm.em.fork()
        const encryptionService = new FormsEncryptionService({
          emFactory: () => requestEm,
          kmsAdapter: kms,
        })
        const submissionService = new SubmissionService({
          emFactory: () => requestEm,
          formVersionCompiler: compiler,
          encryptionService,
          rolePolicyService: rolePolicy,
          emitEvent: async () => {},
        })
        const userId = randomUUID()
        return submissionService.start({
          tenantId,
          organizationId: orgId,
          formKey,
          subjectType: 'customer',
          subjectId: userId,
          startedBy: userId,
          initialRole: 'participant',
          prefill: { full_name: `Concurrent User ${index}` },
        })
      }),
    )

    expect(started).toHaveLength(6)
    const keys = await orm.em.fork().find(FormsEncryptionKey, { organizationId: orgId })
    expect(keys).toHaveLength(1)
    expect(keys[0]?.keyVersion).toBe(1)

    const verifier = new FormsEncryptionService({
      emFactory: () => orm.em.fork(),
      kmsAdapter: kms,
    })
    for (const [index, view] of started.entries()) {
      const revision = await orm.em.fork().findOneOrFail(FormSubmissionRevision, { id: view.revision.id })
      expect(revision.encryptionKeyVersion).toBe(1)
      const decoded = JSON.parse((await verifier.decrypt(orgId, revision.data)).toString('utf8'))
      expect(decoded).toEqual({ full_name: `Concurrent User ${index}` })
    }
  })

  it('keeps concurrent caller transactions alive on commit and avoids cache poisoning on rollback', async () => {
    // Part A: tx1 inserts first and commits while tx2 races inside its own transaction.
    const commitOrgId = randomUUID()
    let releaseTx1!: () => void
    const tx1Inserted = new Promise<void>((resolve) => {
      releaseTx1 = resolve
    })
    let allowTx1Commit!: () => void
    const tx1Gate = new Promise<void>((resolve) => {
      allowTx1Commit = resolve
    })

    const tx1Promise = orm.em.fork().transactional(async (tx1) => {
      const enc1 = new FormsEncryptionService({ emFactory: () => tx1, kmsAdapter: kms })
      const ct1 = await enc1.encrypt(commitOrgId, Buffer.from('tx1-committed', 'utf8'))
      releaseTx1()
      await tx1Gate
      return ct1
    })

    await tx1Inserted
    const tx2Promise = orm.em.fork().transactional(async (tx2) => {
      const enc2 = new FormsEncryptionService({ emFactory: () => tx2, kmsAdapter: kms })
      const ct2 = await enc2.encrypt(commitOrgId, Buffer.from('tx2-after-tx1-commit', 'utf8'))
      // Subsequent SQL inside tx2 must succeed (proving transaction was NOT aborted with 25P02).
      const keyVersion = await enc2.currentKeyVersion(commitOrgId)
      expect(keyVersion).toBe(1)
      return ct2
    })

    // Give tx2 a moment to hit ON CONFLICT DO NOTHING and wait on tx1's lock, then commit tx1.
    await new Promise((resolve) => setTimeout(resolve, 100))
    allowTx1Commit()

    const [ct1, ct2] = await Promise.all([tx1Promise, tx2Promise])
    const verifier = new FormsEncryptionService({ emFactory: () => orm.em.fork(), kmsAdapter: kms })
    expect((await verifier.decrypt(commitOrgId, ct1)).toString('utf8')).toBe('tx1-committed')
    expect((await verifier.decrypt(commitOrgId, ct2)).toString('utf8')).toBe('tx2-after-tx1-commit')

    // Part B: tx1 inserts first and ROLLS BACK while tx2 waits; tx2 inserts & commits,
    // and tx1's reused service instance must NOT retain rolled-back DEK in memory.
    const rollbackOrgId = randomUUID()
    let releaseRollbackTx1!: () => void
    const rollbackTx1Inserted = new Promise<void>((resolve) => {
      releaseRollbackTx1 = resolve
    })
    let allowTx1Rollback!: () => void
    const rollbackGate = new Promise<void>((resolve) => {
      allowTx1Rollback = resolve
    })

    let activeEm = orm.em.fork()
    const reusedEnc1 = new FormsEncryptionService({ emFactory: () => activeEm, kmsAdapter: kms })

    const failingTx1 = orm.em.fork().transactional(async (tx1) => {
      activeEm = tx1
      await reusedEnc1.encrypt(rollbackOrgId, Buffer.from('will-roll-back', 'utf8'))
      releaseRollbackTx1()
      await rollbackGate
      throw new Error('intentional rollback')
    }).catch((err: unknown) => err)

    await rollbackTx1Inserted
    const winningTx2 = orm.em.fork().transactional(async (tx2) => {
      const enc2 = new FormsEncryptionService({ emFactory: () => tx2, kmsAdapter: kms })
      return enc2.encrypt(rollbackOrgId, Buffer.from('tx2-won-after-rollback', 'utf8'))
    })

    await new Promise((resolve) => setTimeout(resolve, 100))
    allowTx1Rollback()

    const [tx1Error, tx2Ciphertext] = await Promise.all([failingTx1, winningTx2])
    expect(tx1Error).toBeInstanceOf(Error)

    // Switch reusedEnc1 back to a fresh non-transactional EM: must NOT have cached rolled-back DEK!
    activeEm = orm.em.fork()
    expect((await reusedEnc1.decrypt(rollbackOrgId, tx2Ciphertext)).toString('utf8')).toBe('tx2-won-after-rollback')
    const postRollbackCiphertext = await reusedEnc1.encrypt(rollbackOrgId, Buffer.from('reused-after-rollback', 'utf8'))
    expect((await verifier.decrypt(rollbackOrgId, postRollbackCiphertext)).toString('utf8')).toBe('reused-after-rollback')
  })
})
