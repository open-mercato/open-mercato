/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('../lib/runtime/artifactFileStore', () => ({
  getArtifactBytes: jest.fn(),
}))

import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { getArtifactBytes } from '../lib/runtime/artifactFileStore'
import { GET } from '../api/artifacts/file/[id]/route'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ARTIFACT_ID = '33333333-3333-4333-8333-333333333333'

const RUN_ID = '44444444-4444-4444-8444-444444444444'

function mockArtifact(fileName: string, mimeType: string, startedBy = 'user-1') {
  const findOne = jest.fn(async () => ({
    id: ARTIFACT_ID,
    runId: RUN_ID,
    organizationId: ORG,
    fileName,
    mimeType,
    storageKey: 'key',
  }))
  const find = jest.fn(async () => [
    { id: RUN_ID, organizationId: ORG, invokerKind: 'user', invokerUserId: startedBy },
  ])
  const em = { fork: () => ({ findOne, find }) }
  ;(createRequestContainer as jest.Mock).mockResolvedValue({
    resolve: (name: string) => {
      if (name === 'em') return em
      throw new Error(`[test] unexpected resolve ${name}`)
    },
  })
  ;(getArtifactBytes as jest.Mock).mockResolvedValue(Buffer.from('<svg onload="alert(1)"></svg>'))
}

async function requestArtifact(query = '') {
  const req = new Request(`http://test/api/agent_orchestrator/artifacts/file/${ARTIFACT_ID}${query}`)
  return GET(req, { params: Promise.resolve({ id: ARTIFACT_ID }) })
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: TENANT, orgId: ORG, sub: 'user-1' })
})

describe('GET /api/agent_orchestrator/artifacts/file/:id response hardening (#10615)', () => {
  it.each([
    ['report.html', 'text/html', ''],
    ['chart.svg', 'image/svg+xml', ''],
    ['chart.svg', 'image/svg+xml', '?download=1'],
    ['image.png', 'image/png', ''],
  ])('serves %s (%s%s) as an attachment with a sandboxing CSP', async (fileName, mimeType, query) => {
    mockArtifact(fileName, mimeType)

    const res = await requestArtifact(query)

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="${fileName}"`)
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox")
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  it('refuses a file of a run somebody else started before reading its bytes', async () => {
    mockArtifact('report.html', 'text/html', 'user-2')

    const res = await requestArtifact()

    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'run_content_forbidden' })
    expect(getArtifactBytes).not.toHaveBeenCalled()
  })

  it('never answers with an inline disposition', async () => {
    mockArtifact('page.htm', 'text/html')

    const res = await requestArtifact('?download=0')

    expect(res.headers.get('Content-Disposition') ?? '').not.toMatch(/^inline/)
  })
})
