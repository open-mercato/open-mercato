import { createContainer } from 'awilix'
import {
  getDefaultCoreAccessLogResourceKinds,
  resetDefaultCoreAccessLogResourceKindsForTests,
} from '@open-mercato/shared/lib/db/accessLogCoreKinds'
import {
  resolveAccessLogRetentionConfig,
  resetAccessLogRuntimeStateForTests,
} from '@open-mercato/core/modules/audit_logs/services/accessLogService'
import { register } from '../di'
import { ATTACHMENT_AUDIT_RESOURCE_KIND } from '../lib/audit'

describe('attachments DI core access log registration', () => {
  afterEach(() => {
    resetDefaultCoreAccessLogResourceKindsForTests()
    resetAccessLogRuntimeStateForTests()
  })

  it('registers attachments.attachment as a default core access-log resource kind for 7-day retention', () => {
    resetDefaultCoreAccessLogResourceKindsForTests()
    resetAccessLogRuntimeStateForTests()
    const container = createContainer()

    register(container)

    const kinds = getDefaultCoreAccessLogResourceKinds()
    expect(kinds).toContain(ATTACHMENT_AUDIT_RESOURCE_KIND)
    expect(ATTACHMENT_AUDIT_RESOURCE_KIND).toBe('attachments.attachment')

    const retention = resolveAccessLogRetentionConfig({})
    expect(retention.coreResourceKinds).toContain(ATTACHMENT_AUDIT_RESOURCE_KIND)
    expect(retention.coreRetentionDays).toBe(7)
  })
})
