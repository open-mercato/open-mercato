import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { DataSyncAdapter } from './adapter'

export function supportsSyncDirection(adapter: DataSyncAdapter, direction: 'import' | 'export'): boolean {
  if (adapter.direction !== 'bidirectional' && adapter.direction !== direction) return false
  return typeof (direction === 'import' ? adapter.streamImport : adapter.streamExport) === 'function'
}

export async function unsupportedDirectionError() {
  const { translate } = await resolveTranslations()
  return {
    code: 'unsupportedDirection',
    error: translate('data_sync.errors.unsupportedDirection', 'This integration does not support the requested sync direction.'),
  }
}
