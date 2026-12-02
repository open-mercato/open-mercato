import type { EntityManager } from '@mikro-orm/postgresql'
import { ATTACHMENT_STAGING_DISABLED_MESSAGE, stageAttachments } from '../lib/runtime/attachmentStager'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ATTACHMENT_ID = '33333333-3333-4333-8333-333333333333'

function buildArgs(attachmentIds: string[]) {
  const resolve = jest.fn()
  const em = { findOne: jest.fn(), find: jest.fn() }
  return {
    resolve,
    em,
    args: {
      container: { resolve: resolve as <T = unknown>(name: string) => T },
      em: em as unknown as EntityManager,
      files: { attachments: attachmentIds.map((attachmentId) => ({ attachmentId, ocrText: false })) },
      inDir: '/tmp/agent-run/in',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    },
  }
}

describe('stageAttachments — fail-closed without owner-access checks', () => {
  it('refuses a requested attachment before resolving storage or reading the record', async () => {
    const { args, resolve, em } = buildArgs([ATTACHMENT_ID])

    await expect(stageAttachments(args)).rejects.toThrow(ATTACHMENT_STAGING_DISABLED_MESSAGE)

    expect(resolve).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
  })

  it('stages nothing and does not throw when the run requests no attachments', async () => {
    const { args, resolve } = buildArgs([])

    await expect(stageAttachments(args)).resolves.toEqual([])
    expect(resolve).not.toHaveBeenCalled()
  })
})
