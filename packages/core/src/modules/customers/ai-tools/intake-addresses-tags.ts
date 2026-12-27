import { z } from 'zod'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { expectedRecordVersionFor } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { addressCreateSchema, addressUpdateSchema, tagAssignmentSchema } from '../data/validators'
import { toIso } from './_shared'
import { runCustomerApi } from './api-operation'
import { checkIntakeReferences, previewFields } from './intake-records'
import { translateCustomerToolMessage } from './translations'
import type { CustomersAiToolDefinition } from './types'

const addressScope = { organizationId: true, tenantId: true, entityId: true } as const
const newAddressFields = addressCreateSchema.omit(addressScope).strict()
const addressFields = addressUpdateSchema.omit({ ...addressScope, id: true }).strict()
const addressInput = z.strictObject({
  action: z.enum(['create', 'update']),
  entityId: z.string().uuid(),
  addressId: z.string().uuid().optional(),
  fields: addressFields,
}).refine(({ action, addressId, fields }) => action === 'create'
  ? !addressId && newAddressFields.safeParse(fields).success && Boolean(fields.addressLine1?.trim())
  : Boolean(addressId) && Object.keys(fields).length > 0)

const manageAddress: CustomersAiToolDefinition = {
  name: 'customers.manage_address',
  displayName: 'Manage customer address',
  description: 'Create or update one address for a customer entity. For create supply fields.addressLine1. For update supply addressId from list_addresses and only the changed fields. Setting isPrimary can demote other primary addresses.',
  inputSchema: addressInput,
  requiredFeatures: ['customers.activities.view', 'customers.activities.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  async loadBeforeRecord(raw, ctx) {
    const { entityId, addressId, fields } = addressInput.parse(raw)
    await checkIntakeReferences(ctx, manageAddress, entityId)
    const entityType = 'customers.customer_address'
    if (!addressId) return { entityType, recordId: 'new', recordVersion: null, before: {}, after: { entityId, ...fields } }
    const { items } = await runCustomerApi<{ items: Array<Record<string, unknown>> }>(ctx, {
      method: 'GET', path: '/customers/addresses', query: { id: addressId, entityId, pageSize: 1 },
    }, manageAddress)
    const address = items.find((item) => item.id === addressId && (item.entity_id ?? item.entityId) === entityId)
    const recordVersion = toIso(address?.updated_at ?? address?.updatedAt)
    if (!address || !recordVersion) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.addressUnavailable', 'Address unavailable for this customer'))
    return { entityType, recordId: addressId, recordVersion, before: previewFields(address, fields), after: fields }
  },
  async handler(raw, ctx) {
    const { action, entityId, addressId, fields } = addressInput.parse(raw)
    await checkIntakeReferences(ctx, manageAddress, entityId)
    const expectedUpdatedAt = addressId
      ? expectedRecordVersionFor(ctx, addressId) ?? (await manageAddress.loadBeforeRecord!(raw, ctx))?.recordVersion
      : undefined
    const result = await runCustomerApi<{ id?: string }>(ctx, {
      path: '/customers/addresses',
      ...(addressId
        ? { method: 'PUT', body: { id: addressId, ...fields }, expectedUpdatedAt }
        : { method: 'POST', body: { entityId, ...fields } }),
    }, manageAddress)
    return { recordId: addressId ?? result.id, commandName: `customers.addresses.${action}`, after: { entityId, ...fields } }
  },
}

const tagInput = tagAssignmentSchema.omit({ tenantId: true, organizationId: true })
  .extend({ action: z.enum(['assign', 'unassign']) }).strict()

const manageTag: CustomersAiToolDefinition = {
  name: 'customers.manage_tag',
  displayName: 'Manage a customer tag',
  description: 'Assign or unassign a single existing tag by tagId from list_tags on a person or company entity. Other tags are preserved.',
  inputSchema: tagInput,
  requiredFeatures: ['customers.activities.view', 'customers.activities.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  isDestructive: (raw) => tagInput.parse(raw).action === 'unassign',
  async loadBeforeRecord(raw, ctx) {
    const { entityId, tagId, action } = tagInput.parse(raw)
    await checkIntakeReferences(ctx, manageTag, entityId)
    const { items } = await runCustomerApi<{ items: Array<{ id: string; label: string }> }>(ctx, {
      method: 'GET', path: '/customers/tags', query: { ids: tagId, pageSize: 1 },
    }, manageTag)
    const tag = items.find((item) => item.id === tagId)
    if (!tag) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.tagUnavailable', 'Customer tag unavailable'))
    return {
      recordId: entityId, entityType: 'customers.tagAssignment', recordVersion: null,
      before: {}, after: { action, entityId, tagId, label: tag.label },
    }
  },
  async handler(raw, ctx) {
    const { action, entityId, tagId } = tagInput.parse(raw)
    await checkIntakeReferences(ctx, manageTag, entityId)
    await runCustomerApi(ctx, {
      method: 'POST', path: `/customers/tags/${action}`, body: { entityId, tagId },
    }, manageTag)
    return { recordId: entityId, commandName: `customers.tags.${action}`, after: { entityId, tagId, assigned: action === 'assign' } }
  },
}

const intakeAddressTools: CustomersAiToolDefinition[] = [manageAddress, manageTag]

export default intakeAddressTools
