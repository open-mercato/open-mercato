import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { createAuditLogsPrivacyHandler } from '@open-mercato/core/modules/audit_logs/lib/privacy'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { EntityIndexRow } from '@open-mercato/core/modules/query_index/data/entities'
import { createQueryIndexPrivacyHandler } from '@open-mercato/core/modules/query_index/lib/privacy'
import {
  StepInstance,
  UserTask,
  WorkflowBranchInstance,
  WorkflowEvent,
  WorkflowInstance,
} from '@open-mercato/core/modules/workflows/data/entities'
import { createWorkflowPrivacyService, createWorkflowsPrivacyHandler } from '@open-mercato/core/modules/workflows/lib/privacy'
import { createAgentDelegationsPrivacyHandler, createAgentOrchestratorPrivacyHandler } from '../../agent_orchestrator/lib/privacy'
import { AgentDelegationGrant, AgentPrincipal, AgentRun, ProcessInstance } from '../../agent_orchestrator/data/entities'
import { RecordLock, RecordLockConflict } from '../../record_locks/data/entities'
import { createRecordLocksPrivacyHandler } from '../../record_locks/lib/privacy'
import {
  KnownDevice,
  MfaChallenge,
  MfaRecoveryCode,
  MfaVerificationState,
  SignInAttempt,
  SignInMfaReceipt,
  SignInNotificationIntent,
  SudoSession,
  UserMfaMethod,
} from '../../security/data/entities'
import { createSecurityPrivacyHandler } from '../../security/lib/privacy'
import { ScimProvisioningLog, SsoIdentity, SsoRoleGrant, SsoUserDeactivation } from '../../sso/data/entities'
import { createSsoPrivacyHandler } from '../../sso/lib/privacy'
import { DataExitRun, type DataExitErasureCheckpoint } from '../data/entities'
import { beginErasureEffects, erasureOwnerReceiptTransaction, isLeaseLost } from '../lib/runStore'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('transactional subject erasure receipts', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'data_exit_receipt_test',
        POSTGRES_USER: 'data_exit_receipt_test',
        POSTGRES_PASSWORD: 'data_exit_receipt_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'data_exit_receipt_test',
      user: 'data_exit_receipt_test',
      password: 'data_exit_receipt_test',
      entities: [
        DataExitRun, RecordLock, RecordLockConflict,
        MfaChallenge, MfaRecoveryCode, MfaVerificationState, SudoSession, UserMfaMethod,
        SignInAttempt, KnownDevice, SignInMfaReceipt, SignInNotificationIntent,
        ScimProvisioningLog, SsoIdentity, SsoRoleGrant, SsoUserDeactivation,
        AgentDelegationGrant, AgentPrincipal, AgentRun, ProcessInstance, StepInstance, UserTask, WorkflowBranchInstance, WorkflowEvent, WorkflowInstance,
        ActionLog, EntityIndexRow,
      ],
    })
    await orm.schema.create()
    await orm.em.execute('create table erasure_owner_fixture (id uuid primary key, tenant_id uuid not null)')
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  async function createRun(tenantId: string, organizationId: string) {
    const em = orm.em.fork()
    const leaseId = randomUUID()
    const run = em.create(DataExitRun, {
      tenantId,
      organizationId,
      leaseId,
      kind: 'subject_delete',
      status: 'running',
      mode: 'plain',
      partSizeBytes: '1024',
    })
    await em.flush()
    const checkpoint: DataExitErasureCheckpoint = {
      version: 1,
      via: 'api',
      lockedSubjects: [],
      escalatedSubjects: [],
      touchedRefs: [],
      deletedRefs: [],
      anonymizedRefs: [],
      filesToDelete: [],
      receiptWatermark: 0,
      cleanupWatermark: 0,
      domainEffectsCommitted: false,
    }
    await beginErasureEffects(em, run.id, checkpoint, leaseId)
    return { em, run, leaseId }
  }

  it('replays committed owner refs for erased security, record lock, SSO, and delegation rows after interrupted checkpointing', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'auth:user' as const, id: randomUUID() }
    const { em, run, leaseId } = await createRun(scope.tenantId, scope.organizationId)
    const method = em.create(UserMfaMethod, { ...scope, userId: subject.id, type: 'totp', isActive: true })
    const createSignInRecords = (tenantId: string) => {
      const userScope = { tenantId, userId: subject.id }
      const sourceAttemptId = randomUUID()
      const occurredAt = new Date()
      const deviceKey = 'fixture-device'
      const attempt = em.create(SignInAttempt, {
        ...userScope,
        organizationId: scope.organizationId,
        sourceAttemptId,
        email: 'fixture@example.com',
        emailHash: 'fixture-email-hash',
        result: 'success',
        deviceType: 'desktop',
        deviceKey,
        occurredAt,
      })
      const device = em.create(KnownDevice, {
        ...userScope,
        id: randomUUID(),
        deviceKey,
        firstSeenAt: occurredAt,
        lastSeenAt: occurredAt,
      })
      const mfaReceipt = em.create(SignInMfaReceipt, {
        ...userScope,
        sourceAttemptId,
        status: 'verified',
        verifiedAt: occurredAt,
      })
      const intent = em.create(SignInNotificationIntent, {
        ...userScope,
        organizationId: scope.organizationId,
        sourceAttemptId,
        knownDeviceId: device.id,
        status: 'pending',
      })
      return { attempt, device, mfaReceipt, intent }
    }
    const signIn = createSignInRecords(scope.tenantId)
    const otherTenantId = randomUUID()
    const otherSignIn = createSignInRecords(otherTenantId)
    const lock = em.create(RecordLock, {
      ...scope,
      lockedByUserId: subject.id,
      resourceKind: 'fixture',
      resourceId: randomUUID(),
      token: randomUUID(),
    })
    const deactivation = em.create(SsoUserDeactivation, { ...scope, userId: subject.id, ssoConfigId: randomUUID() })
    const grant = em.create(AgentDelegationGrant, {
      ...scope,
      delegatorUserId: subject.id,
      agentPrincipalId: randomUUID(),
      agentUserId: randomUUID(),
      scopes: ['fixture:read'],
    })
    await em.flush()
    const drivers = [
      {
        handler: createSecurityPrivacyHandler(em),
        refs: [
          { entityType: 'security:user_mfa_method', recordId: method.id, organizationId: scope.organizationId },
          { entityType: 'security:sign_in_attempt', recordId: signIn.attempt.id, organizationId: scope.organizationId },
          { entityType: 'security:known_device', recordId: signIn.device.id, organizationId: null },
          { entityType: 'security:sign_in_mfa_receipt', recordId: signIn.mfaReceipt.id, organizationId: null },
          { entityType: 'security:sign_in_notification_intent', recordId: signIn.intent.id, organizationId: scope.organizationId },
        ],
      },
      {
        handler: createRecordLocksPrivacyHandler(em),
        refs: [{ entityType: 'record_locks:record_lock', recordId: lock.id, organizationId: scope.organizationId }],
      },
      {
        handler: createSsoPrivacyHandler(em),
        refs: [{ entityType: 'sso:sso_user_deactivation', recordId: deactivation.id, organizationId: scope.organizationId }],
      },
      {
        handler: createAgentDelegationsPrivacyHandler(em),
        refs: [{ entityType: 'agent_orchestrator:agent_delegation_grant', recordId: grant.id, organizationId: scope.organizationId }],
      },
    ]

    const request = { scope, subject, lookup: {} }
    for (const { handler, refs } of drivers) {
      const receiptId = `${run.id}:${refs[0].entityType}:auth:user:${subject.id}`
      const withReceipt = erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId)
      const opts = { dryRun: false, execution: { runId: run.id, receiptId, leaseToken: leaseId, withReceipt } }
      const result = await handler.eraseSubject!(request, opts)
      expect(result).toMatchObject({ deleted: refs.length, touched: refs, deletedRefs: refs })
      expect(await handler.eraseSubject!(request, { dryRun: true })).toMatchObject({ deleted: 0 })
      const committed = await em.fork().findOneOrFail(DataExitRun, { id: run.id })
      expect(committed.erasureCheckpoint?.receiptWatermark).toBe(0)
      expect(committed.erasureCheckpoint?.ownerReceipts?.erase?.[receiptId]).toEqual(result)
      await expect(handler.eraseSubject!(request, opts)).resolves.toEqual(result)
    }

    expect(await em.count(SignInAttempt, { id: otherSignIn.attempt.id, tenantId: otherTenantId })).toBe(1)
    expect(await em.count(KnownDevice, { id: otherSignIn.device.id, tenantId: otherTenantId })).toBe(1)
    expect(await em.count(SignInMfaReceipt, { id: otherSignIn.mfaReceipt.id, tenantId: otherTenantId })).toBe(1)
    expect(await em.count(SignInNotificationIntent, { id: otherSignIn.intent.id, tenantId: otherTenantId })).toBe(1)
  })

  it('erases a workflow matched only beyond the first event page and replays the committed result', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person', id: randomUUID() }
    const { em, run, leaseId } = await createRun(scope.tenantId, scope.organizationId)
    const workflow = em.create(WorkflowInstance, {
      id: randomUUID(),
      ...scope,
      definitionId: randomUUID(),
      workflowId: 'paged-receipt-fixture',
      version: 1,
      status: 'COMPLETED',
      currentStepId: 'end',
      context: {},
      startedAt: new Date(),
    })
    await em.flush()
    await em.insertMany(WorkflowEvent, Array.from({ length: 201 }, (_, index) => ({
      ...scope,
      workflowInstanceId: workflow.id,
      eventType: 'WORKFLOW_COMPLETED',
      eventData: index === 200 ? { personId: subject.id } : {},
      occurredAt: new Date(),
    })))

    const handler = createWorkflowsPrivacyHandler(em)
    const request = { scope, subject, lookup: { identifiers: [{ kind: 'person_id', value: subject.id }] } }
    await expect(handler.findSubjects!(scope, request.lookup)).resolves.toEqual([subject])
    await expect(handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })).resolves.toMatchObject({
      deleted: 202,
    })
    expect(await em.count(WorkflowEvent, { ...scope, workflowInstanceId: workflow.id })).toBe(201)

    const receiptId = `${run.id}:workflows.instances:${subject.id}`
    const withReceipt = erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId)
    const options = { dryRun: false, mode: 'hard_delete' as const, execution: { runId: run.id, receiptId, leaseToken: leaseId, withReceipt } }
    const applied = await handler.eraseSubject!(request, options)
    expect(applied.deleted).toBe(202)
    expect(await em.count(WorkflowEvent, { ...scope, workflowInstanceId: workflow.id })).toBe(0)
    expect(await em.count(WorkflowInstance, { ...scope, id: workflow.id })).toBe(0)
    await expect(handler.eraseSubject!(request, options)).resolves.toEqual(applied)
  })

  it('commits and replays workflow cleanup refs when an agent process owns its deletion', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person' as const, id: randomUUID() }
    const { em, run, leaseId } = await createRun(scope.tenantId, scope.organizationId)
    const workflow = em.create(WorkflowInstance, {
      id: randomUUID(),
      ...scope,
      definitionId: randomUUID(),
      workflowId: 'receipt-fixture',
      version: 1,
      status: 'COMPLETED',
      currentStepId: 'end',
      context: {},
      startedAt: new Date(),
    })
    const event = em.create(WorkflowEvent, {
      ...scope,
      workflowInstanceId: workflow.id,
      eventType: 'WORKFLOW_COMPLETED',
      eventData: {},
      occurredAt: new Date(),
    })
    const process = em.create(ProcessInstance, {
      ...scope,
      subjectId: subject.id,
      status: 'completed',
      workflowInstanceId: workflow.id,
      openedAt: new Date(),
    })
    await em.flush()

    const eventId = String(event.id)
    const audit = em.create(ActionLog, {
      ...scope,
      commandId: 'fixture.workflow',
      resourceKind: 'workflows:workflow_event',
      resourceId: eventId,
      commandPayload: { marker: 'workflow-private-value' },
    })
    const index = em.create(EntityIndexRow, {
      ...scope,
      entityType: 'workflows:workflow_event',
      entityId: eventId,
      doc: { marker: 'workflow-private-value' },
    })
    await em.flush()

    const handler = createAgentOrchestratorPrivacyHandler(em, { workflowPrivacyService: createWorkflowPrivacyService(em) })
    const request = { scope, subject, lookup: {} }
    const receiptId = `${run.id}:agent_orchestrator.process_instances:customers:person:${subject.id}`
    const withReceipt = erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId)
    const opts = { dryRun: false, execution: { runId: run.id, receiptId, leaseToken: leaseId, withReceipt } }
    const expectedRefs = [
      { entityType: 'agent_orchestrator:process_instance', recordId: process.id, organizationId: scope.organizationId },
      { entityType: 'workflows:workflow_event', recordId: eventId, organizationId: scope.organizationId },
      { entityType: 'workflows:workflow_instance', recordId: workflow.id, organizationId: scope.organizationId },
    ]

    const result = await handler.eraseSubject!(request, opts)
    expect(result).toMatchObject({ deleted: 3, touched: expectedRefs, deletedRefs: expectedRefs })
    expect(await em.fork().count(WorkflowInstance, { ...scope, id: workflow.id })).toBe(0)
    expect(await em.fork().count(WorkflowEvent, { ...scope, workflowInstanceId: workflow.id })).toBe(0)
    const committed = await em.fork().findOneOrFail(DataExitRun, { id: run.id })
    expect(committed.erasureCheckpoint?.receiptWatermark).toBe(0)
    expect(committed.erasureCheckpoint?.ownerReceipts?.erase?.[receiptId]).toEqual(result)
    const recovered = await handler.eraseSubject!(request, opts)
    expect(recovered).toEqual(result)

    const eventRefs = recovered.touched
      .filter((ref) => ref.entityType === 'workflows:workflow_event')
      .map((ref) => ({ ...ref, organizationId: ref.organizationId ?? null }))
    const cleanupContext = {
      scope,
      mode: 'hard_delete' as const,
      subjects: [subject],
      touchedRefs: eventRefs,
      deletedRefs: eventRefs,
      anonymizedRefs: [],
      filesToDelete: [],
    }
    const auditCleanup = createAuditLogsPrivacyHandler(new ActionLogService(em))
    const indexCleanup = createQueryIndexPrivacyHandler(em)
    await expect(auditCleanup.postErase(cleanupContext, { dryRun: false })).resolves.toMatchObject({ anonymized: 1 })
    await expect(indexCleanup.postErase(cleanupContext, { dryRun: false })).resolves.toMatchObject({ deleted: 1 })
    await expect(em.fork().findOneOrFail(ActionLog, { id: audit.id })).resolves.toMatchObject({
      commandPayload: null,
      strippedAt: expect.any(Date),
    })
    expect(await em.fork().count(EntityIndexRow, { id: index.id })).toBe(0)
  })

  it('rolls back a failed owner mutation and replays its committed refs across leases', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const subjectId = randomUUID()
    const attachmentId = randomUUID()
    const { em, run, leaseId } = await createRun(tenantId, organizationId)
    await em.execute('insert into erasure_owner_fixture (id, tenant_id) values (?, ?)', [subjectId, tenantId])
    const receiptId = `${run.id}:fixture.owner:fixture:subject:${subjectId}`
    const original = erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId)
    const ref = { entityType: 'fixture:subject', recordId: subjectId, organizationId }
    const receipt = {
      deleted: 1,
      anonymized: 0,
      retained: [],
      touched: [ref],
      deletedRefs: [ref],
      filesToDelete: [attachmentId],
    }

    await expect(original('erase', async (tx) => {
      await tx.execute('delete from erasure_owner_fixture where id = ? and tenant_id = ?', [subjectId, tenantId])
      throw new Error('test: interrupt before owner commit')
    })).rejects.toThrow('interrupt before owner commit')
    const loadRun = () => em.fork().findOneOrFail(DataExitRun, { id: run.id })
    const getSubject = () => em.execute('select id from erasure_owner_fixture where id = ?', [subjectId])
    expect(await getSubject()).toEqual([{ id: subjectId }])
    expect((await loadRun()).erasureCheckpoint?.ownerReceipts).toBeUndefined()

    await expect(original('erase', async (tx) => {
      await tx.execute('delete from erasure_owner_fixture where id = ? and tenant_id = ?', [subjectId, tenantId])
      return receipt
    })).resolves.toEqual(receipt)
    expect(await getSubject()).toEqual([])
    const afterCommit = await loadRun()
    expect(afterCommit.erasureCheckpoint?.receiptWatermark).toBe(0)
    expect(afterCommit.erasureCheckpoint?.ownerReceipts?.erase?.[receiptId]).toEqual(receipt)

    const newLease = randomUUID()
    await em.nativeUpdate(DataExitRun, { id: run.id, leaseId }, { leaseId: newLease })
    const repeatMutation = jest.fn(async () => receipt)
    const originalRejection = await original('erase', repeatMutation).catch((error: unknown) => error)
    expect(isLeaseLost(originalRejection)).toBe(true)
    const retry = erasureOwnerReceiptTransaction(em, run.id, newLease, receiptId)
    await expect(retry('erase', repeatMutation)).resolves.toEqual(receipt)
    expect(repeatMutation).not.toHaveBeenCalled()
  })
})
