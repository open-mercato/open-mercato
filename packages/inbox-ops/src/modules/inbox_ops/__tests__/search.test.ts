/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback: string) => fallback,
  }),
}))

import type { SearchBuildContext } from '@open-mercato/shared/modules/search'
import searchConfig from '../search'

const entity = searchConfig.entities[0]

function buildContext(record: Record<string, unknown>): SearchBuildContext {
  return { record, tenantId: 'tenant-1', organizationId: 'org-1', customFields: {} } as unknown as SearchBuildContext
}

describe('inbox_ops search config', () => {
  it('keeps the proposal entity id, url and presenter title', async () => {
    const summary = 'x'.repeat(120)
    expect(entity.entityId).toBe('inbox_ops:inbox_proposal')
    await expect(entity.resolveUrl?.(buildContext({ id: 'p 1' }))).resolves.toBe('/backend/inbox-ops/proposals/p%201')
    await expect(entity.resolveUrl?.(buildContext({}))).resolves.toBeNull()
    const presenter = await entity.formatResult?.(buildContext({ summary, status: 'pending', confidence: '0.5' }))
    expect(presenter?.title).toBe('x'.repeat(80))
    const fallback = await entity.formatResult?.(buildContext({ status: 'pending' }))
    expect(fallback?.title).toBe('Inbox Proposal')
  })
})
