import { createHash } from 'node:crypto'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

export const importedPlotId = Symbol('eudr.importedPlotId')

export type PlotImportCommandContext = CommandRuntimeContext & {
  [importedPlotId]?: string
}

export function deriveImportedPlotId(
  scope: { tenantId: string; organizationId: string },
  jobId: string,
  featureIndex: number,
): string {
  const identity = JSON.stringify([
    'eudr.plots.import',
    scope.tenantId.toLowerCase(),
    scope.organizationId.toLowerCase(),
    jobId.toLowerCase(),
    featureIndex,
  ])
  const bytes = createHash('sha256').update(identity).digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
