import { z, type ZodTypeAny } from 'zod'
import type { OpenApiResponseDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  createCrudOpenApiFactory,
  createPagedListResponseSchema as createSharedPagedListResponseSchema,
  defaultCreateResponseSchema as sharedDefaultCreateResponseSchema,
  defaultOkResponseSchema as sharedDefaultOkResponseSchema,
  type CrudOpenApiOptions,
} from '@open-mercato/shared/lib/openapi/crud'

export const lastContactedAtSchema = z.string()
  .check(z.stringFormat('date-time', z.regexes.datetime({})))
  .readonly()
  .nullable()
  .optional()
  .meta({
    readOnly: true,
    format: 'date-time',
    description: "Latest completed call, email or meeting visible to the caller; null when none is visible; absent when the caller lacks `customers.interactions.view` in the record's organization.",
  })

const lastContactedErrorSchema = z.object({ error: z.string() })

export const lastContactedListParametersError: OpenApiResponseDoc = {
  status: 400,
  description: 'Invalid list parameters. Sorting or filtering by last_contacted_at is not supported.',
  schema: lastContactedErrorSchema,
}

export const lastContactedListUnavailableError: OpenApiResponseDoc = {
  status: 500,
  description: 'The last contacted dates could not be resolved. The response carries no items.',
  schema: lastContactedErrorSchema,
}

export const lastContactedDetailUnavailableError: OpenApiResponseDoc = {
  status: 500,
  description: 'The last contacted date could not be resolved. The response carries no record.',
  schema: lastContactedErrorSchema,
}

export function withListGetErrors(doc: OpenApiRouteDoc, errors: OpenApiResponseDoc[]): OpenApiRouteDoc {
  const listGet = doc.methods?.GET
  if (!listGet) return doc
  return { ...doc, methods: { ...doc.methods, GET: { ...listGet, errors: [...(listGet.errors ?? []), ...errors] } } }
}

export const defaultCreateResponseSchema = sharedDefaultCreateResponseSchema
export const defaultOkResponseSchema = sharedDefaultOkResponseSchema

export function createPagedListResponseSchema(itemSchema: ZodTypeAny) {
  return createSharedPagedListResponseSchema(itemSchema, { paginationMetaOptional: true })
}

const buildCustomersCrudOpenApi = createCrudOpenApiFactory({
  defaultTag: 'Customers',
  defaultCreateResponseSchema,
  defaultOkResponseSchema,
  makeListDescription: ({ pluralLower }) =>
    `Returns a paginated collection of ${pluralLower} scoped to the authenticated organization.`,
})

export function createCustomersCrudOpenApi(options: CrudOpenApiOptions): OpenApiRouteDoc {
  return buildCustomersCrudOpenApi(options)
}
