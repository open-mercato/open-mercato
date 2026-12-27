import type { CustomerDisplayReferences } from '@open-mercato/core/helpers/customerReferences'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerAddress, CustomerEntity, CustomerPersonProfile } from '../data/entities'

type Scope = { tenantId: string; organizationId: string }

export const readCustomerDisplayReferences: CustomerDisplayReferences = async (
  em, { tenantId, organizationId }, query,
) => {
  const scope = { tenantId, organizationId }
  const ids = 'ids' in query ? [...new Set(query.ids)] : null
  if (ids?.length === 0) return []
  const includeEmail = 'ids' in query && query.includeEmail === true
  const customers = await findWithDecryption(
    em, CustomerEntity,
    { ...scope, deletedAt: null, ...(ids ? { id: { $in: ids } } : { kind: 'company' as const }) },
    {
      fields: includeEmail
        ? ['id', 'tenantId', 'organizationId', 'displayName', 'kind', 'primaryEmail']
        : ['id', 'tenantId', 'organizationId', 'displayName', 'kind'],
      ...(ids ? {} : { limit: 25, orderBy: { id: 'asc' as const } }),
    },
    scope,
  )
  return customers.map(({ id, kind, displayName, primaryEmail }) => ({
    id, kind, displayName, primaryEmail: includeEmail ? primaryEmail ?? null : null,
  }))
}

async function resolveCustomerSnapshot(
  em: EntityManager,
  { organizationId, tenantId }: Scope,
  customerEntityId?: string | null,
  customerContactId?: string | null,
): Promise<Record<string, unknown> | null> {
  if (!customerEntityId) return null
  const customer = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: customerEntityId, organizationId, tenantId },
    { populate: ['personProfile', 'companyProfile'] },
    { organizationId, tenantId },
  )
  if (!customer) return null

  const contact = customerContactId
    ? await findOneWithDecryption(
        em,
        CustomerPersonProfile,
        { id: customerContactId, organizationId, tenantId },
        undefined,
        { organizationId, tenantId },
      )
    : null

  return {
    customer: {
      id: customer.id,
      kind: customer.kind,
      displayName: customer.displayName,
      primaryEmail: customer.primaryEmail ?? null,
      primaryPhone: customer.primaryPhone ?? null,
      personProfile: customer.personProfile
        ? {
            id: customer.personProfile.id,
            firstName: customer.personProfile.firstName ?? null,
            lastName: customer.personProfile.lastName ?? null,
            preferredName: customer.personProfile.preferredName ?? null,
          }
        : null,
      companyProfile: companyProfileSnapshot(customer.companyProfile),
    },
    contact: contact
      ? {
          id: contact.id,
          firstName: contact.firstName ?? null,
          lastName: contact.lastName ?? null,
          preferredName: contact.preferredName ?? null,
          jobTitle: contact.jobTitle ?? null,
          department: contact.department ?? null,
        }
      : null,
  }
}

/**
 * The customer entity ids a buyer's prices and groups are matched against: the customer itself,
 * then, for a person, the company it belongs to. Empty when the customer is not live in scope.
 */
async function resolveBuyerCustomerIds(
  em: EntityManager,
  scope: Scope,
  customerEntityId: string,
): Promise<string[]> {
  const { organizationId, tenantId } = scope
  const customer = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: customerEntityId, organizationId, tenantId, deletedAt: null },
    { populate: ['personProfile'] },
    scope,
  )
  if (!customer) return []
  const linkedCompany = customer.personProfile?.company
  const companyId = typeof linkedCompany === 'string' ? linkedCompany : linkedCompany?.id
  if (!companyId) return [customer.id]
  const company = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: companyId, kind: 'company', organizationId, tenantId, deletedAt: null },
    undefined,
    scope,
  )
  return company ? [customer.id, company.id] : [customer.id]
}

async function resolveAddressSnapshot(
  em: EntityManager,
  { organizationId, tenantId }: Scope,
  addressId?: string | null,
): Promise<Record<string, unknown> | null> {
  if (!addressId) return null
  const address = await findOneWithDecryption(
    em,
    CustomerAddress,
    { id: addressId, organizationId, tenantId },
    undefined,
    { tenantId, organizationId },
  )
  if (!address) return null

  return {
    id: address.id,
    name: address.name ?? null,
    purpose: address.purpose ?? null,
    companyName: address.companyName ?? null,
    recipientName: address.recipientName ?? null,
    phone: address.phone ?? null,
    addressLine1: address.addressLine1,
    addressLine2: address.addressLine2 ?? null,
    buildingNumber: address.buildingNumber ?? null,
    flatNumber: address.flatNumber ?? null,
    city: address.city ?? null,
    region: address.region ?? null,
    postalCode: address.postalCode ?? null,
    country: address.country ?? null,
    latitude: address.latitude ?? null,
    longitude: address.longitude ?? null,
    isPrimary: address.isPrimary,
  }
}

