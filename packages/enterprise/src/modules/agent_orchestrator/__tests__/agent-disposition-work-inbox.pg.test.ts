/**
 * Enterprise Work Inbox PostgreSQL interleaving test (#8165).
 *
 * Proves the enterprise addendum contract on real PostgreSQL 16:
 * - `userTaskWorkInboxSource` (`user_tasks`) and `agentDispositionWorkInboxSource`
 *   (`agent_proposals`) union cleanly inside `sqlWorkInboxReadSession`;
 * - proposals interleave at priority rank 2, NULL due date, oldest-first `createdAt`;
 * - deep-offset hydration loads ONLY the selected page's proposals and resolves
 *   registry labels strictly for those hydrated proposals (never the prefix);
 * - eval proposals, disposed proposals, soft-deleted proposals, and foreign
 *   tenant/organization rows are excluded from counts and pages;
 * - every owned fixture row is cleaned up in `finally`.
 */

import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import {
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowBranchInstance,
  WorkflowEvent,
  StepInstance,
  UserTask,
} from '@open-mercato/core/modules/workflows/data/entities'
import {
  clearWorkInboxSources,
  compareWorkInboxRows,
  normalizeWorkInboxPriority,
  registerWorkInboxSources,
  type WorkInboxQuery,
  type WorkInboxRow,
  type WorkInboxScope,
  type WorkInboxSourceContext,
} from '@open-mercato/core/modules/workflows/lib/work-inbox/provider'
import { listWorkInbox } from '@open-mercato/core/modules/workflows/lib/work-inbox/service'
import { userTaskWorkInboxSource } from '@open-mercato/core/modules/workflows/lib/work-inbox/user-task-source'
import { AgentProposal } from '../data/entities'
import {
  AGENT_DISPOSITION_QUEUE_FEATURE,
  agentDispositionWorkInboxSource,
} from '../lib/workInbox/agentDispositionSource'
import * as defineAgentModule from '../lib/sdk/defineAgent'

const EXPLICIT_URL = process.env.OM_WORKFLOWS_PG_URL ?? ''
const runsAgainstPostgres = Boolean(EXPLICIT_URL) || process.env.OM_PG_INTEGRATION === '1'
const maybe = runsAgainstPostgres ? describe : describe.skip

function makeQuery(overrides: Partial<WorkInboxQuery> = {}): WorkInboxQuery {
  return {
    kinds: null,
    moduleIds: null,
    entityTypes: null,
    roles: null,
    priorities: null,
    statuses: null,
    overdueOnly: false,
    myWork: false,
    assignedTo: null,
    workflowInstanceId: null,
    limit: 5,
    offset: 0,
    now: new Date('2026-07-28T12:00:00.000Z'),
    ...overrides,
  }
}

