import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import type { EudrCommodity, EudrStatementStatus } from '../data/validators'

type LinkedStatement = { id: string; status: EudrStatementStatus; commodity: EudrCommodity }

export async function loadSubmissionStatements(ids: string[]): Promise<Map<string, LinkedStatement>> {
  const uniqueIds = [...new Set(ids.filter(Boolean))]
  if (!uniqueIds.length) return new Map()
  const params = new URLSearchParams({ ids: uniqueIds.join(','), pageSize: String(uniqueIds.length) })
  try {
    const call = await apiCall<{ items?: LinkedStatement[] }>(`/api/eudr/statements?${params}`, {
      headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' },
    })
    if (!call.ok || !Array.isArray(call.result?.items)) return new Map()
    return new Map(call.result.items.map((item) => [item.id, item]))
  } catch (error) {
    reportTelemetryError(error, { module: 'eudr', code: 'eudr.submission_statements_load_failed' })
    return new Map()
  }
}
