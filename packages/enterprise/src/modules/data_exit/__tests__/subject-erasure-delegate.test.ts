import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import {
  DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY,
  type DataExitSubjectActor,
} from '../../../lib/data-exit-subject-contract'
import { createDataExitSubjectErasureDelegate } from '../lib/subjectErasureDelegate'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'
import { createDataExitSubjectService } from '../lib/subjectService'

jest.mock('../lib/subjectAudit', () => ({
  recordSubjectErasureDsrAction: jest.fn(async () => undefined),
}))
jest.mock('../events', () => ({ emitDataExitEvent: jest.fn(async () => undefined) }))

describe('privacy intake erasure delegate', () => {
  const scope = {
    tenantId: '00000000-0000-4000-8000-000000000001',
    organizationId: '00000000-0000-4000-8000-000000000002',
  }
  const actor: DataExitSubjectActor = {
    ...scope,
    userId: '00000000-0000-4000-8000-000000000003',
    isSuperAdmin: false,
    features: ['data_exit.subject_anonymize'],
    allowedOrganizationIds: [scope.organizationId],
  }

  it('adapts a signed preview and persists one pending-approval run for the same intake origin', async () => {
    const now = new Date('2026-12-12T08:00:00Z')
    const findOne = jest.fn().mockResolvedValue(null)
    const create = jest.fn((_entity: unknown, props: Record<string, unknown>) => ({
      ...props, id: 'run-id', createdAt: now,
    }))
    const tx = {
      execute: jest.fn(), findOne, find: jest.fn().mockResolvedValue([]), create,
      persist: jest.fn((run: unknown) => findOne.mockResolvedValue(run)), flush: jest.fn(),
    }
    const em = {
      fork: () => ({ findOne }),
      transactional: async (callback: (manager: typeof tx) => Promise<unknown>) => callback(tx),
    } as unknown as EntityManager
    const container = createContainer().register({
      em: asValue(em),
      moduleConfigService: asValue({ getRecord: async () => ({ value: true }) }),
      customersPrivacyHandler: asValue({
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 0, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      }),
    })
    const enqueue = jest.fn()
    const delegate = createDataExitSubjectErasureDelegate({
      em,
      container,
      enqueue,
      now: () => now,
      secret: 'delegate-test-key',
      registry: buildSubjectPrivacyRegistry([
        {
          id: 'customers',
          privacy: {
            dataClasses: [
              {
                id: 'customers.people',
                subjectKinds: ['customers:person'],
                tables: ['customer_entities'],
                handler: 'customersPrivacyHandler',
                eraseMode: 'anonymize',
                erasePhase: 'root',
                capabilities: ['export', 'erase'],
              },
            ],
          },
        },
      ]),
    })
    container.register(DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY, asValue(delegate))
    const service = createDataExitSubjectService({ em, container })
    const action = {
      scope,
      action: 'anonymize' as const,
      subjects: [{ kind: 'customers:person', id: 'person-one' }],
    }
    const preview = await service.previewAction(actor, action)
    expect(preview.requiresIndependentApproval).toBe(true)
    const reference = { scope, subjects: action.subjects, planReference: preview.planReference }
    await expect(service.verifyPlanReference(actor, reference)).resolves.toMatchObject({
      planDigest: preview.planDigest,
      planReference: preview.planReference,
    })
    await expect(service.verifyPlanReference(actor, {
      ...reference, subjects: [{ kind: 'customers:person', id: 'different-person' }],
    })).rejects.toMatchObject({ code: 'plan_mismatch' })
    await expect(service.verifyPlanReference({ ...actor, userId: 'another-actor' }, reference))
      .rejects.toMatchObject({ code: 'plan_mismatch' })

    const submission = {
      ...action, actor, planReference: preview.planReference, planDigest: preview.planDigest,
      originKey: 'privacy:request-id:attempt-id',
      originRef: { kind: 'privacy_request' as const, requestId: 'request-id', attemptId: 'attempt-id', receipt: 'receipt' },
    }
    await expect(service.admitAction(submission)).resolves.toMatchObject({
      created: true,
      run: { action: 'anonymize', status: 'pending_approval', originKey: submission.originKey },
    })
    await expect(service.admitAction(submission)).resolves.toMatchObject({ created: false, run: { runId: 'run-id' } })
    await expect(service.findRunByOriginKey(actor, scope, submission.originKey))
      .resolves.toMatchObject({ action: 'anonymize', status: 'pending_approval' })
    await expect(service.getRunStatus(actor, { ...scope, organizationId: 'different-org' }, 'run-id'))
      .rejects.toMatchObject({ code: 'scope_forbidden' })
    expect(create).toHaveBeenCalledTimes(1)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('fails closed on admitErasure and retryRun when registry coverage is incomplete', async () => {
    const now = new Date('2026-12-12T08:00:00Z')
    const incompleteRun = {
      id: 'run-incomplete-1',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      kind: 'subject_anonymize',
      status: 'incomplete',
      createdAt: now,
      finishedAt: null,
      errorCode: 'erasure_incomplete',
    }
    const findOne = jest.fn(async (_entity: unknown, query: Record<string, unknown>) =>
      query.id === incompleteRun.id ? incompleteRun : null,
    )
    const em = {
      fork: () => ({ findOne }),
      transactional: jest.fn(),
    } as unknown as EntityManager
    const container = createContainer().register({
      em: asValue(em),
      moduleConfigService: asValue({ getRecord: async () => ({ value: false }) }),
      customersPrivacyHandler: asValue({
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
        }),
      }),
    })
    const enqueue = jest.fn()
    const uncoveredRegistry = buildSubjectPrivacyRegistry(
      [
        {
          id: 'customers',
          privacy: {
            dataClasses: [
              {
                id: 'customers.people',
                subjectKinds: ['customers:person'],
                tables: ['customer_entities', 'customer_people'],
                handler: 'customersPrivacyHandler',
                eraseMode: 'delete' as const,
                erasePhase: 'root' as const,
                capabilities: ['export', 'erase'] as Array<'export' | 'erase'>,
              },
            ],
          },
        },
        { id: 'fixture_uncovered' },
      ],
      undefined,
      {
        activeTables: [
          { tableName: 'customer_entities', moduleId: 'customers' },
          { tableName: 'customer_people', moduleId: 'customers' },
          { tableName: 'fixture_uncovered_records', moduleId: 'fixture_uncovered' },
        ],
        requireOrmMetadata: true,
      },
    )
    const delegate = createDataExitSubjectErasureDelegate({
      em,
      container,
      enqueue,
      now: () => now,
      secret: 'delegate-test-key',
      registry: uncoveredRegistry,
    })
    container.register(DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY, asValue(delegate))
    const service = createDataExitSubjectService({ em, container })

    const action = {
      scope,
      action: 'anonymize' as const,
      subjects: [{ kind: 'customers:person', id: 'person-one' }],
    }
    const preview = await service.previewAction(actor, action)
    expect(preview.blockers).toEqual([
      { moduleId: 'fixture_uncovered', code: 'coverage_unknown', reason: 'coverage_unknown' },
    ])

    await expect(
      service.admitAction({
        ...action,
        actor,
        planReference: preview.planReference,
        planDigest: preview.planDigest,
        originKey: 'privacy:req-uncovered:1',
        originRef: { kind: 'privacy_request', requestId: 'req-uncovered', attemptId: '1', receipt: 'r1' },
      }),
    ).rejects.toMatchObject({ code: 'plan_blocked', status: 422 })

    await expect(
      service.retryRun(actor, { scope, runId: incompleteRun.id }),
    ).rejects.toMatchObject({ code: 'plan_blocked', status: 422 })

    expect(em.transactional).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })
})
