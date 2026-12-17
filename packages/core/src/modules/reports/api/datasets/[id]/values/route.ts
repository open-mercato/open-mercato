import { NextResponse } from 'next/server'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { loadDataset } from '../../../../lib/datasets-registry'
import { FieldAclDeniedError } from '../../../../lib/field-redact'
import { datasetValuesQuerySchema } from '../../../../data/validators'
import { runInTier } from '../../../../lib/tiered-run'
import { executeReport } from '../../../../lib/execute'
import { runErrorResponse } from '../../../../lib/run-errors'
import { buildDistinctValuesDefinition, readDistinctValues } from '../../../../lib/dataset-values'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const id = ctx.params?.id
  if (!id) return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'dataset id is required' } }, { status: 400 })
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, container, em } = resolved

  const url = new URL(req.url)
  const parsed = datasetValuesQuerySchema.safeParse({
    field: url.searchParams.get('field') ?? undefined,
    search: url.searchParams.get('search') ?? undefined,
    limit: url.searchParams.get('limit') ?? undefined,
  })
  if (!parsed.success) return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'field is required; limit ≤ 200' } }, { status: 400 })

  const dataset = await loadDataset(id, access.userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json({ error: { code: 'REPORT_DATASET_NOT_FOUND', message: `Dataset '${id}' not found or not visible` } }, { status: 404 })
  }
  const built = buildDistinctValuesDefinition(dataset, parsed.data)
  if (!built.ok) return NextResponse.json({ error: { code: built.code, message: 'This field cannot be used for filter values' } }, { status: 400 })

  const queryEngine = container.resolve('queryEngine') as QueryEngine
  try {
    const outcome = await runInTier({
      tier: 'interactive',
      input: {
        dataset,
        definition: built.definition as ReportDefinition,
        userFeatures: access.userFeatures,
        userId: access.userId,
        tenantId: access.tenantId,
        organizationId: access.organizationId,
        aggregateDeps: { em, container },
        signal: req.signal,
      },
      execute: (attempt) => executeReport(queryEngine, attempt),
    })
    if (outcome.status !== 'ok') {
      return NextResponse.json({ items: [], truncated: true, status: 'too_heavy' })
    }
    const field = dataset.fields.find((candidate) => candidate.key === parsed.data.field)
    const items = readDistinctValues(outcome.result, parsed.data.field, { search: built.clientSearch, limit: parsed.data.limit, field })
    return NextResponse.json({ items, truncated: outcome.result.rows.length >= built.definition.limit })
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      return NextResponse.json({ error: { code: err.code, message: 'You may not see this field', fields: err.fields } }, { status: 403 })
    }
    const userError = runErrorResponse(err)
    if (userError) return userError
    throw err
  }
}

export const openApi = {
  tag: reportsTag,
  summary: 'Distinct field values',
  methods: {
    GET: {
      summary: 'Distinct values of a dataset field (dashboard filter pickers)',
      description:
        'Runs a one-dimension SQL aggregate (`GROUP BY field`, interactive tier) with the caller\'s ACL and returns up to `limit` (≤ 200) values with display labels (FK labels resolved, enum labels) and row counts. `search` narrows text fields in SQL and other fields by label. Encrypted and non-groupable fields are refused.',
      tags: [reportsTag],
      query: datasetValuesQuerySchema,
      responses: [{ status: 200, description: '`{ items: [{ value, label, count }], truncated }`' }],
      errors: [
        { status: 400, description: 'Missing field, or a field that cannot be grouped', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Field ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Dataset not found or not visible', schema: reportsErrorSchema },
      ],
    },
  },
}
