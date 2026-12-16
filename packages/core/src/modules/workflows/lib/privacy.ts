import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { stripDeferredEnvelope } from './invoke-agent-deferred-envelope'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  StepInstance,
  UserTask,
  WorkflowBranchInstance,
  WorkflowEvent,
  WorkflowInstance,
  type WorkflowInstanceStatus,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const WORKFLOW_PRIVACY_TERMINAL_STATUSES: ReadonlySet<WorkflowInstanceStatus> = new Set<WorkflowInstanceStatus>([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'COMPENSATED',
])

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

function jsonContainsId(value: unknown, id: string, depth = 0): boolean {
  if (value === null || value === undefined || depth > 12) return false
  if (typeof value === 'string') return value.includes(id)
  if (Array.isArray(value)) return value.some((entry) => jsonContainsId(entry, id, depth + 1))
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>)
      .some((entry) => jsonContainsId(entry, id, depth + 1))
  }
  return false
}

export type DeleteTerminalInstanceResult = {
  deleted: boolean
  counts: {
    instances: number
    steps: number
    branches: number
    tasks: number
    events: number
  }
  touched: PrivacyRecordRef[]
}

export type WorkflowPrivacyService = {
  deleteTerminalInstance(scope: PrivacyScope, instanceId: string): Promise<DeleteTerminalInstanceResult>
}

export function createWorkflowPrivacyService(em: EntityManager): WorkflowPrivacyService {
  return {
    async deleteTerminalInstance(scope: PrivacyScope, instanceId: string): Promise<DeleteTerminalInstanceResult> {
      if (!scope.tenantId || !UUID_RE.test(instanceId)) {
        return {
          deleted: false,
          counts: { instances: 0, steps: 0, branches: 0, tasks: 0, events: 0 },
          touched: [],
        }
      }

      const base = scopeWhere(scope)
      const instance = await em.findOne(WorkflowInstance, { id: instanceId, ...base })
      if (!instance) {
        return {
          deleted: false,
          counts: { instances: 0, steps: 0, branches: 0, tasks: 0, events: 0 },
          touched: [],
        }
      }

      if (!WORKFLOW_PRIVACY_TERMINAL_STATUSES.has(instance.status)) {
        throw new Error(
          `[workflows] Cannot delete non-terminal workflow instance "${instance.id}" (status: ${instance.status})`,
        )
      }

      const [events, tasks, steps, branches] = await Promise.all([
        em.find(WorkflowEvent, { workflowInstanceId: instance.id, ...base }, { fields: ['id'] }),
        em.find(UserTask, { workflowInstanceId: instance.id, ...base }, { fields: ['id'] }),
        em.find(StepInstance, { workflowInstanceId: instance.id, ...base }, { fields: ['id'] }),
        em.find(WorkflowBranchInstance, { workflowInstanceId: instance.id, ...base }, { fields: ['id'] }),
      ])

      const touched: PrivacyRecordRef[] = []
      const orgId = instance.organizationId
      for (const evt of events) {
        touched.push({ entityType: 'workflows:workflow_event', recordId: String(evt.id), organizationId: orgId })
      }
      for (const task of tasks) {
        touched.push({ entityType: 'workflows:user_task', recordId: task.id, organizationId: orgId })
      }
      for (const step of steps) {
        touched.push({ entityType: 'workflows:step_instance', recordId: step.id, organizationId: orgId })
      }
      for (const branch of branches) {
        touched.push({ entityType: 'workflows:workflow_branch_instance', recordId: branch.id, organizationId: orgId })
      }
      touched.push({ entityType: 'workflows:workflow_instance', recordId: instance.id, organizationId: orgId })

      if (events.length > 0) {
        await em.nativeDelete(WorkflowEvent, { workflowInstanceId: instance.id, ...base })
      }
      if (tasks.length > 0) {
        await em.nativeDelete(UserTask, { workflowInstanceId: instance.id, ...base })
      }
      if (steps.length > 0) {
        await em.nativeDelete(StepInstance, { workflowInstanceId: instance.id, ...base })
      }
      if (branches.length > 0) {
        await em.nativeDelete(WorkflowBranchInstance, { workflowInstanceId: instance.id, ...base })
      }
      await em.nativeDelete(WorkflowInstance, { id: instance.id, ...base })

      return {
        deleted: true,
        counts: {
          instances: 1,
          steps: steps.length,
          branches: branches.length,
          tasks: tasks.length,
          events: events.length,
        },
        touched,
      }
    },
  }
}

