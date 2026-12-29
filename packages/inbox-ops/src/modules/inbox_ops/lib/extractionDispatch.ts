import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { InboxEmail } from '../data/entities'
import { emitInboxOpsEvent } from '../events'

const logger = createLogger('inbox_ops').child({ component: 'extraction-dispatch' })

// The email itself is the durable job. It stays received until a worker
// claims it, including when the process exits between commit and dispatch.
export async function dispatchExtraction(email: InboxEmail): Promise<boolean> {
  const { id: emailId, tenantId, organizationId, forwardedByAddress, subject } = email
  try {
    await emitInboxOpsEvent('inbox_ops.email.received', {
      emailId, tenantId, organizationId, forwardedByAddress, subject,
    }, { persistent: true, tenantId, organizationId })
    return true
  } catch (error) {
    logger.error('Failed to dispatch extraction', { emailId, err: error })
    reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.extraction_dispatch_failed' })
    return false
  }
}
