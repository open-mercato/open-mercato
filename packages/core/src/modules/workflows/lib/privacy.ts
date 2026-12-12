import type { EntityManager } from '@mikro-orm/postgresql'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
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

function jsonContainsId(value: unknown, targetIds: ReadonlySet<string>, depth = 0): boolean {
  if (value === null || value === undefined || depth > 12) return false
  if (typeof value === 'string') {
    if (targetIds.has(value)) return true
    for (const id of targetIds) {
      if (value.includes(id)) return true
    }
    return false
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (jsonContainsId(item, targetIds, depth + 1)) return true
    }
    return false
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (jsonContainsId(v, targetIds, depth + 1)) return true
    }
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

export function createWorkflowsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const resolveGraph = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
  ): Promise<ResolvedWorkflowGraph> => {
    const empty: ResolvedWorkflowGraph = {
      instances: [],
      steps: [],
      branches: [],
      tasks: [],
      events: [],
    }
    if (!request.scope.tenantId) return empty

    const targetIds = new Set<string>()
    if (request.subject && UUID_RE.test(request.subject.id)) {
      targetIds.add(request.subject.id)
    }
    for (const kind of ['person_id', 'portal_user_id', 'user_id']) {
      for (const id of getLookupValuesByKind(request.lookup, kind)) {
        if (UUID_RE.test(id)) targetIds.add(id)
      }
    }
    if (targetIds.size === 0) return empty

    const base = scopeWhere(request.scope)
    const [allInstances, allSteps, allBranches, allTasks, allEvents] = await Promise.all([
      targetEm.find(WorkflowInstance, base),
      targetEm.find(StepInstance, base),
      targetEm.find(WorkflowBranchInstance, base),
      targetEm.find(UserTask, base),
      targetEm.find(WorkflowEvent, base),
    ])

    const matchedInstanceIds = new Set<string>()

    for (const inst of allInstances) {
      if (
        jsonContainsId(inst.context, targetIds)
        || jsonContainsId(inst.metadata, targetIds)
      ) {
        matchedInstanceIds.add(inst.id)
      }
    }
    for (const step of allSteps) {
      if (
        jsonContainsId(step.inputData, targetIds)
        || jsonContainsId(step.outputData, targetIds)
        || jsonContainsId(step.errorData, targetIds)
      ) {
        matchedInstanceIds.add(step.workflowInstanceId)
      }
    }
    for (const branch of allBranches) {
      if (jsonContainsId(branch.contextNamespace, targetIds)) {
        matchedInstanceIds.add(branch.workflowInstanceId)
      }
    }
    for (const task of allTasks) {
      if (
        (task.assignedTo && targetIds.has(task.assignedTo))
        || (task.claimedBy && targetIds.has(task.claimedBy))
        || (task.completedBy && targetIds.has(task.completedBy))
        || jsonContainsId(task.formData, targetIds)
        || jsonContainsId(task.entityBindings, targetIds)
      ) {
        matchedInstanceIds.add(task.workflowInstanceId)
      }
    }
    for (const evt of allEvents) {
      if (
        (evt.userId && targetIds.has(evt.userId))
        || jsonContainsId(evt.eventData, targetIds)
      ) {
        matchedInstanceIds.add(evt.workflowInstanceId)
      }
    }

    if (matchedInstanceIds.size === 0) return empty

    return {
      instances: allInstances.filter((inst) => matchedInstanceIds.has(inst.id)),
      steps: allSteps.filter((step) => matchedInstanceIds.has(step.workflowInstanceId)),
      branches: allBranches.filter((branch) => matchedInstanceIds.has(branch.workflowInstanceId)),
      tasks: allTasks.filter((task) => matchedInstanceIds.has(task.workflowInstanceId)),
      events: allEvents.filter((evt) => matchedInstanceIds.has(evt.workflowInstanceId)),
    }
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const candidates: Array<{ kind: string; id: string }> = []
      for (const id of getLookupValuesByKind(lookup, 'person_id')) {
        if (UUID_RE.test(id)) candidates.push({ kind: 'customers:person', id })
      }
      for (const id of getLookupValuesByKind(lookup, 'portal_user_id')) {
        if (UUID_RE.test(id)) candidates.push({ kind: 'customer_accounts:user', id })
      }
      for (const id of getLookupValuesByKind(lookup, 'user_id')) {
        if (UUID_RE.test(id)) candidates.push({ kind: 'auth:user', id })
      }
      if (candidates.length === 0) return []

      const found: PrivacySubject[] = []
      for (const candidate of candidates) {
        const graph = await resolveGraph(em, { scope, subject: candidate, lookup: {} })
        if (graph.instances.length > 0) {
          found.push(candidate)
        }
      }
      return found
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
            outputData: step.outputData ?? null,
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
