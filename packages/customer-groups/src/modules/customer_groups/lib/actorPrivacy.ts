import type { PrivacyHandler, PrivacyScope } from '@open-mercato/shared/modules/privacy'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { CustomerCreditAccount, CustomerCreditLedgerEntry } from '../data/entities'

export function createCreditPrivacyHandler(em: EntityManager): PrivacyHandler {
  const staff = createActorRetentionPrivacyHandler([
    {
      table: 'customer_credit_accounts',
      count: (scope, actorId) => em.count(CustomerCreditAccount, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        updatedByUserId: actorId,
      }),
    },
    {
      table: 'customer_credit_ledger_entries',
      count: (scope, actorId) => em.count(CustomerCreditLedgerEntry, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        createdByUserId: actorId,
      }),
    },
  ])

  function accountScope(scope: PrivacyScope, personId: string) {
    return {
      tenantId: scope.tenantId,
      ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
      customerId: personId,
    }
  }

  const people = createActorRetentionPrivacyHandler([
    {
      table: 'customer_credit_accounts',
      count: (scope, personId) => em.count(CustomerCreditAccount, accountScope(scope, personId)),
    },
    {
      table: 'customer_credit_ledger_entries',
      count: async (scope, personId) => {
        const accountIds = await em.find(CustomerCreditAccount, accountScope(scope, personId), { fields: ['id'] })
        if (!accountIds.length) return 0
        return em.count(CustomerCreditLedgerEntry, {
          tenantId: scope.tenantId,
          ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
          creditAccountId: { $in: accountIds.map(({ id }) => id) },
        })
      },
    },
  ], { subjectKind: 'customers:person', identifierKind: 'person_id' })

  return {
    ...staff,
    async findSubjects(scope, lookup) {
      const [staffSubjects, personSubjects] = await Promise.all([
        staff.findSubjects(scope, lookup),
        people.findSubjects(scope, lookup),
      ])
      return [...staffSubjects, ...personSubjects]
    },
    countSubject: (request) => (request.subject?.kind === 'customers:person' ? people : staff).countSubject(request),
    eraseSubject: (request, options) => (request.subject?.kind === 'customers:person' ? people : staff).eraseSubject(request, options),
  }
}