type ResolvedWorkflowGraph = {
  instances: WorkflowInstance[]
  steps: StepInstance[]
  branches: WorkflowBranchInstance[]
  tasks: UserTask[]
  events: WorkflowEvent[]
}

const WORKFLOW_SCAN_PAGE_SIZE = 200
const WORKFLOW_SCAN_BUDGET_MS = 30_000

class WorkflowScanDeadlineExceeded extends Error {
  constructor() {
    super('[internal] Workflow privacy scan exceeded its deadline')
  }
}

function ensureScanBudget(deadline: number) {
  if (Date.now() >= deadline) throw new WorkflowScanDeadlineExceeded()
}

async function scanWorkflowRows<Row extends { id: string }>(
  deadline: number,
  readPage: (cursor: { id?: { $gt: string } }) => Promise<readonly Row[]>,
  visit: (row: Row) => void,
) {
  let cursor: { id?: { $gt: string } } = {}
  while (true) {
    ensureScanBudget(deadline)
    const page = await readPage(cursor)
    ensureScanBudget(deadline)
    for (const row of page) {
      ensureScanBudget(deadline)
      visit(row)
    }
    ensureScanBudget(deadline)
    if (page.length < WORKFLOW_SCAN_PAGE_SIZE) return
    cursor = { id: { $gt: page[page.length - 1].id } }
  }
}

const workflowPageOptions = {
  limit: WORKFLOW_SCAN_PAGE_SIZE,
  orderBy: { id: 'asc' as const },
  disableIdentityMap: true,
}

async function scanMatchingWorkflows(
  em: EntityManager,
  scope: PrivacyScope,
  targetIds: ReadonlySet<string>,
  deadline: number,
): Promise<Map<string, Set<string>>> {
  const base = scopeWhere(scope)
  const matches = new Map<string, Set<string>>()
  const match = (instanceId: string, actorIds: readonly unknown[], payloads: readonly unknown[]) => {
    for (const targetId of targetIds) {
      ensureScanBudget(deadline)
      if (!actorIds.includes(targetId) && !payloads.some((value) => jsonContainsId(value, targetId))) continue
      const instanceMatches = matches.get(instanceId) ?? new Set<string>()
      instanceMatches.add(targetId)
      matches.set(instanceId, instanceMatches)
    }
  }

  await scanWorkflowRows(deadline, (cursor) => findWithDecryption(em, WorkflowInstance, { ...base, ...cursor }, {
    ...workflowPageOptions, fields: ['id', 'organizationId', 'context', 'metadata'],
  }, scope), (row) => match(row.id, [], [row.context, row.metadata]))
  await scanWorkflowRows(deadline, (cursor) => findWithDecryption(em, StepInstance, { ...base, ...cursor }, {
    ...workflowPageOptions, fields: ['id', 'organizationId', 'workflowInstanceId', 'inputData', 'outputData', 'errorData'],
  }, scope), (row) => match(row.workflowInstanceId, [], [row.inputData, row.outputData, row.errorData]))
  await scanWorkflowRows(deadline, (cursor) => findWithDecryption(em, WorkflowBranchInstance, { ...base, ...cursor }, {
    ...workflowPageOptions, fields: ['id', 'organizationId', 'workflowInstanceId', 'contextNamespace'],
  }, scope), (row) => match(row.workflowInstanceId, [], [row.contextNamespace]))
  await scanWorkflowRows(deadline, (cursor) => findWithDecryption(em, UserTask, { ...base, ...cursor }, {
    ...workflowPageOptions,
    fields: ['id', 'organizationId', 'workflowInstanceId', 'assignedTo', 'claimedBy', 'completedBy', 'formData', 'entityBindings'],
  }, scope), (row) => match(row.workflowInstanceId, [row.assignedTo, row.claimedBy, row.completedBy], [row.formData, row.entityBindings]))
  await scanWorkflowRows(deadline, (cursor) => findWithDecryption(em, WorkflowEvent, { ...base, ...cursor }, {
    ...workflowPageOptions, fields: ['id', 'organizationId', 'workflowInstanceId', 'userId', 'eventData'],
  }, scope), (row) => match(row.workflowInstanceId, [row.userId], [row.eventData]))

  return matches
}

