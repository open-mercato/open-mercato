import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { ExampleCustomersSyncScope } from './runtime'

export const CUSTOMER_INTERACTION_TASK_TYPE = 'task'
export const CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE = 'adapter:todo'
export const EXAMPLE_TODO_LINK_SOURCE = 'example:todo'

export type CustomerInteractionSnapshot = {
  id: string
  interactionType: string
  status: string
  source: string | null
  title: string | null
  body: string | null
  priority: number | null
  updatedAt: string
  customValues: Record<string, unknown> | null
}

export type CustomerInteractionSummary = {
  id: string
  title: string | null
  status: string
  interactionType: string
  customer: { id: string; displayName: string | null; kind: string | null } | null
}

export type CustomerTodoLinkRow = {
  id: string
  entityId: string
  todoId: string
  createdByUserId: string | null
  createdAt: Date
}

export type CustomerTodoLinkSnapshot = Omit<CustomerTodoLinkRow, 'entityId'> & { entityId: string | null }

/**
 * The slice of the customers-owned `customerInteractionReader` DI service this bridge reads through.
 * Declared structurally so the module compiles and stays inert in an app that ships without customers.
 */
export type CustomerInteractionReader = {
  loadInteractionSnapshot: (
    em: EntityManager,
    scope: ExampleCustomersSyncScope,
    interactionId: string,
  ) => Promise<CustomerInteractionSnapshot | null>
  findInteractionStatus: (
    em: EntityManager,
    scope: ExampleCustomersSyncScope,
    interactionId: string,
  ) => Promise<{ id: string; status: string } | null>
  loadInteractionSummaries: (
    em: EntityManager,
    scope: { tenantId: string; organizationIds: string[] | null },
    interactionIds: string[],
  ) => Promise<CustomerInteractionSummary[]>
  findTodoLink: (
    em: EntityManager,
    scope: ExampleCustomersSyncScope,
    input: { todoId: string; todoSource: string },
  ) => Promise<CustomerTodoLinkSnapshot | null>
  listTodoLinks: (
    em: EntityManager,
    scope: ExampleCustomersSyncScope,
    input: { todoSource: string; limit: number; after?: { createdAt: Date; id: string } | null },
  ) => Promise<CustomerTodoLinkRow[]>
}

export function resolveCustomerInteractionReader(container: SoftResolver): CustomerInteractionReader | undefined {
  return tryResolve<CustomerInteractionReader>(container, 'customerInteractionReader')
}
