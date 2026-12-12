import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyCountResult,
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyEraseTableBreakdown,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRecordRef,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { ExampleCustomerPriority, ExampleTodoBulkOperation } from '../data/entities'

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  return {
    tenantId: scope.tenantId,
    ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
  }
}

export function createExamplePrivacyHandler(em: EntityManager): PrivacyHandler {
  const loadForRequest = async (request: PrivacyRequest) => {
    const subject = request.subject
    if (!subject || !request.scope.tenantId) {
      return { priorities: [] as ExampleCustomerPriority[], bulkOps: [] as ExampleTodoBulkOperation[] }
    }
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    if (subject.kind === 'customers:person') {
      const priorities = await findWithDecryption(
        em,
        ExampleCustomerPriority,
        { ...scopeWhere(request.scope), customerId: subject.id },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      )
      return { priorities, bulkOps: [] as ExampleTodoBulkOperation[] }
    }
    if (subject.kind === 'auth:user') {
      const bulkOps = await findWithDecryption(
        em,
        ExampleTodoBulkOperation,
        { ...scopeWhere(request.scope), userId: subject.id },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      )
      return { priorities: [] as ExampleCustomerPriority[], bulkOps }
    }
    return { priorities: [] as ExampleCustomerPriority[], bulkOps: [] as ExampleTodoBulkOperation[] }
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const { priorities, bulkOps } = await loadForRequest(request)
      return {
        sections: [
          ...(priorities.length > 0 ? [{ key: 'example_customer_priorities', records: priorities.length }] : []),
          ...(bulkOps.length > 0 ? [{ key: 'example_todo_bulk_operations', records: bulkOps.length }] : []),
        ],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const { priorities, bulkOps } = await loadForRequest(request)
      return {
        sections: [
          ...(priorities.length > 0
            ? [
                {
                  key: 'example_customer_priorities',
                  records: priorities.map((row) => ({
                    id: row.id,
                    customerId: row.customerId,
                    priority: row.priority,
                    createdAt: toIso(row.createdAt),
                    updatedAt: toIso(row.updatedAt),
                  })),
                },
              ]
            : []),
          ...(bulkOps.length > 0
            ? [
                {
                  key: 'example_todo_bulk_operations',
                  records: bulkOps.map((row) => ({
                    id: row.id,
                    status: row.status,
                    succeededCount: row.succeededCount,
                    failedCount: row.failedCount,
                    createdAt: toIso(row.createdAt),
                  })),
                },
              ]
            : []),
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const { priorities, bulkOps } = await loadForRequest(request)
      const deletedRefs: PrivacyRecordRef[] = [
        ...priorities.map((row) => ({
          entityType: 'example:example_customer_priority',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
        ...bulkOps.map((row) => ({
          entityType: 'example:example_todo_bulk_operation',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
      ]
      const tableBreakdown: PrivacyEraseTableBreakdown[] = [
        ...(priorities.length > 0
          ? [{ table: 'example_customer_priorities', action: 'delete' as const, count: priorities.length }]
          : []),
        ...(bulkOps.length > 0
          ? [{ table: 'example_todo_bulk_operations', action: 'delete' as const, count: bulkOps.length }]
          : []),
      ]

      if (opts.dryRun || deletedRefs.length === 0) {
        return {
          deleted: deletedRefs.length,
          anonymized: 0,
          retained: [],
          touched: deletedRefs,
          deletedRefs,
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown,
        }
      }

      const mutate = async (tx: EntityManager): Promise<PrivacyEraseResult> => {
        if (priorities.length > 0) {
          await tx.nativeDelete(ExampleCustomerPriority, { id: { $in: priorities.map((r) => r.id) } })
        }
        if (bulkOps.length > 0) {
          await tx.nativeDelete(ExampleTodoBulkOperation, { id: { $in: bulkOps.map((r) => r.id) } })
        }
        return {
          deleted: deletedRefs.length,
          anonymized: 0,
          retained: [],
          touched: deletedRefs,
          deletedRefs,
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown,
        }
      }

      if (opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', mutate)
      }
      return em.fork().transactional(mutate)
    },
  }
}
