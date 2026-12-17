import { NextResponse } from 'next/server'
import { measureAlias, type Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { resolveReportsRequestAccess } from '../../../lib/access'
import { loadDataset } from '../../../lib/datasets-registry'
import { isFieldVisible } from '../../../lib/field-redact'
import { formulaValidateSchema } from '../../../data/validators'
import {
  datasetIdentifierResolver,
  FORMULA_FUNCTIONS,
  formulaIdentifiers,
  FormulaError,
  formulaKindType,
  parseFormula,
  checkFormula,
  type IdentifierResolver,
} from '../../../lib/formula'
import { reportsErrorSchema, reportsTag } from '../../openapi'
import { z } from 'zod'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.author'] },
}

/**
 * Builder formula editor: parse + type-check one formula against a dataset
 * (row scope) or against measure aliases (summary scope). Answers 200 with
 * `{ ok: true, type }` or `{ ok: false, error: { reason, message, position } }`.
 * Read-only: no statement runs.
 */
export async function POST(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved

  let body: unknown = {}
  try {
    body = await req.json()
  } catch {
    body = {}
  }
  const parsed = formulaValidateSchema.safeParse(body ?? {})
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid formula validation body',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
      },
      { status: 400 },
    )
  }
  const input = parsed.data
  const dataset = await loadDataset(input.datasetId, access.userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json(
      { error: { code: 'REPORT_DATASET_NOT_FOUND', message: `Dataset '${input.datasetId}' not found or not visible` } },
      { status: 404 },
    )
  }

  let resolver: IdentifierResolver
  if (input.scope === 'summary') {
    const aliases = new Set([...(input.measures ?? []).map((measure) => measureAlias(measure)), ...(input.summaryAliases ?? [])])
    resolver = (name) => (aliases.has(name) ? 'number' : null)
  } else {
    const joined: Record<string, Dataset> = {}
    for (const join of dataset.joins ?? []) {
      const target = await loadDataset(join.dataset, access.userFeatures)
      if (target) joined[join.dataset] = target
    }
    const base = datasetIdentifierResolver(dataset, joined)
    resolver = (name) => {
      const dot = name.indexOf('.')
      const join = dot > 0 ? dataset.joins?.find((entry) => entry.id === name.slice(0, dot)) : undefined
      const acl = join ? joined[join.dataset]?.fieldAcl : dataset.fieldAcl
      const path = join ? name.slice(dot + 1) : name
      if (!isFieldVisible(path, acl, access.userFeatures).allowed) return null
      return base(name)
    }
  }

  try {
    const ast = parseFormula(input.expr)
    const type = checkFormula(ast, resolver, { scope: input.scope })
    if (input.kind) {
      const expected = formulaKindType(input.kind)
      if (type !== 'null' && type !== expected) {
        throw new FormulaError('type_mismatch', `The formula produces ${type} but its type is ${input.kind}`)
      }
    }
    return NextResponse.json({ ok: true, type, identifiers: Array.from(formulaIdentifiers(ast)) })
  } catch (err) {
    if (!(err instanceof FormulaError)) throw err
    return NextResponse.json({
      ok: false,
      error: { reason: err.reason, message: err.message, ...(err.position !== undefined ? { position: err.position } : {}), ...(err.identifier ? { identifier: err.identifier } : {}) },
    })
  }
}

const formulaValidateResponseSchema = z.union([
  z.object({ ok: z.literal(true), type: z.enum(['number', 'text', 'date', 'boolean', 'null']), identifiers: z.array(z.string()) }),
  z.object({
    ok: z.literal(false),
    error: z.object({ reason: z.string(), message: z.string(), position: z.number().optional(), identifier: z.string().optional() }),
  }),
])

export const openApi = {
  tag: reportsTag,
  summary: 'Validate a report formula',
  methods: {
    POST: {
      summary: 'Parse and type-check a formula',
      description: `Checks a row-level formula against the dataset fields visible to the caller (scope \`row\`) or a summary formula against measure aliases (scope \`summary\`). Functions: ${FORMULA_FUNCTIONS.join(', ')}.`,
      requestBody: { contentType: 'application/json', schema: formulaValidateSchema },
      responses: [{ status: 200, description: 'Validation outcome', schema: formulaValidateResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid body', schema: reportsErrorSchema },
        { status: 404, description: 'Dataset not found or not visible', schema: reportsErrorSchema },
      ],
    },
  },
}
