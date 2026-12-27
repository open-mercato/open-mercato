import { z } from 'zod'
import { badRequest, notFound } from '@open-mercato/shared/lib/crud/errors'
import { expectedRecordVersionFor } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { MAX_CUSTOM_FIELD_KEYS_PER_RECORD } from '@open-mercato/shared/modules/entities/validation'
import { companyCreateSchema, companyUpdateSchema, personCreateSchema, personUpdateSchema } from '../data/validators'
import { requireInteractionUsersInScope } from '../lib/interactionUsers'
import { canReadCustomerParents, resolveEm, toIso } from './_shared'
import { runCustomerApi } from './api-operation'
import { translateCustomerToolMessage } from './translations'
import { assertTenantScope, type CustomersAiToolDefinition, type CustomersToolContext } from './types'

const scalar = z.union([z.string().max(10_000), z.number(), z.boolean()])
export const customFields = z.record(
  z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/).max(128).refine((key) => !['__proto__', 'constructor', 'prototype'].includes(key)),
  z.union([scalar, z.array(scalar).max(128), z.null()]),
).refine((values) => Object.keys(values).length > 0 && Object.keys(values).length <= MAX_CUSTOM_FIELD_KEYS_PER_RECORD
  && JSON.stringify(values).length <= 65_536).optional().describe('Only the requested custom field keys and values. Omitted fields are preserved.')

const omitted = { tenantId: true, organizationId: true, nextInteraction: true, tags: true } as const
const companyOmitted = { ...omitted, annualRevenue: true } as const
const extra = {
  customFields,
  ownerUserId: z.string().uuid().optional().describe('Use a userId returned by customers.list_assignable_owners.'),
}
const createPerson = personCreateSchema.omit(omitted).extend(extra).strict()
const createCompany = companyCreateSchema.omit(companyOmitted).extend(extra).strict()
const hasChanges = ({ id: _id, ...changes }: { id: string }) => Object.keys(changes).length > 0
const updatePerson = personUpdateSchema.omit(omitted).extend(extra).strict().refine(hasChanges)
const updateCompany = companyUpdateSchema.omit(companyOmitted).extend(extra).strict().refine(hasChanges)

type RecordInput = z.infer<typeof createPerson | typeof updatePerson | typeof createCompany | typeof updateCompany>
type RecordKind = 'person' | 'company'
type RecordDetail = {
  person?: Record<string, unknown>
  company?: Record<string, unknown>
  profile?: Record<string, unknown> | null
  customFields?: Record<string, unknown>
}

export async function checkIntakeReferences(
  ctx: CustomersToolContext,
  tool: CustomersAiToolDefinition,
  entityId?: string | null,
  userId?: string,
) {
  const scope = assertTenantScope(ctx)
  if (tool.isMutation && !scope.organizationId) throw badRequest(await translateCustomerToolMessage('customers.aiTools.errors.changeOrganizationRequired', 'Select a CRM organization before proposing a change'))
  if (entityId) {
    const access = resolveAiToolRecordReadGuard(ctx, tool.requiredFeatures)
    if (!(await canReadCustomerParents(access, { entityId }))) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.customerUnavailable', 'Customer unavailable'))
  }
  if (userId) await requireInteractionUsersInScope(resolveEm(ctx), scope, { ownerUserId: userId })
}

export function previewFields(current: Record<string, unknown>, changes: Record<string, unknown>) {
  const before: Record<string, unknown> = {}
  for (const key of Object.keys(changes)) {
    const snakeCase = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    before[key] = current[key] ?? current[snakeCase] ?? null
  }
  return before
}

function recordTool(kind: RecordKind, action: 'create' | 'update'): CustomersAiToolDefinition {
  const person = kind === 'person'
  const create = action === 'create'
  const resource = person ? 'people' : 'companies'
  const inputSchema = person ? (create ? createPerson : updatePerson) : (create ? createCompany : updateCompany)
  const path = `/customers/${resource}`
  const readInput = async (raw: unknown, ctx: CustomersToolContext) => {
    const input: RecordInput = inputSchema.parse(raw)
    const companyId = 'companyEntityId' in input ? input.companyEntityId : 'parentCompanyId' in input ? input.parentCompanyId : undefined
    await checkIntakeReferences(ctx, tool, companyId, input.ownerUserId)
    return input
  }

  const tool: CustomersAiToolDefinition = {
    name: `customers.${action}_${kind}`,
    displayName: `${create ? 'Create' : 'Update'} ${kind}`,
    description: create
      ? `Create one ${kind} in the active organization after checking for duplicates. Preserve the lead source. ${person ? 'Supply firstName and lastName. companyEntityId is the primary company.' : 'Supply displayName. Include typed identifiers when known.'} The returned recordId is the customer entity ID for future links.`
      : `Update one ${kind} by customer entity id. Send only fields to change. Use manage_person_company_link for secondary affiliations and manage_tag for individual tags.`,
    inputSchema,
    requiredFeatures: create
      ? [`customers.${resource}.manage`]
      : [`customers.${resource}.view`, `customers.${resource}.manage`],
    tags: ['write', 'customers'],
    isMutation: true,
    async loadBeforeRecord(raw, ctx) {
      const input = await readInput(raw, ctx)
      const entityType = `customers.${kind}`
      if (!('id' in input)) {
        return { recordId: 'new', entityType, recordVersion: null, before: {}, after: { ...input, organizationId: ctx.organizationId } }
      }
      const { id, ...changes } = input
      const detail = await runCustomerApi<RecordDetail>(ctx, { method: 'GET', path: `${path}/${id}` }, tool)
      const entity = detail[kind]
      if (!entity || entity.id !== id || entity.organizationId !== ctx.organizationId || entity.tenantId !== ctx.tenantId) {
        throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.organizationCustomerUnavailable', 'Customer unavailable in the active organization'))
      }
      const recordVersion = toIso(entity.updatedAt)
      if (!recordVersion) throw new Error('[internal] Missing customer version')
      const before = previewFields({ ...entity, ...detail.profile }, changes)
      if (changes.customFields) {
        before.customFields = Object.fromEntries(Object.keys(changes.customFields).map((key) => [key, detail.customFields?.[key] ?? null]))
      }
      return { recordId: id, entityType, recordVersion, before, after: changes }
    },
    async handler(raw, ctx) {
      const input = await readInput(raw, ctx)
      const id = 'id' in input ? input.id : null
      const result = await runCustomerApi<{ id?: string; updatedAt?: string }>(ctx, {
        method: id ? 'PUT' : 'POST',
        path,
        body: input,
        ...(id ? { expectedUpdatedAt: expectedRecordVersionFor(ctx, id) } : {}),
      }, tool)
      const recordId = id ?? result.id
      if (!recordId) throw new Error('[internal] CRM returned no customer entity ID')
      return {
        recordId,
        commandName: `customers.${resource}.${action}`,
        after: { ...input, id: recordId, updatedAt: result.updatedAt },
      }
    },
  }
  return tool
}

const intakeRecordTools: CustomersAiToolDefinition[] = [
  recordTool('person', 'create'),
  recordTool('person', 'update'),
  recordTool('company', 'create'),
  recordTool('company', 'update'),
]

export default intakeRecordTools
