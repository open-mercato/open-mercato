import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'
import {
  formatShellExports,
  validatePreviewEnvironment,
} from '../../docker/preview/preview-preflight.mjs'

const entrypointPath = path.resolve('docker/preview/preview-entrypoint.sh')
const dockerfilePath = path.resolve('docker/preview/Dockerfile')
const composePath = path.resolve('starters/docker/compose.preview.yml')

const VALID_PREVIEW_ENV = {
  JWT_SECRET: '9c4e1b7a2d8f0356c1a9e4b7d2f08351a6c9e2b4d7f10358a2c4e6b8d0f12345',
  OM_INIT_SUPERADMIN_PASSWORD: 'Preview-Super-Unique-94!',
  OM_INIT_ADMIN_PASSWORD: 'Preview-Admin-Unique-94!',
  OM_INIT_EMPLOYEE_PASSWORD: 'Preview-Staff-Unique-94!',
}

test('preview entrypoint exits non-zero immediately when secrets are unset', () => {
  const result = spawnSync('/bin/sh', [entrypointPath], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
    },
    encoding: 'utf8',
  })

  assert.notEqual(result.status, 0, 'preview entrypoint must exit non-zero when secrets are unset')
  const combined = `${result.stdout}\n${result.stderr}`
  assert.match(combined, /JWT_SECRET/)
  assert.match(combined, /OM_INIT_SUPERADMIN_PASSWORD/)
  assert.match(combined, /OM_INIT_ADMIN_PASSWORD/)
  assert.match(combined, /OM_INIT_EMPLOYEE_PASSWORD/)
})

test('preview entrypoint refuses NEXTAUTH_SECRET alone and published defaults', () => {
  const result = spawnSync('/bin/sh', [entrypointPath], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      NEXTAUTH_SECRET: 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6',
      OM_INIT_SUPERADMIN_PASSWORD: 'Om-Ephemeral-Superadmin-2026!',
      OM_INIT_ADMIN_PASSWORD: 'secret',
      OM_INIT_EMPLOYEE_PASSWORD: 'secret',
      OM_WEBHOOKS_ALLOW_PRIVATE_URLS: '1',
    },
    encoding: 'utf8',
  })

  assert.notEqual(result.status, 0)
  const combined = `${result.stdout}\n${result.stderr}`
  assert.match(combined, /NEXTAUTH_SECRET alone is not read/)
  assert.match(combined, /OM_WEBHOOKS_ALLOW_PRIVATE_URLS/)
  assert.doesNotMatch(combined, /Om-Ephemeral-Superadmin-2026!/, 'never echo secret values')
})

test('preview preflight accepts unique per-environment secrets and generates isolated secondary keys', () => {
  let counter = 0
  const result = validatePreviewEnvironment(VALID_PREVIEW_ENV, () => `gen-${++counter}-` + 'a'.repeat(58))

  assert.equal(result.ok, true, result.errors.join('\n'))
  assert.equal(result.exports.OM_PREVIEW_DEPLOYMENT, '1')
  assert.equal(result.exports.OM_WEBHOOKS_ALLOW_PRIVATE_URLS, '0')
  assert.equal(result.exports.OM_TEST_MODE, '0')
  assert.equal(result.exports.OM_LOGIN_DEMO_ACCOUNTS, 'false')
  assert.equal(result.exports.SELF_SERVICE_ONBOARDING_ENABLED, 'false')
  assert.equal(result.exports.RATE_LIMIT_ENABLED, 'true')
  assert.ok(result.exports.OM_SECURITY_MFA_SETUP_SECRET.startsWith('gen-'))
  assert.ok(result.exports.FORMS_ENCRYPTION_MASTER_KEY.startsWith('gen-'))
  assert.ok(result.exports.TENANT_DATA_ENCRYPTION_FALLBACK_KEY.startsWith('gen-'))
  assert.ok(result.exports.OM_HUB_OAUTH_STATE_KEY.startsWith('gen-'))
  assert.match(formatShellExports(result.exports), /^export OM_PREVIEW_DEPLOYMENT='1'$/m)
})

test('preview preflight rejects published secondary defaults', () => {
  const result = validatePreviewEnvironment({
    ...VALID_PREVIEW_ENV,
    FORMS_ENCRYPTION_MASTER_KEY: '6f6d2d657068656d6572616c2d696e746567726174696f6e2d666f726d732d31',
    TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'om-ephemeral-integration-fallback-key',
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((line) => line.includes('FORMS_ENCRYPTION_MASTER_KEY')))
  assert.ok(result.errors.some((line) => line.includes('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')))
})

test('preview preflight never logs rejected environment values', () => {
  const rejectedValues = {
    JWT_SECRET: 'jwt-log-canary',
    OM_INIT_ADMIN_PASSWORD: 'password-log-canary',
    OM_SECURITY_MFA_SETUP_SECRET: 'mfa-log-canary',
  }
  const result = spawnSync(process.execPath, ['docker/preview/preview-preflight.mjs'], {
    env: { ...VALID_PREVIEW_ENV, ...rejectedValues },
    encoding: 'utf8',
  })

  assert.equal(result.status, 1)
  assert.match(result.stderr, /Refusing to start preview container/)
  for (const value of Object.values(rejectedValues)) {
    assert.ok(!result.stdout.includes(value), 'stdout must not contain rejected values')
    assert.ok(!result.stderr.includes(value), 'stderr must not contain rejected values')
  }
})

test('preview compose binds loopback only, drops docker socket mount, and requires per-env secrets', () => {
  const source = fs.readFileSync(composePath, 'utf8')
  const compose = parse(source)
  const previewApp = compose.services['preview-app']

  assert.ok(compose.services.postgres, 'preview compose runs an internal postgres sidecar')
  assert.equal(compose.services.postgres.ports, undefined, 'preview postgres must not publish a host port')
  assert.deepEqual(previewApp.ports, ['${PREVIEW_BIND_HOST:-127.0.0.1}:${PREVIEW_PORT:-5000}:5001'])
  assert.equal(previewApp.volumes, undefined, 'preview compose must not mount /var/run/docker.sock')
  assert.doesNotMatch(source, /docker\.sock/, 'preview compose must not reference docker.sock')
  assert.equal(previewApp.environment.OM_PREVIEW_DEPLOYMENT, '1')
  assert.equal(previewApp.environment.OM_WEBHOOKS_ALLOW_PRIVATE_URLS, '0')
  assert.equal(previewApp.environment.OM_TEST_MODE, '0')
  assert.equal(previewApp.environment.OM_LOGIN_DEMO_ACCOUNTS, 'false')
  assert.match(previewApp.environment.JWT_SECRET, /^\$\{JWT_SECRET:\?/)
  assert.match(previewApp.environment.OM_INIT_SUPERADMIN_PASSWORD, /^\$\{OM_INIT_SUPERADMIN_PASSWORD:\?/)
  assert.match(previewApp.environment.OM_INIT_ADMIN_PASSWORD, /^\$\{OM_INIT_ADMIN_PASSWORD:\?/)
  assert.match(previewApp.environment.OM_INIT_EMPLOYEE_PASSWORD, /^\$\{OM_INIT_EMPLOYEE_PASSWORD:\?/)
})

test('preview Dockerfile ships preview-preflight.mjs alongside preview-entrypoint.sh', () => {
  const dockerfile = fs.readFileSync(dockerfilePath, 'utf8')
  assert.match(dockerfile, /COPY docker\/preview\/preview-preflight\.mjs \/app\/docker\/preview\/preview-preflight\.mjs/)
})