maybe('enterprise agent_disposition + core user_task PostgreSQL interleaving (#8165)', () => {
  let orm: MikroORM
  let stopContainer: (() => Promise<void>) | undefined

  const tenantId = randomUUID()
  const otherTenantId = randomUUID()
  const organizationId = randomUUID()
  const otherOrgId = randomUUID()
  const userId = randomUUID()

  const scope: WorkInboxScope = {
    tenantId,
    organizationIds: [organizationId],
    userId,
    roles: [],
    visibility: {
      principal: {
        kind: 'backoffice',
        userId,
        tenantId,
        organizationIds: [organizationId],
        roleNames: [],
        grantedFeatures: [
          'workflows.tasks.view',
          'workflows.tasks.view_all',
          AGENT_DISPOSITION_QUEUE_FEATURE,
        ],
        isSuperAdmin: false,
      },
      policy: { businessContextEnabled: true },
      entityAccess: new Map(),
      scopedEntityTypes: [],
    },
  }

  beforeAll(async () => {
    let clientUrl = EXPLICIT_URL
    if (!clientUrl) {
      const { GenericContainer, Wait } = await import('testcontainers')
      const container = await new GenericContainer('postgres:16')
        .withEnvironment({
          POSTGRES_DB: 'om_inbox_ent',
          POSTGRES_USER: 'postgres',
          POSTGRES_PASSWORD: 'postgres',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
      clientUrl = `postgres://postgres:postgres@${container.getHost()}:${container.getMappedPort(5432)}/om_inbox_ent`
      stopContainer = async () => {
        await container.stop()
      }
    }

    orm = await MikroORM.init({
      entities: [
        WorkflowDefinition,
        WorkflowInstance,
        WorkflowBranchInstance,
        WorkflowEvent,
        StepInstance,
        UserTask,
        AgentProposal,
      ],
      clientUrl,
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
    })
    await orm.schema.refresh()
  }, 120_000)

  afterAll(async () => {
    if (orm) await orm.close(true)
    if (stopContainer) await stopContainer()
  })

  test('interleaves user_task and agent_disposition canonically with bounded hydration and label lookups', async () => {
    const workflowInstanceId = randomUUID()
    const stepInstanceId = randomUUID()
    const createdTaskIds: string[] = []
    const createdProposalIds: string[] = []
    const expectedRows: WorkInboxRow[] = []

    const seedEm = orm.em.fork()

    try {
      // Seed 12 core UserTasks across priorities and due dates.
      const priorities = ['extreme', 'high', 'medium', null, 'low'] as const
      for (let i = 0; i < 12; i += 1) {
        const task = new UserTask()
        task.id = randomUUID()
        task.workflowInstanceId = workflowInstanceId
        task.stepInstanceId = stepInstanceId
        task.taskName = `Core Task ${i}`
        task.status = 'PENDING'
        task.priority = priorities[i % priorities.length]
        task.dueDate = i % 3 === 0 ? new Date(Date.UTC(2026, 7, 1, 0, i)) : null
        task.createdAt = new Date(Date.UTC(2026, 6, 1, 0, i * 2))
        task.updatedAt = new Date(Date.UTC(2026, 6, 1, 0, i * 2))
        task.tenantId = tenantId
        task.organizationId = organizationId
        task.assignedTo = userId
        seedEm.persist(task)
        createdTaskIds.push(task.id)
        expectedRows.push({
          id: task.id,
          kind: 'user_task',
          moduleId: 'workflows',
          title: task.taskName,
          description: null,
          status: task.status,
          priority: normalizeWorkInboxPriority(task.priority),
          dueDate: task.dueDate ? task.dueDate.toISOString() : null,
          overdue: false,
          createdAt: task.createdAt.toISOString(),
          updatedAt: task.updatedAt.toISOString(),
          assignedTo: userId,
          assignedToRoles: null,
          claimedBy: null,
          entityTypes: [],
          entityBindings: [],
          detailHref: null,
          actions: [],
          details: {},
        })
      }

      // Seed 12 pending runtime AgentProposals (interleaving at priority rank 2, undated, oldest-first).
      for (let i = 0; i < 12; i += 1) {
        const proposal = new AgentProposal()
        proposal.id = randomUUID()
        proposal.tenantId = tenantId
        proposal.organizationId = organizationId
        proposal.agentId = `agent-inbox-${i}`
        proposal.runId = randomUUID()
        proposal.workflowInstanceId = workflowInstanceId
        proposal.stepId = 'review'
        proposal.payload = { options: [] }
        proposal.source = 'runtime'
        proposal.disposition = 'pending'
        proposal.createdAt = new Date(Date.UTC(2026, 6, 1, 0, i * 2 + 1))
        proposal.updatedAt = new Date(Date.UTC(2026, 6, 1, 0, i * 2 + 1))
        seedEm.persist(proposal)
        createdProposalIds.push(proposal.id)
        expectedRows.push({
          id: proposal.id,
          kind: 'agent_disposition',
          moduleId: 'agent_orchestrator',
          title: '',
          description: null,
          status: 'PENDING',
          priority: null,
          dueDate: null,
          overdue: false,
          createdAt: proposal.createdAt.toISOString(),
          updatedAt: proposal.updatedAt.toISOString(),
          assignedTo: null,
          assignedToRoles: null,
          claimedBy: null,
          entityTypes: [],
          entityBindings: [],
          detailHref: null,
          actions: [],
          details: {},
        })
      }

      // Noise rows that MUST never enter totals or pages: eval, disposed, deleted, foreign tenant/org.
      const noiseVariants: Array<Partial<AgentProposal>> = [
        { source: 'eval', disposition: 'pending' },
        { source: 'runtime', disposition: 'approved' },
        { source: 'runtime', disposition: 'pending', deletedAt: new Date('2026-07-05T00:00:00.000Z') },
        { source: 'runtime', disposition: 'pending', tenantId: otherTenantId },
        { source: 'runtime', disposition: 'pending', organizationId: otherOrgId },
      ]
      for (const variant of noiseVariants) {
        const noise = new AgentProposal()
        noise.id = randomUUID()
        noise.tenantId = variant.tenantId ?? tenantId
        noise.organizationId = variant.organizationId ?? organizationId
        noise.agentId = 'agent-noise'
        noise.runId = randomUUID()
        noise.workflowInstanceId = workflowInstanceId
        noise.stepId = 'review'
        noise.payload = { options: [] }
        noise.source = variant.source ?? 'runtime'
        noise.disposition = variant.disposition ?? 'pending'
        noise.deletedAt = variant.deletedAt ?? null
        noise.createdAt = new Date('2025-01-01T00:00:00.000Z')
        noise.updatedAt = new Date('2025-01-01T00:00:00.000Z')
        seedEm.persist(noise)
        createdProposalIds.push(noise.id)
      }

      await seedEm.flush()

      clearWorkInboxSources()
      registerWorkInboxSources([
        { moduleId: 'workflows', sources: [userTaskWorkInboxSource] },
        { moduleId: 'agent_orchestrator', sources: [agentDispositionWorkInboxSource] },
      ])

      const reference = [...expectedRows].sort(compareWorkInboxRows).map((r) => `${r.kind}:${r.id}`)
      const ensureSpy = jest.spyOn(defineAgentModule, 'ensureAgentsLoaded').mockResolvedValue(undefined)
      const entrySpy = jest.spyOn(defineAgentModule, 'getAgentEntry').mockReturnValue(undefined)

      try {
        const em = orm.em.fork()
        const context: WorkInboxSourceContext = {
          scope,
          resolve: <T,>(name: string): T => {
            if (name === 'em') return em as T
            throw new Error(`[internal] unexpected resolve(${name})`)
          },
        }

        // Verify consecutive pages across the full 24-item interleaved queue.
        for (const offset of [0, 5, 10, 15, 20, 24]) {
          entrySpy.mockClear()
          const page = await listWorkInbox(makeQuery({ workflowInstanceId, limit: 5, offset }), context)
          const expectedSlice = reference.slice(offset, offset + 5)

          expect(page.rows.map((r) => `${r.kind}:${r.id}`)).toEqual(expectedSlice)
          expect(page.total).toBe(24)
          expect(page.candidateCount).toBe(expectedSlice.length)
          expect(page.degradedKinds).toEqual([])
          expect(page.sourceIssues).toEqual([])

          // Label resolution ONLY saw the proposals present on THIS page (never the prefix).
          const proposalsOnPage = page.rows.filter((r) => r.kind === 'agent_disposition').length
          expect(entrySpy).toHaveBeenCalledTimes(proposalsOnPage)
        }
      } finally {
        ensureSpy.mockRestore()
        entrySpy.mockRestore()
      }
    } finally {
      const cleanupEm = orm.em.fork()
      if (createdTaskIds.length > 0) {
        await cleanupEm.nativeDelete(UserTask, { id: { $in: createdTaskIds } })
      }
      if (createdProposalIds.length > 0) {
        await cleanupEm.nativeDelete(AgentProposal, { id: { $in: createdProposalIds } })
      }
    }
  })
})
