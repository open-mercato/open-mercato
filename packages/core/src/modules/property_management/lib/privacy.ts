import { LockMode, type EntityClass, type FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyEraseResult,
  PrivacyHandler,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { E } from '#generated/entities.ids.generated'
import { Booking, Lease, LeaseProposal, LeaseVersion, SalesOperation } from '../data/entities'
import { normalizeWallClock } from './wallClock'

function scopeWhere(scope: PrivacyScope) {
  return { tenantId: scope.tenantId, ...(scope.organizationId ? { organizationId: scope.organizationId } : {}) }
}

function subjectQueries(em: EntityManager, { scope, subject }: PrivacyRequest, lockRows = false) {
  const base = scopeWhere(scope)
  const personId = subject?.kind === 'customers:person' ? subject.id : undefined
  const portalUserId = subject?.kind === 'customer_accounts:user' ? subject.id : undefined
  const options = lockRows ? { lockMode: LockMode.PESSIMISTIC_WRITE as const, refresh: true } : undefined

  function query<Entity extends object>(entity: EntityClass<Entity>, where?: FilterQuery<NoInfer<Entity>>) {
    return {
      read: (): Promise<Entity[]> => where ? findWithDecryption(em, entity, where, options, scope) : Promise.resolve([]),
      count: () => where ? em.count(entity, where) : Promise.resolve(0),
    }
  }

  const bookingParty = personId ? { bookedByPersonId: personId } : portalUserId ? { customerUserId: portalUserId } : undefined
  return {
    bookings: query(Booking, bookingParty && { ...base, ...bookingParty }),
    leases: query(Lease, personId ? { ...base, primaryContactPersonId: personId } : undefined),
    lease_proposals: query(LeaseProposal, portalUserId ? { ...base, answeredByCustomerUserId: portalUserId } : undefined),
    sales_operations: query(SalesOperation, personId ? {
      ...base,
      $or: [
        { payload: { $contains: { customerEntityId: personId } } },
        { payload: { $contains: { customerContactId: personId } } },
      ],
    } : undefined),
  }
}

function exportBooking(booking: Booking, person: boolean) {
  return {
    id: booking.id,
    organizationId: booking.organizationId,
    buildingId: booking.buildingId,
    unitId: booking.unitId,
    customerCompanyId: booking.customerCompanyId ?? null,
    ...(person ? { bookedByPersonId: booking.bookedByPersonId } : { customerUserId: booking.customerUserId }),
    startsAt: normalizeWallClock(booking.startsAt),
    endsAt: normalizeWallClock(booking.endsAt),
    status: booking.status,
    cancelReason: booking.cancelReason ?? null,
    catalogProductId: booking.catalogProductId,
    productName: booking.productName,
    billingUnit: booking.billingUnit,
    quantity: booking.quantity,
    unitPrice: booking.unitPrice,
    totalAmount: booking.totalAmount,
    currencyCode: booking.currencyCode ?? null,
    salesOrderId: booking.salesOrderId ?? null,
    notes: booking.notes ?? null,
    createdAt: booking.createdAt.toISOString(),
    updatedAt: booking.updatedAt.toISOString(),
    deletedAt: booking.deletedAt?.toISOString() ?? null,
  }
}

async function exportLeases(em: EntityManager, scope: PrivacyScope, leases: Lease[]) {
  if (!leases.length) return []
  const versions = await findWithDecryption(em, LeaseVersion, {
    ...scopeWhere(scope),
    leaseId: { $in: leases.map((lease) => lease.id) },
    $or: [
      { versionNo: 1 },
      { id: { $in: leases.flatMap((lease) => lease.currentVersionId ? [lease.currentVersionId] : []) } },
    ],
  }, undefined, scope)
  const currentById = new Map(versions.map((version) => [version.id, version]))
  const firstByLease = new Map(versions.filter((version) => version.versionNo === 1).map((version) => [version.leaseId, version]))
  return leases.map((lease) => {
    const version = lease.currentVersionId ? currentById.get(lease.currentVersionId) : firstByLease.get(lease.id)
    const terms = version?.leaseId === lease.id && version.organizationId === lease.organizationId ? version : undefined
    return {
      id: lease.id,
      organizationId: lease.organizationId,
      reference: lease.reference,
      buildingId: lease.buildingId,
      unitId: lease.unitId,
      customerCompanyId: lease.customerCompanyId,
      primaryContactPersonId: lease.primaryContactPersonId,
      status: lease.status,
      startsOn: lease.startsOn,
      endsOn: lease.endsOn,
      termMonths: lease.termMonths,
      productName: terms?.productName ?? null,
      monthlyRate: terms?.monthlyRate ?? null,
      currencyCode: terms?.currencyCode ?? null,
      salesOrderId: lease.salesOrderId ?? null,
      createdAt: lease.createdAt.toISOString(),
      updatedAt: lease.updatedAt.toISOString(),
      deletedAt: lease.deletedAt?.toISOString() ?? null,
    }
  })
}

function exportProposal(proposal: LeaseProposal) {
  return {
    id: proposal.id,
    organizationId: proposal.organizationId,
    leaseId: proposal.leaseId,
    kind: proposal.kind,
    status: proposal.status,
    startsOn: proposal.startsOn,
    endsOn: proposal.endsOn,
    months: proposal.months,
    monthlyRate: proposal.monthlyRate,
    currencyCode: proposal.currencyCode ?? null,
    message: proposal.message ?? null,
    respondBy: proposal.respondBy,
    answeredAt: proposal.answeredAt?.toISOString() ?? null,
    answeredByCustomerUserId: proposal.answeredByCustomerUserId,
    createdAt: proposal.createdAt.toISOString(),
    updatedAt: proposal.updatedAt.toISOString(),
  }
}

function exportOperation(operation: SalesOperation, personId: string | undefined) {
  return {
    id: operation.id,
    organizationId: operation.organizationId,
    kind: operation.kind,
    targetType: operation.targetType,
    targetId: operation.targetId,
    status: operation.status,
    ...(operation.payload.customerEntityId === personId ? { customerEntityId: personId } : {}),
    ...(operation.payload.customerContactId === personId ? { customerContactId: personId } : {}),
    createdAt: operation.createdAt.toISOString(),
    updatedAt: operation.updatedAt.toISOString(),
  }
}

async function anonymize(em: EntityManager, request: PrivacyRequest, dryRun: boolean): Promise<PrivacyEraseResult> {
  const queries = subjectQueries(em, request, !dryRun)
  const operations = await queries.sales_operations.read()
  const bookings = await queries.bookings.read()
  const leases = await queries.leases.read()
  const proposals = await queries.lease_proposals.read()
  const portalUser = request.subject?.kind === 'customer_accounts:user'
  const touched: PrivacyEraseResult['touched'] = []
  const ref = (entityType: string, row: { id: string; organizationId: string }) =>
    ({ entityType, recordId: row.id, organizationId: row.organizationId })

  for (const booking of bookings) {
    if (!portalUser && booking.notes == null) continue
    if (!dryRun) em.assign(booking, { notes: null, ...(portalUser ? { customerUserId: null } : {}) })
    touched.push(ref(E.property_management.booking, booking))
  }
  for (const lease of leases) {
    if (!dryRun) em.assign(lease, { primaryContactPersonId: null })
    touched.push(ref(E.property_management.lease, lease))
  }
  for (const proposal of proposals) {
    if (!dryRun) em.assign(proposal, { answeredByCustomerUserId: null })
    touched.push(ref(E.property_management.lease_proposal, proposal))
  }
  for (const operation of operations) {
    if (!dryRun) {
      const payload = { ...operation.payload }
      if (payload.customerEntityId === request.subject?.id) delete payload.customerEntityId
      if (payload.customerContactId === request.subject?.id) delete payload.customerContactId
      em.assign(operation, { payload }, { mergeObjectProperties: false })
    }
    touched.push(ref(E.property_management.sales_operation, operation))
  }
  if (!dryRun && touched.length) await em.flush()
  return { deleted: 0, anonymized: touched.length, touched, retained: [], filesToDelete: [] }
}

export function createPropertyManagementPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request) {
      const queries = subjectQueries(em, request)
      const sections = await Promise.all(Object.entries(queries).map(async ([key, query]) => ({ key, records: await query.count() })))
      return { sections: sections.filter((section) => section.records > 0), files: 0 }
    },
    async exportSubject(request) {
      const queries = subjectQueries(em, request)
      const [bookings, leases, proposals, operations] = await Promise.all([
        queries.bookings.read(), queries.leases.read(), queries.lease_proposals.read(), queries.sales_operations.read(),
      ])
      const sections = [
        { key: 'bookings', records: bookings.map((booking) => exportBooking(booking, request.subject?.kind === 'customers:person')) },
        { key: 'leases', records: await exportLeases(em, request.scope, leases) },
        { key: 'lease_proposals', records: proposals.map(exportProposal) },
        { key: 'sales_operations', records: operations.map((operation) => exportOperation(operation, request.subject?.id)) },
      ]
      return { sections: sections.filter((section) => section.records.length > 0) }
    },
    async eraseSubject(request, { dryRun }) {
      if (dryRun) return anonymize(em, request, true)
      return em.transactional((tx) => anonymize(tx, request, false))
    },
  }
}
