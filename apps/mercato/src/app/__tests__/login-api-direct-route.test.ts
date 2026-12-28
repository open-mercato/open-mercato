import fs from 'node:fs'
import path from 'node:path'
import { NextRequest, NextResponse } from 'next/server'
import { trackRequestScopeDisposal } from '@open-mercato/shared/lib/di/request-scope'
import { POST } from '../api/auth/login/route'

const mockLogin = jest.fn()
jest.mock('@/bootstrap-api', () => ({ bootstrap: jest.fn() }))
jest.mock('@open-mercato/core/modules/auth/api/login', () => ({ POST: () => mockLogin() }))

describe('login API route graph', () => {
  it('disposes login scopes when the response finishes and preserves separate cookies', async () => {
    const dispose = jest.fn(async () => {})
    mockLogin.mockImplementationOnce(() => {
      trackRequestScopeDisposal({ dispose })
      const response = NextResponse.json({ ok: true })
      response.cookies.set('first', 'one')
      response.cookies.set('second', 'two')
      return response
    })
    const response = await POST(new NextRequest('http://localhost/api/auth/login', { method: 'POST' }))
    expect(dispose).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toHaveLength(2)
    expect(await response.json()).toEqual({ ok: true })
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('serves POST /api/auth/login through a direct route instead of the generated API catch-all', () => {
    const routePath = path.join(process.cwd(), 'src/app/api/auth/login/route.ts')
    const source = fs.readFileSync(routePath, 'utf8')

    expect(source).toContain('@open-mercato/core/modules/auth/api/login')
    expect(source).toContain('@/bootstrap-api')
    expect(source).not.toContain('api-routes.generated')
    expect(source).not.toContain('[...slug]')
  })
})
