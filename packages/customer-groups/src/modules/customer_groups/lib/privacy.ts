import type { EntityManager } from '@mikro-orm/postgresql'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { CustomerGroupMembership } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Customer groups & memberships are tenant-scoped (`organization_id` is nullable).
function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) return { tenantId: scope.tenantId }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    filesToDelete: [],
    deletedRefs: [],
    anonymizedRefs: [],
    blockers: [],
    tableBreakdown: [],
  }
}

export function createCustomerGroupsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const assignmentRetention = (ownerEm: EntityManager) => createActorRetentionPrivacyHandler([
    {
      table: 'customer_group_memberships',
      count: (scope, actorId) => ownerEm.count(CustomerGroupMembership, {
        ...scopeWhere(scope),
        assignedByUserId: actorId,
      }),
    },
  ])
  const staff = assignmentRetention(em)

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const personIds = new Set(getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id)))
      const staffIds = new Set(getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id)))
      if (!personIds.size && !staffIds.size) return []

      const memberships = await em.find(
        CustomerGroupMembership,
        {
          $and: [
            scopeWhere(scope),
            {
              $or: [
                ...(personIds.size ? [{ customerId: { $in: [...personIds] } }] : []),
                ...(staffIds.size ? [{ assignedByUserId: { $in: [...staffIds] } }] : []),
              ],
            },
          ],
        },
        { fields: ['customerId', 'assignedByUserId'] },
      )
      const found = new Map<string, PrivacySubject>()
      for (const { customerId, assignedByUserId } of memberships) {
        if (personIds.has(customerId)) {
          found.set(`customers:person:${customerId}`, { kind: 'customers:person', id: customerId })
        }
        if (assignedByUserId && staffIds.has(assignedByUserId)) {
          found.set(`auth:user:${assignedByUserId}`, { kind: 'auth:user', id: assignedByUserId })
        }
      }
      return [...found.values()]
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject || !request.scope.tenantId || !UUID_RE.test(request.subject.id)) {
        return { sections: [], files: 0 }
      }
      if (request.subject.kind === 'auth:user') return staff.countSubject(request)
      if (request.subject.kind !== 'customers:person') return { sections: [], files: 0 }

      const count = await em.count(CustomerGroupMembership, {
        ...scopeWhere(request.scope),
        customerId: request.subject.id,
      })
      return {
        sections: count > 0 ? [{ key: 'customer_group_memberships', records: count }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.subject || request.subject.kind !== 'customers:person' || !request.scope.tenantId) {
        return { sections: [] }
      }
      if (!UUID_RE.test(request.subject.id)) return { sections: [] }

      const memberships = await em.find(
        CustomerGroupMembership,
        { ...scopeWhere(request.scope), customerId: request.subject.id },
        { orderBy: { createdAt: 'asc' } },
      )
      if (memberships.length === 0) return { sections: [] }

      return {
        sections: [
          {
            key: 'customer_group_memberships',
            records: memberships.map((row) => ({
              id: row.id,
              groupId: row.groupId,
              customerId: row.customerId,
              source: row.source,
              validFrom: toIso(row.validFrom),
              validUntil: toIso(row.validUntil),
              notes: row.notes ?? null,
              createdAt: toIso(row.createdAt),
              updatedAt: toIso(row.updatedAt),
              deletedAt: toIso(row.deletedAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        if (!request.subject || !request.scope.tenantId || !UUID_RE.test(request.subject.id)) {
          return emptyEraseResult()
        }
        if (request.subject.kind === 'auth:user') return assignmentRetention(ownerEm).eraseSubject(request, opts)
        if (request.subject.kind !== 'customers:person') return emptyEraseResult()

        const base = scopeWhere(request.scope)
        const memberships = await ownerEm.find(
          CustomerGroupMembership,
          { ...base, customerId: request.subject.id },
          { fields: ['id', 'organizationId'] },
        )
        if (memberships.length === 0) return emptyEraseResult()

        const deletedRefs: PrivacyRecordRef[] = memberships.map((row) => ({
          entityType: 'customer_groups:customer_group_membership',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        }))

        const tableBreakdown = [
          { table: 'customer_group_memberships', action: 'delete' as const, count: memberships.length },
        ]

        if (opts.dryRun) {
          return {
            deleted: memberships.length,
            anonymized: 0,
            retained: [],
            touched: deletedRefs,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs: [],
            blockers: [],
            tableBreakdown,
          }
        }

        const mutate = async (tx: EntityManager) => {
          await tx.nativeDelete(CustomerGroupMembership, {
            ...base,
            id: { $in: memberships.map((row) => row.id) },
          })
        }

        if (ownerTx) await mutate(ownerTx)
        else await em.fork().transactional(mutate)

        return {
          deleted: memberships.length,
          anonymized: 0,
          retained: [],
          touched: deletedRefs,
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs: [],
          blockers: [],
          tableBreakdown,
        }
      }

      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', erase) : erase()
    },
  }
}
