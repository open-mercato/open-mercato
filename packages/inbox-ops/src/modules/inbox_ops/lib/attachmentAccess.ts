import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import {
  isAttachmentAccessRegistryInvalid,
  isAttachmentAccessRegistryInvalidError,
  listUnguardedAttachmentReaders,
} from '@open-mercato/core/modules/attachments'
import { resolveAttachmentMaxBytes } from '@open-mercato/core/modules/attachments/lib/upload-limits'

function attachmentsDisabled(): boolean {
  const modules = tryGetModules()
  return modules !== null && !isModuleEnabled('attachments', modules)
}

export function inboundAccessUnavailable(): boolean {
  return attachmentsDisabled() || isAttachmentAccessRegistryInvalid()
}

export function inboundFileLimit(): number {
  return attachmentsDisabled() ? 0 : resolveAttachmentMaxBytes(null)
}

export { isAttachmentAccessRegistryInvalidError, listUnguardedAttachmentReaders }
