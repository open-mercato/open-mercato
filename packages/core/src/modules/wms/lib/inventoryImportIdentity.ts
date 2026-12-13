import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

/** @internal Carries the trusted import fields outside the interceptor input. */
export const inventoryImportIdentity = Symbol('wms.inventoryImportIdentity')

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
