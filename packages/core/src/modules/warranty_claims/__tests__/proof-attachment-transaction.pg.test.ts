import { randomUUID } from 'node:crypto'
import { createContainer, asValue } from 'awilix'
import { MikroORM, ReflectMetadataProvider } from '@mikro-orm/postgresql'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { Attachment, AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import { DefaultAttachmentService } from '@open-mercato/core/modules/attachments/lib/attachment-service'
import { registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
import { createAttachmentAccessContext } from '@open-mercato/core/modules/attachments/lib/access-runner'
import { withUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import {
  WarrantyClaim,
  WarrantyClaimEvent,
  WarrantyClaimLine,
  WarrantyClaimRegistration,
  WarrantyClaimReturnLabelOperation,
} from '../data/entities'
import { claimProofAttachmentForRegistration } from '../lib/proofAttachmentAccess'
import { createWarrantyClaimsPrivacyHandler } from '../lib/privacy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const REGISTRATION_ENTITY_ID = 'warranty_claims:warranty_claim_registration'
const PARTITION_CODE = 'privateAttachments'
const translate = (_key: string, fallback?: string) => fallback ?? _key

describeWithPostgres('warranty registration proof attachment transactional atomicity on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'warranty_proof_test',
        POSTGRES_USER: 'warranty_proof_test',
        POSTGRES_PASSWORD: 'warranty_proof_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'warranty_proof_test',
      user: 'warranty_proof_test',
      password: 'warranty_proof_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [
        Attachment,
        AttachmentPartition,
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

  afterEach(() => {
    registerAttachmentAccessResolvers([])
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  async function seedScope() {
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const customerId = randomUUID()
    const auth = { sub: userId, tenantId, orgId: organizationId }

    const partition = em.create(AttachmentPartition, {
      code: PARTITION_CODE,
      title: 'Private Attachments',
      isPublic: false,
      tenantId,
      organizationId,
      storageDriver: 'local',
    })
    em.persist(partition)
    await em.flush()

    return {
      scope: { tenantId, organizationId },
      auth,
      customerId,
    }
  }

  async function createDraftAttachment(
    scope: { tenantId: string; organizationId: string },
    auth: { sub: string; tenantId: string; orgId: string },
    draftRecordId: string = randomUUID(),
    extraAssignments: Array<{ type: string; id: string }> = [],
  ): Promise<Attachment> {
    const em = orm.em.fork()
    const row = em.create(Attachment, {
      entityId: REGISTRATION_ENTITY_ID,
      recordId: draftRecordId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      partitionCode: PARTITION_CODE,
      fileName: `proof-${draftRecordId.slice(0, 8)}.png`,
      mimeType: 'image/png',
      fileSize: 128,
      storageDriver: 'local',
      storagePath: `org_${scope.organizationId}/tenant_${scope.tenantId}/${draftRecordId}.png`,
      url: `/api/attachments/file/${draftRecordId}`,
      storageMetadata: withUploadProvenance(
        {
          assignments: [
            { type: REGISTRATION_ENTITY_ID, id: draftRecordId },
            ...extraAssignments,
          ],
        },
        auth,
      ),
    })
    em.persist(row)
    await em.flush()
    return row
  }

  function createRequestContainer(
    em: EntityManager,
    features: string[] = [
      'warranty_claims.registration.view',
      'warranty_claims.registration.manage',
      'attachments.view',
      'attachments.manage',
    ],
  ) {
    const container = createContainer()
    const rbacService = {
      loadAcl: async () => ({ isSuperAdmin: false, organizations: null }),
      getEffectiveFeatures: async () => features,
    }
    const attachmentService = new DefaultAttachmentService(
      em,
      {} as never,
      null,
      () => createAttachmentAccessContext(container),
    )
    container.register({
      em: asValue(em),
      rbacService: asValue(rbacService),
      attachmentService: asValue(attachmentService),
    })
    return { container, attachmentService }
  }

  it('B1: serializes concurrent duplicate claims and preserves a later valid proof replacement Y when a delayed claim for X fails', async () => {
    const { scope, auth, customerId } = await seedScope()
    const draftX = await createDraftAttachment(scope, auth)
    const draftY = await createDraftAttachment(scope, auth)

    // 1. Two concurrent registration creates race to claim the same draft attachment X
    const runCreate = async (serialNumber: string) => {
      const em = orm.em.fork()
      const { container } = createRequestContainer(em)
      return em.transactional(async (tx) => {
        const reg = tx.create(WarrantyClaimRegistration, {
          ...scope,
          customerId,
          serialNumber,
          proofAttachmentId: draftX.id,
        })
        await tx.persist(reg).flush()
        await claimProofAttachmentForRegistration(tx, { auth, container }, scope, reg.id, draftX.id, translate)
        return reg.id
      })
    }

    const [first, second] = await Promise.allSettled([
      runCreate(`SER-RACE-1-${randomUUID().slice(0, 6)}`),
      runCreate(`SER-RACE-2-${randomUUID().slice(0, 6)}`),
    ])

    const fulfilled = [first, second].filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled')
    const rejected = [first, second].filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toBeInstanceOf(CrudHttpError)
    expect((rejected[0].reason as CrudHttpError).status).toBe(403)

    const winnerRegId = fulfilled[0].value
    const verifyRaceEm = orm.em.fork()
    const committedRegs = await verifyRaceEm.find(WarrantyClaimRegistration, { ...scope })
    expect(committedRegs).toHaveLength(1)
    expect(committedRegs[0].id).toBe(winnerRegId)
    const claimedX = await verifyRaceEm.findOneOrFail(Attachment, { id: draftX.id })
    expect(claimedX.recordId).toBe(winnerRegId)

    // 2. Existing registration R2 validly claims replacement Y, then a delayed/duplicate update trying to claim X fails
    const reg2Em = orm.em.fork()
    const reg2 = reg2Em.create(WarrantyClaimRegistration, {
      ...scope,
      customerId,
      serialNumber: `SER-TARGET-${randomUUID().slice(0, 6)}`,
      proofAttachmentId: null,
    })
    await reg2Em.persist(reg2).flush()

    // Valid update binds Y to R2
    const updateYEm = orm.em.fork()
    const { container: updateYContainer } = createRequestContainer(updateYEm)
    await updateYEm.transactional(async (tx) => {
      const target = await tx.findOneOrFail(WarrantyClaimRegistration, { id: reg2.id, ...scope })
      target.proofAttachmentId = draftY.id
      await tx.flush()
      await claimProofAttachmentForRegistration(tx, { auth, container: updateYContainer }, scope, target.id, draftY.id, translate)
    })

    const afterY = await orm.em.fork().findOneOrFail(WarrantyClaimRegistration, { id: reg2.id })
    expect(afterY.proofAttachmentId).toBe(draftY.id)
    const updatedAtAfterY = afterY.updatedAt.toISOString()

    // Delayed/duplicate update tries to bind X (already owned by winnerRegId) to R2 — must fail and leave Y untouched
    const delayedXEm = orm.em.fork()
    const { container: delayedXContainer } = createRequestContainer(delayedXEm)
    await expect(
      delayedXEm.transactional(async (tx) => {
        const target = await tx.findOneOrFail(WarrantyClaimRegistration, { id: reg2.id, ...scope })
        target.proofAttachmentId = draftX.id
        await tx.flush()
        await claimProofAttachmentForRegistration(tx, { auth, container: delayedXContainer }, scope, target.id, draftX.id, translate)
      }),
    ).rejects.toMatchObject({ status: 403 })

    const verifyFinalEm = orm.em.fork()
    const finalReg2 = await verifyFinalEm.findOneOrFail(WarrantyClaimRegistration, { id: reg2.id })
    expect(finalReg2.proofAttachmentId).toBe(draftY.id)
    expect(finalReg2.updatedAt.toISOString()).toBe(updatedAtAfterY)
    const finalY = await verifyFinalEm.findOneOrFail(Attachment, { id: draftY.id })
    expect(finalY.recordId).toBe(reg2.id)
  })

  it('B2: enforces destination-denying resolvers and mid-flight policy/assignment changes inside the locked reassignment transaction', async () => {
    const { scope, auth, customerId } = await seedScope()
    const draftId = randomUUID()
    const draftAtt = await createDraftAttachment(scope, auth, draftId)

    // 1. Resolver allows the draft source, but denies the persisted destination registration
    registerAttachmentAccessResolvers([{
      moduleId: 'warranty_claims',
      resolvers: [{
        id: 'warranty_claims.test-destination-gate',
        targetPartition: '*',
        targetEntity: REGISTRATION_ENTITY_ID,
        resolve: async ({ attachment }) => (
          attachment.recordId === draftId
            ? { ok: true }
            : { ok: false, status: 403, reason: 'destination_registration_denied' }
        ),
      }],
    }])

    const denyDestEm = orm.em.fork()
    const { container: denyDestContainer } = createRequestContainer(denyDestEm)
    await expect(
      denyDestEm.transactional(async (tx) => {
        const reg = tx.create(WarrantyClaimRegistration, {
          ...scope,
          customerId,
          serialNumber: `SER-DEST-DENY-${randomUUID().slice(0, 6)}`,
          proofAttachmentId: draftAtt.id,
        })
        await tx.persist(reg).flush()
        await claimProofAttachmentForRegistration(tx, { auth, container: denyDestContainer }, scope, reg.id, draftAtt.id, translate)
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Registration insert rolled back and attachment remains on draftId
    const verifyDestEm = orm.em.fork()
    expect(await verifyDestEm.count(WarrantyClaimRegistration, { ...scope })).toBe(0)
    expect((await verifyDestEm.findOneOrFail(Attachment, { id: draftAtt.id })).recordId).toBe(draftId)

    // 2. Policy/assignment changes between preflight and the locked move:
    // add a restricted assignment to the attachment before the transaction locks it
    let restrictLockedMove = false
    registerAttachmentAccessResolvers([{
      moduleId: 'warranty_claims',
      resolvers: [{
        id: 'warranty_claims.test-midflight-assignment-gate',
        targetPartition: '*',
        targetEntity: REGISTRATION_ENTITY_ID,
        resolve: async ({ targets }) => {
          if (restrictLockedMove && targets.some((t) => t.entityId === 'documents:document')) {
            return { ok: false, status: 403, reason: 'restricted_parent_added_midflight' }
          }
          return { ok: true }
        },
      }],
    }])

    // Mutate committed attachment assignments after any preflight would have run
    const mutateEm = orm.em.fork()
    const committedDraft = await mutateEm.findOneOrFail(Attachment, { id: draftAtt.id })
    committedDraft.storageMetadata = {
      ...(committedDraft.storageMetadata ?? {}),
      assignments: [
        { type: REGISTRATION_ENTITY_ID, id: draftId },
        { type: 'documents:document', id: randomUUID() },
      ],
    }
    await mutateEm.flush()
    restrictLockedMove = true

    const lockedEm = orm.em.fork()
    const { container: lockedContainer } = createRequestContainer(lockedEm)
    await expect(
      lockedEm.transactional(async (tx) => {
        const reg = tx.create(WarrantyClaimRegistration, {
          ...scope,
          customerId,
          serialNumber: `SER-MIDFLIGHT-${randomUUID().slice(0, 6)}`,
          proofAttachmentId: draftAtt.id,
        })
        await tx.persist(reg).flush()
        await claimProofAttachmentForRegistration(tx, { auth, container: lockedContainer }, scope, reg.id, draftAtt.id, translate)
      }),
    ).rejects.toMatchObject({ status: 403 })

    const verifyMidflightEm = orm.em.fork()
    expect(await verifyMidflightEm.count(WarrantyClaimRegistration, { ...scope })).toBe(0)
    expect((await verifyMidflightEm.findOneOrFail(Attachment, { id: draftAtt.id })).recordId).toBe(draftId)
  })

  it('M1: rolls back registration create and update on rebind failure so no committed registration holds a privacy-untracked draft proof', async () => {
    const { scope, auth, customerId } = await seedScope()
    const draftA = await createDraftAttachment(scope, auth)
    const draftB = await createDraftAttachment(scope, auth)
    const injectedError = new Error('injected attachment commit failure')

    // 1. Failure-injected create must roll back completely
    const failCreateEm = orm.em.fork()
    const failCreateContainer = createContainer()
    failCreateContainer.register({
      em: asValue(failCreateEm),
      attachmentService: asValue({
        reassignScopedAttachments: async () => {
          throw injectedError
        },
      }),
    })

    await expect(
      failCreateEm.transactional(async (tx) => {
        const reg = tx.create(WarrantyClaimRegistration, {
          ...scope,
          customerId,
          serialNumber: `SER-FAIL-CREATE-${randomUUID().slice(0, 6)}`,
          proofAttachmentId: draftA.id,
        })
        await tx.persist(reg).flush()
        await claimProofAttachmentForRegistration(tx, { auth, container: failCreateContainer }, scope, reg.id, draftA.id, translate)
      }),
    ).rejects.toBe(injectedError)

    expect(await orm.em.fork().count(WarrantyClaimRegistration, { ...scope })).toBe(0)
    expect((await orm.em.fork().findOneOrFail(Attachment, { id: draftA.id })).recordId).not.toBeNull()

    // 2. Valid create commits registration + rebinds draftA so GDPR privacy count sees it
    const okCreateEm = orm.em.fork()
    const { container: okContainer, attachmentService: okService } = createRequestContainer(okCreateEm)
    const createdRegId = await okCreateEm.transactional(async (tx) => {
      const reg = tx.create(WarrantyClaimRegistration, {
        ...scope,
        customerId,
        serialNumber: `SER-OK-CREATE-${randomUUID().slice(0, 6)}`,
        proofAttachmentId: draftA.id,
      })
      await tx.persist(reg).flush()
      await claimProofAttachmentForRegistration(tx, { auth, container: okContainer }, scope, reg.id, draftA.id, translate)
      return reg.id
    })

    const privacyHandler = createWarrantyClaimsPrivacyHandler({
      em: orm.em.fork(),
      attachmentService: okService,
    })
    const countBeforeFailedUpdate = await privacyHandler.countSubject({
      scope,
      subject: { kind: 'customers:person', id: customerId },
      lookup: {},
    })
    expect(countBeforeFailedUpdate.files).toBe(1)

    // 3. Failure-injected update to draftB must roll back completely, keeping draftA tracked
    const failUpdateEm = orm.em.fork()
    const failUpdateContainer = createContainer()
    failUpdateContainer.register({
      em: asValue(failUpdateEm),
      attachmentService: asValue({
        reassignScopedAttachments: async () => {
          throw injectedError
        },
      }),
    })

    await expect(
      failUpdateEm.transactional(async (tx) => {
        const reg = await tx.findOneOrFail(WarrantyClaimRegistration, { id: createdRegId, ...scope })
        reg.proofAttachmentId = draftB.id
        await tx.flush()
        await claimProofAttachmentForRegistration(tx, { auth, container: failUpdateContainer }, scope, reg.id, draftB.id, translate)
      }),
    ).rejects.toBe(injectedError)

    const verifyAfterFailEm = orm.em.fork()
    const regAfterFail = await verifyAfterFailEm.findOneOrFail(WarrantyClaimRegistration, { id: createdRegId })
    expect(regAfterFail.proofAttachmentId).toBe(draftA.id)
    const countAfterFailedUpdate = await privacyHandler.countSubject({
      scope,
      subject: { kind: 'customers:person', id: customerId },
      lookup: {},
    })
    expect(countAfterFailedUpdate.files).toBe(1)
  })
})
