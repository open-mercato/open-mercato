import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

/** @internal Carries the trusted import fields across command and route bundles. */
export const inventoryImportIdentity = Symbol.for('openMercato.wms.inventoryImportIdentity')

export type InventoryImportCommandContext = CommandRuntimeContext & {
  [inventoryImportIdentity]?: Readonly<{
    tenantId: string
    organizationId: string
    referenceId: string
    metadata: Readonly<{
      source: 'csv_import'
      importBatchId: string
      importRowNumber: number
      targetQuantity: number | undefined
      csvImportSubmittedRowFingerprint: string
    }>
  }>
}
