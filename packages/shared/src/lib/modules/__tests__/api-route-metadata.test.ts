import { extractMethodMetadata, normalizeLoadedMetadata } from '../api-route-metadata'

describe('API route metadata shared by dispatch and replay', () => {
  it.each(['legacy', 'route-file'] as const)('resolves flat %s metadata', (kind) => {
    const metadata = normalizeLoadedMetadata({ requireFeatures: ['records.manage', '', null] }, 'POST', kind)
    expect(extractMethodMetadata(metadata, 'POST')?.requireFeatures).toEqual(['records.manage'])
  })

  it('uses method metadata without inheriting flat requirements', () => {
    const metadata = {
      requireFeatures: ['records.admin'],
      POST: { requireAuth: true },
    }
    expect(extractMethodMetadata(metadata, 'POST')).toEqual({ requireAuth: true })
  })

  it('preserves an explicitly empty method policy', () => {
    expect(extractMethodMetadata({
      requireFeatures: ['records.admin'],
      POST: { requireFeatures: [] },
    }, 'POST')?.requireFeatures).toEqual([])
  })

  it('uses only the selected method requirements', () => {
    expect(extractMethodMetadata({
      GET: { requireFeatures: ['records.view'] },
      POST: { requireFeatures: ['records.manage'] },
    }, 'POST')?.requireFeatures).toEqual(['records.manage'])
  })
})
