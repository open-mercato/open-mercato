import type { InteractionSummary, ActivitySummary, TodoLinkSummary } from '../components/detail/types'

export const CUSTOMER_INTERACTION_ENTITY_ID = 'customers:customer_interaction'
export const CUSTOMER_INTERACTION_TASK_SOURCE = 'customers:interaction'
export const CUSTOMER_INTERACTION_TASK_TYPE = 'task'
export const CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE = 'adapter:activity'
export const CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE = 'adapter:todo'
export const EXAMPLE_TODO_SOURCE = 'example:todo'
export const LEGACY_ACTIVITY_WRITE = Symbol.for('@open-mercato/core/customers/legacy-activity-write')

export type InteractionRecord = InteractionSummary & {
  authorName?: string | null
  authorEmail?: string | null
  dealTitle?: string | null
  customValues?: Record<string, unknown> | null
  _integrations?: Record<string, unknown>
}

export function isTaskInteractionType(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === CUSTOMER_INTERACTION_TASK_TYPE
}

export function isAdapterActivitySource(value: string | null | undefined): boolean {
  return value === CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE
}

export function isAdapterTodoSource(value: string | null | undefined): boolean {
  return value === CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE
}

export function mapInteractionRecordToActivitySummary(interaction: InteractionRecord): ActivitySummary {
  return {
    id: interaction.id,
    activityType: interaction.interactionType,
    subject: interaction.title ?? null,
    body: interaction.body ?? null,
    bodyFormat: interaction.bodyFormat ?? null,
    occurredAt: interaction.occurredAt ?? interaction.scheduledAt ?? null,
    createdAt: interaction.createdAt,
    updatedAt: interaction.updatedAt,
    appearanceIcon: interaction.appearanceIcon ?? null,
    appearanceColor: interaction.appearanceColor ?? null,
    entityId: interaction.entityId ?? null,
    authorUserId: interaction.authorUserId ?? null,
    authorName: interaction.authorName ?? null,
    authorEmail: interaction.authorEmail ?? null,
    dealId: interaction.dealId ?? null,
    dealTitle: interaction.dealTitle ?? null,
    customValues: interaction.customValues ?? null,
  }
}

export function mapInteractionRecordToTodoSummary(interaction: InteractionRecord): TodoLinkSummary {
  const customValues: Record<string, unknown> = { ...(interaction.customValues ?? {}) }
  const externalHref = resolveExampleIntegrationHref(interaction)
  if (interaction.priority !== undefined) customValues.priority = interaction.priority
  if (interaction.body !== undefined && customValues.description === undefined) {
    customValues.description = interaction.body ?? null
  }
  if (interaction.scheduledAt !== undefined && customValues.due_at === undefined) {
    customValues.due_at = interaction.scheduledAt ?? null
  }

  return {
    id: interaction.id,
    todoId: interaction.id,
    todoSource: CUSTOMER_INTERACTION_TASK_SOURCE,
    createdAt: interaction.createdAt,
    updatedAt: interaction.updatedAt,
    title: interaction.title ?? null,
    isDone: interaction.status === 'done',
    status: interaction.status,
    priority: interaction.priority ?? null,
    severity:
      typeof customValues.severity === 'string' && customValues.severity.trim().length
        ? customValues.severity.trim()
        : null,
    description: interaction.body ?? null,
    dueAt: interaction.scheduledAt ?? null,
    todoOrganizationId: null,
    customValues: Object.keys(customValues).length > 0 ? customValues : null,
    externalHref,
  }
}

type IntegrationCarrier = {
  _integrations?: {
    example?: { href?: string | null; syncStatus?: string | null; [key: string]: unknown }
    [key: string]: unknown
  }
}

export function resolveExampleIntegrationHref(item: IntegrationCarrier): string | null {
  const example = item._integrations?.example
  if (!example || typeof example !== 'object') return null
  return typeof example.href === 'string' && example.href.trim().length > 0 ? example.href : null
}
