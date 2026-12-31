import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../../lib/access'
import { loadDataset } from '../../../lib/datasets-registry'
import { redactDatasetFields } from '../../../lib/field-redact'
import { describeDatasetAggregation } from '../../../lib/sql/aggregate'
import { FORMULA_FUNCTIONS } from '../../../lib/formula'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const id = ctx.params?.id
  if (!id || typeof id !== 'string') {
    return NextResponse.json(
      { error: { code: 'BAD_REQUEST', message: 'dataset id is required' } },
      { status: 400 },
    )
  }

  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { auth, access, container, em } = resolved
  const organizationId = access.organizationId

  const userFeatures = access.userFeatures

  const dataset = await loadDataset(id, userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json(
      { error: { code: 'REPORT_DATASET_NOT_FOUND', message: `Dataset '${id}' not found or not visible` } },
      { status: 404 },
    )
  }

  const redacted = redactDatasetFields(dataset, userFeatures)
  const aggregation = await describeDatasetAggregation({ container }, dataset, access.tenantId)

  // Joined (many-to-one) datasets feed "<joinId>.<field>" columns; relations
  // (one-to-many) feed cross filters. Both list only datasets and fields the
  // caller may see. Encrypted joined columns are refused by the engine for any
  // use (spec "authoring parity", joins), so they are not offered.
  const joins = []
  for (const join of redacted.joins ?? []) {
    const target = join.cardinality === 'many-to-one' ? await loadDataset(join.dataset, userFeatures) : null
    const visible = target ? redactDatasetFields(target, userFeatures).visibleFields : []
    const targetInfo = target ? await describeDatasetAggregation({ container }, target, access.tenantId) : null
    const usable = visible.filter((field) => field.kind !== 'json' && targetInfo?.fields[field.key]?.encrypted !== true)
    // The join's own name ("Customer", "Contact person") wins over the joined dataset's label.
    joins.push({ ...join, labelKey: join.labelKey ?? target?.labelKey ?? null, available: Boolean(target), fields: usable })
  }
  const relations = []
  for (const relation of redacted.relations ?? []) {
    const target = await loadDataset(relation.dataset, userFeatures)
    if (!target) continue
    relations.push({
      id: relation.id,
      dataset: relation.dataset,
      labelKey: relation.labelKey ?? target.labelKey,
      fields: redactDatasetFields(target, userFeatures).visibleFields.filter((field) => field.kind !== 'json' && field.kind !== 'custom_field'),
    })
  }

  return NextResponse.json({
    id: redacted.id,
    moduleId: redacted.moduleId,
    labelKey: redacted.labelKey,
    descriptionKey: redacted.descriptionKey ?? null,
    entityType: redacted.entityType,
    fields: redacted.visibleFields.map((field) => ({ ...field, ...(aggregation.fields[field.key] ?? {}) })),
    aggregatable: aggregation.aggregatable,
    large: redacted.large === true,
    indexedFields: redacted.indexedFields ?? [],
    joins,
    relations,
    formulaFunctions: [...FORMULA_FUNCTIONS],
    defaultSort: redacted.defaultSort ?? [],
    defaultPageSize: redacted.defaultPageSize ?? null,
    parameters: redacted.parameters ?? [],
    hiddenFieldPaths: redacted.hiddenFieldPaths,
    recordHref: redacted.recordHref ?? null,
  })
}

export const openApi = {
  GET: {
    summary: 'Get a reports dataset',
    description:
      'Returns one dataset with fields filtered by the caller\'s ACL. Hidden fields appear in `hiddenFieldPaths` so the builder can show a tooltip explaining the required feature. `aggregatable: false` marks a "list only" dataset (row-dropping query extensions, decision D3); each field carries `groupable`, `aggregatable` and `granularities` (date buckets) for SQL aggregation. `joins[]` carry the visible, unencrypted fields of each many-to-one joined dataset (`<joinId>.<field>` columns), `relations[]` the one-to-many relations usable in cross filters with the related dataset\'s visible fields, and `formulaFunctions` the functions formulas may call. `recordHref` (or null) is the backend record page of a row, `{id}` replaced by the row id.',
    tags: ['Reports'],
    responses: {
      200: { description: 'Dataset detail (fields ACL-filtered)' },
      401: { description: 'Unauthorized' },
      404: { description: 'Dataset not found or not visible to the caller' },
    },
  },
}
