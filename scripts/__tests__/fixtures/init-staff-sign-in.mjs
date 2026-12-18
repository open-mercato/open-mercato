import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { installNextSubpathResolveHook } from '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook'

installNextSubpathResolveHook()
await bootstrapFromAppRoot(process.argv[2])

const { POST } = await import('@open-mercato/core/modules/auth/api/login')
const { verifyJwt } = await import('@open-mercato/shared/lib/auth/jwt')

const accounts = JSON.parse(readFileSync(0, 'utf8'))
for (const { email, password, id, role } of accounts) {
  const response = await POST(new Request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    body: new URLSearchParams({ email, password }),
  }))
  assert.equal(response.status, 200, `Staff sign-in for ${email}`)
  const { ok, token } = await response.json()
  assert.equal(ok, true)
  assert.ok(typeof token === 'string', 'Sign-in must return an auth token')
  const claims = verifyJwt(token)
  assert.equal(claims?.sub, id, 'Sign-in must authenticate the initialized user')
  assert.ok(claims?.roles.includes(role), `Sign-in for ${email} must grant the ${role} role`)
}

process.exit(0)
