import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../lib/access'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { listVisibleDatasets } from '../../lib/datasets-registry'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

type DatasetSummary = {
  id: string
  moduleId: string
  labelKey: string
  descriptionKey: string | null
  entityType: string
  fieldCount: number
  joinCount: number
}

function summarize(dataset: Dataset): DatasetSummary {
  return {
    id: dataset.id,
    moduleId: dataset.moduleId,
    labelKey: dataset.labelKey,
    descriptionKey: dataset.descriptionKey ?? null,
    entityType: dataset.entityType,
    fieldCount: dataset.fields.length,
    joinCount: dataset.joins?.length ?? 0,
  }
}

export async function GET(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { auth, access, container, em } = resolved
  const organizationId = access.organizationId

  const userFeatures = access.userFeatures

  const datasets = await listVisibleDatasets(userFeatures, { em, access })
  return NextResponse.json({ items: datasets.map(summarize), total: datasets.length })
}

export const openApi = {
  GET: {
    summary: 'List visible reports datasets',
    description:
      'Returns the datasets the caller can see (needs `reports.view`: the builder lists them, and readers of a shared report need the labels). Visibility follows each dataset\'s required features. Each dataset is a curated, RBAC-aware projection over an indexed entity declared in <module>/reports.ts.',
    tags: ['Reports'],
    responses: {
      200: { description: 'Datasets visible to the caller' },
      401: { description: 'Unauthorized' },
    },
  },
}
