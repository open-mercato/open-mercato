import { z } from 'zod'
import { RECORD_ACCESS_META_KEY } from '@open-mercato/shared/lib/access/types'
import { buildRecordAccessState } from '@open-mercato/ui/backend/access/useRecordAccess'
import { companyIdentifierDraftSchema } from '../../data/validators'

export const identifierResource = 'customers/company-identifiers'

const draft = companyIdentifierDraftSchema.shape
const timestamp = z.string().datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)))
const itemSchema = z.object({
  id: z.string().uuid(),
  companyEntityId: z.string().uuid(),
  category: draft.category.optional().catch(undefined),
  type: draft.type.optional().catch(undefined),
  country: draft.country.nullable().optional().catch(undefined),
  value: draft.value.optional().catch(undefined),
  rawValue: draft.value.optional().catch(undefined),
  isPrimary: z.boolean().optional().catch(undefined),
  verifiedAt: timestamp.nullable().optional().catch(undefined),
  verificationSource: z.string().trim().regex(/[\p{L}\p{N}]/u).nullable().optional().catch(undefined),
  updatedAt: timestamp.optional().catch(undefined),
  [RECORD_ACCESS_META_KEY]: z.unknown().optional(),
}).transform((row) => {
  const access = buildRecordAccessState(row)
  const concealed = (...names: string[]) => names.some((name) => access.isHidden(name) || access.isMasked(name))
  if (concealed('value', 'rawValue', 'raw_value')) {
    delete row.value
    delete row.rawValue
  }
  for (const field of ['category', 'type', 'country', 'isPrimary', 'verifiedAt', 'verificationSource', 'updatedAt'] as const) {
    if (concealed(field, field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`))) delete row[field]
  }
  return row
})

export const identifierPageSchema = z.object({
  items: z.array(itemSchema),
  total: z.number().int().nonnegative(),
  totalIsCapped: z.boolean().optional(),
})
export type Identifier = z.infer<typeof itemSchema>
const editFields = ['category', 'type', 'country', 'value', 'rawValue'] as const
export type EditableIdentifier = Identifier & Required<Pick<Identifier, typeof editFields[number] | 'updatedAt' | 'isPrimary'>>

export function canEditRow(row: Identifier): row is EditableIdentifier {
  const access = buildRecordAccessState(row)
  return access.canEdit && access.levelOf('raw_value') === 'editable'
    && row.updatedAt !== undefined && row.isPrimary !== undefined
    && (row.country !== null || (row.type === 'generic_tax' && row.category === 'tax'))
    && editFields.every((name) => row[name] !== undefined && access.levelOf(name) === 'editable')
}