function companyProfileSnapshot(profile: CustomerEntity['companyProfile']) {
  return profile ? {
    id: profile.id,
    legalName: profile.legalName ?? null,
    brandName: profile.brandName ?? null,
    domain: profile.domain ?? null,
    websiteUrl: profile.websiteUrl ?? null,
  } : null
}

async function loadExampleCustomers(em: EntityManager, scope: Scope) {
  const customers = await findWithDecryption(
    em, CustomerEntity, { ...scope, deletedAt: null },
    { populate: ['personProfile', 'companyProfile'] }, scope,
  )
  return customers.map((customer) => ({
    id: customer.id,
    kind: customer.kind,
    displayName: customer.displayName,
    primaryEmail: customer.primaryEmail ?? null,
    primaryPhone: customer.primaryPhone ?? null,
    personProfile: customer.personProfile ? {
      id: customer.personProfile.id,
      firstName: customer.personProfile.firstName ?? null,
      lastName: customer.personProfile.lastName ?? null,
      preferredName: customer.personProfile.preferredName ?? null,
      jobTitle: customer.personProfile.jobTitle ?? null,
      department: customer.personProfile.department ?? null,
      seniority: customer.personProfile.seniority ?? null,
      timezone: customer.personProfile.timezone ?? null,
    } : null,
    companyProfile: companyProfileSnapshot(customer.companyProfile),
  }))
}

async function loadExampleAddresses(em: EntityManager, scope: Scope, customerIds: string[]) {
  if (!customerIds.length) return []
  const addresses = await findWithDecryption(
    em, CustomerAddress, { ...scope, entity: { $in: customerIds } },
    { orderBy: { isPrimary: 'desc', createdAt: 'asc' } }, scope,
  )
  return addresses.map((address) => ({
    id: address.id,
    customerId: typeof address.entity === 'string' ? address.entity : address.entity?.id,
    name: address.name ?? null,
    companyName: address.companyName ?? null,
    addressLine1: address.addressLine1,
    addressLine2: address.addressLine2 ?? null,
    city: address.city ?? null,
    region: address.region ?? null,
    postalCode: address.postalCode ?? null,
    country: address.country ?? null,
    latitude: address.latitude ?? null,
    longitude: address.longitude ?? null,
  }))
}

async function loadExampleContacts(em: EntityManager, scope: Scope, customerIds: string[]) {
  if (!customerIds.length) return []
  const contacts = await findWithDecryption(
    em, CustomerPersonProfile, { ...scope, company: { $in: customerIds } },
    { populate: ['entity', 'company'] }, scope,
  )
  return contacts.map((contact) => ({
    id: contact.id,
    firstName: contact.firstName ?? null,
    lastName: contact.lastName ?? null,
    email: contact.entity?.primaryEmail ?? null,
    phone: contact.entity?.primaryPhone ?? null,
    companyId: typeof contact.company === 'string' ? contact.company : contact.company?.id ?? null,
  }))
}

async function readCustomerAddressCustomValues(
  em: EntityManager,
  scope: Scope,
  customerId: string,
  addressId: string,
  options?: { includeCustomValues?: boolean },
): Promise<{ id: string; customValues?: unknown } | null> {
  const includeCustomValues = options?.includeCustomValues !== false
  const source = await findOneWithDecryption(
    em,
    CustomerAddress,
    { id: addressId, entity: customerId, ...scope },
    { fields: includeCustomValues ? ['id', 'tenantId', 'organizationId', 'customValues'] : ['id', 'tenantId', 'organizationId'] },
    scope,
  )
  if (!source) return null
  return includeCustomValues ? { id: source.id, customValues: source.customValues } : { id: source.id }
}

export const customerReferenceReader = {
  resolveCustomerSnapshot,
  resolveBuyerCustomerIds,
  resolveAddressSnapshot,
  readCustomerAddressCustomValues,
  loadExampleCustomers,
  loadExampleAddresses,
  loadExampleContacts,
}

export type CustomerReferenceReader = Omit<typeof customerReferenceReader, 'resolveBuyerCustomerIds'> & {
  resolveBuyerCustomerIds?: typeof resolveBuyerCustomerIds
}
export type ExampleCustomer = Awaited<ReturnType<typeof loadExampleCustomers>>[number]
export type ExampleCustomerAddress = Awaited<ReturnType<typeof loadExampleAddresses>>[number]
export type ExampleCustomerContact = Awaited<ReturnType<typeof loadExampleContacts>>[number]