export function createWorkflowsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const resolveGraph = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
  ): Promise<ResolvedWorkflowGraph> => {
    const graph: ResolvedWorkflowGraph = { instances: [], steps: [], branches: [], tasks: [], events: [] }
    if (!request.scope.tenantId) return graph

    const targetIds = new Set<string>()
    if (request.subject && UUID_RE.test(request.subject.id)) targetIds.add(request.subject.id)
    for (const kind of ['person_id', 'portal_user_id', 'user_id']) {
      for (const id of getLookupValuesByKind(request.lookup, kind)) {
        if (UUID_RE.test(id)) targetIds.add(id)
      }
    }
    if (targetIds.size === 0) return graph

    const deadline = Date.now() + WORKFLOW_SCAN_BUDGET_MS
    const base = scopeWhere(request.scope)
    const matches = await scanMatchingWorkflows(targetEm, request.scope, targetIds, deadline)
    const instanceIds = [...matches.keys()]
    for (let offset = 0; offset < instanceIds.length; offset += WORKFLOW_SCAN_PAGE_SIZE) {
      const ids = instanceIds.slice(offset, offset + WORKFLOW_SCAN_PAGE_SIZE)
      ensureScanBudget(deadline)
      const instances = await findWithDecryption(targetEm, WorkflowInstance, { ...base, id: { $in: ids } }, workflowPageOptions, request.scope)
      ensureScanBudget(deadline)
      if (instances.length === 0) continue
      graph.instances.push(...instances)
      const parentScope = { ...base, workflowInstanceId: { $in: instances.map(({ id }) => id) } }
      await scanWorkflowRows(deadline, (cursor) => findWithDecryption(targetEm, StepInstance, { ...parentScope, ...cursor }, workflowPageOptions, request.scope),
        (row) => graph.steps.push(row))
      await scanWorkflowRows(deadline, (cursor) => findWithDecryption(targetEm, WorkflowBranchInstance, { ...parentScope, ...cursor }, workflowPageOptions, request.scope),
        (row) => graph.branches.push(row))
      await scanWorkflowRows(deadline, (cursor) => findWithDecryption(targetEm, UserTask, { ...parentScope, ...cursor }, workflowPageOptions, request.scope),
        (row) => graph.tasks.push(row))
      await scanWorkflowRows(deadline, (cursor) => findWithDecryption(targetEm, WorkflowEvent, { ...parentScope, ...cursor }, workflowPageOptions, request.scope),
        (row) => graph.events.push(row))
    }
    return graph
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      options?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const candidates: PrivacySubject[] = []
      for (const [identifier, kind] of [
        ['person_id', 'customers:person'],
        ['portal_user_id', 'customer_accounts:user'],
        ['user_id', 'auth:user'],
      ]) {
        for (const id of getLookupValuesByKind(lookup, identifier)) {
          if (UUID_RE.test(id)) candidates.push({ kind, id })
        }
      }
      if (candidates.length === 0) return []

      const deadline = options?.deadlineMs ?? Date.now() + WORKFLOW_SCAN_BUDGET_MS
      try {
        const matches = await scanMatchingWorkflows(em, scope, new Set(candidates.map(({ id }) => id)), deadline)
        const instanceIds = [...matches.keys()]
        const foundIds = new Set<string>()
        for (let offset = 0; offset < instanceIds.length; offset += WORKFLOW_SCAN_PAGE_SIZE) {
          ensureScanBudget(deadline)
          const ids = instanceIds.slice(offset, offset + WORKFLOW_SCAN_PAGE_SIZE)
          const instances = await em.find(WorkflowInstance, { ...scopeWhere(scope), id: { $in: ids } }, {
            ...workflowPageOptions, fields: ['id'],
          })
          ensureScanBudget(deadline)
          for (const { id } of instances) {
            for (const subjectId of matches.get(id) ?? []) foundIds.add(subjectId)
          }
        }
        return candidates.filter(({ id }) => foundIds.has(id))
      } catch (error) {
        if (!(error instanceof WorkflowScanDeadlineExceeded) || !options?.markScanIncomplete) throw error
        options.markScanIncomplete()
        getTelemetryRuntime()?.reportError(error, { code: 'workflows.privacy_scan_deadline_exceeded', module: 'workflows' })
        return []
      }
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const graph = await resolveGraph(em, request)
      const sections = [
        ...(graph.instances.length > 0 ? [{ key: 'workflow_instances', records: graph.instances.length }] : []),
        ...(graph.steps.length > 0 ? [{ key: 'step_instances', records: graph.steps.length }] : []),
        ...(graph.branches.length > 0 ? [{ key: 'workflow_branch_instances', records: graph.branches.length }] : []),
        ...(graph.tasks.length > 0 ? [{ key: 'user_tasks', records: graph.tasks.length }] : []),
        ...(graph.events.length > 0 ? [{ key: 'workflow_events', records: graph.events.length }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const graph = await resolveGraph(em, request)
      const sections: PrivacyExportResult['sections'] = []

      if (graph.instances.length > 0) {
        sections.push({
          key: 'workflow_instances',
          records: graph.instances.map((inst) => ({
            id: inst.id,
            workflowId: inst.workflowId,
            version: inst.version,
            status: inst.status,
            outcome: inst.outcome ?? null,
            currentStepId: inst.currentStepId,
            context: inst.context,
            metadata: inst.metadata ?? null,
            startedAt: toIso(inst.startedAt),
            completedAt: toIso(inst.completedAt),
            createdAt: toIso(inst.createdAt),
          })),
        })
      }

      if (graph.steps.length > 0) {
        sections.push({
          key: 'step_instances',
          records: graph.steps.map((step) => ({
            id: step.id,
            workflowInstanceId: step.workflowInstanceId,
            stepId: step.stepId,
            stepName: step.stepName,
            stepType: step.stepType,
            status: step.status,
            inputData: step.inputData ?? null,
            outputData: stripDeferredEnvelope(step.outputData ?? null),
            enteredAt: toIso(step.enteredAt),
            exitedAt: toIso(step.exitedAt),
          })),
        })
      }

      if (graph.branches.length > 0) {
        sections.push({
          key: 'workflow_branch_instances',
          records: graph.branches.map((branch) => ({
            id: branch.id,
            workflowInstanceId: branch.workflowInstanceId,
            branchKey: branch.branchKey,
            status: branch.status,
            contextNamespace: branch.contextNamespace,
          })),
        })
      }

      if (graph.tasks.length > 0) {
        sections.push({
          key: 'user_tasks',
          records: graph.tasks.map((task) => ({
            id: task.id,
            workflowInstanceId: task.workflowInstanceId,
            taskName: task.taskName,
            status: task.status,
            assignedTo: task.assignedTo ?? null,
            assigneeKind: task.assigneeKind,
            formData: task.formData ?? null,
            comments: task.comments ?? null,
            createdAt: toIso(task.createdAt),
            completedAt: toIso(task.completedAt),
          })),
        })
      }

      if (graph.events.length > 0) {
        sections.push({
          key: 'workflow_events',
          records: graph.events.map((evt) => ({
            id: String(evt.id),
            workflowInstanceId: evt.workflowInstanceId,
            eventType: evt.eventType,
            eventData: evt.eventData,
            occurredAt: toIso(evt.occurredAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const graph = await resolveGraph(ownerEm, request)
        const terminalInstances = graph.instances.filter((inst) => WORKFLOW_PRIVACY_TERMINAL_STATUSES.has(inst.status))
        const activeInstances = graph.instances.filter((inst) => !WORKFLOW_PRIVACY_TERMINAL_STATUSES.has(inst.status))

        const terminalIds = new Set(terminalInstances.map((inst) => inst.id))
        const terminalSteps = graph.steps.filter((s) => terminalIds.has(s.workflowInstanceId))
        const terminalBranches = graph.branches.filter((b) => terminalIds.has(b.workflowInstanceId))
        const terminalTasks = graph.tasks.filter((t) => terminalIds.has(t.workflowInstanceId))
        const terminalEvents = graph.events.filter((e) => terminalIds.has(e.workflowInstanceId))

        const blockers: PrivacyEraseBlocker[] = activeInstances.length > 0
          ? [
              {
                table: 'workflow_instances',
                count: activeInstances.length,
                reason: 'open_case',
                canFallbackAnonymize: false,
                ...(request.subject ? { subject: request.subject } : {}),
              },
            ]
          : []

        const retained: PrivacyEraseResult['retained'] = activeInstances.length > 0
          ? [
              {
                table: 'workflow_instances',
                count: activeInstances.length,
                reason: 'open_case',
                retainedUntil: null,
                ...(request.subject ? { subject: request.subject } : {}),
              },
            ]
          : []

        const deletedRefs: PrivacyRecordRef[] = []
        const touched: PrivacyRecordRef[] = []
        const pushDeleted = (entityType: string, recordId: string, organizationId: string) => {
          const ref: PrivacyRecordRef = { entityType, recordId, organizationId }
          touched.push(ref)
          deletedRefs.push(ref)
        }

        for (const evt of terminalEvents) pushDeleted('workflows:workflow_event', String(evt.id), evt.organizationId)
        for (const task of terminalTasks) pushDeleted('workflows:user_task', task.id, task.organizationId)
        for (const step of terminalSteps) pushDeleted('workflows:step_instance', step.id, step.organizationId)
        for (const branch of terminalBranches) pushDeleted('workflows:workflow_branch_instance', branch.id, branch.organizationId)
        for (const inst of terminalInstances) pushDeleted('workflows:workflow_instance', inst.id, inst.organizationId)

        const deletedCount =
          terminalInstances.length
          + terminalSteps.length
          + terminalBranches.length
          + terminalTasks.length
          + terminalEvents.length

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(terminalInstances.length > 0 ? [{ table: 'workflow_instances', action: 'delete' as const, count: terminalInstances.length }] : []),
          ...(terminalSteps.length > 0 ? [{ table: 'step_instances', action: 'delete' as const, count: terminalSteps.length }] : []),
          ...(terminalBranches.length > 0 ? [{ table: 'workflow_branch_instances', action: 'delete' as const, count: terminalBranches.length }] : []),
          ...(terminalTasks.length > 0 ? [{ table: 'user_tasks', action: 'delete' as const, count: terminalTasks.length }] : []),
          ...(terminalEvents.length > 0 ? [{ table: 'workflow_events', action: 'delete' as const, count: terminalEvents.length }] : []),
          ...(activeInstances.length > 0
            ? [{ table: 'workflow_instances', action: 'blocked' as const, count: activeInstances.length, reason: 'open_case' as const }]
            : []),
        ]

        if (opts.dryRun || blockers.length > 0) {
          return {
            deleted: blockers.length > 0 ? 0 : deletedCount,
            anonymized: 0,
            retained,
            touched: blockers.length > 0 ? [] : touched,
            filesToDelete: [],
            deletedRefs: blockers.length > 0 ? [] : deletedRefs,
            anonymizedRefs: [],
            blockers,
            tableBreakdown,
          }
        }

        const service = createWorkflowPrivacyService(ownerEm)
        for (const inst of terminalInstances) {
          await service.deleteTerminalInstance(
            { tenantId: request.scope.tenantId, organizationId: inst.organizationId },
            inst.id,
          )
        }

        return {
          deleted: deletedCount,
          anonymized: 0,
          retained,
          touched,
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs: [],
          blockers,
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return runErase(em)
    },
  }
}
