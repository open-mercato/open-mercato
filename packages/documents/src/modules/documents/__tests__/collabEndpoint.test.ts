import { resolveDocumentsCollaborationRuntime as resolveRuntime } from '../../../collab-runtime'
import { resolveDocumentsCollaborationEndpoint } from '../lib/collabEndpoint'

describe('resolveDocumentsCollaborationEndpoint', () => {
  it.each([
    'wss://collab.example.test/socket',
    'ws://collab.internal.test:4101',
  ])('accepts a browser-reachable WebSocket endpoint: %s', (endpoint) => {
    expect(resolveDocumentsCollaborationEndpoint(endpoint, { nodeEnv: 'production' })).toBe(endpoint)
  })

  it.each([
    '',
    ' ',
    'https://collab.example.test',
    'ws://localhost:4101',
    'ws://localhost.:4101',
    'wss://preview.localhost/socket',
    'wss://preview.localhost.:4101/socket',
    'ws://127.0.0.2:4101',
    'ws://[::1]:4101',
    'ws://[::ffff:127.0.0.1]:4101',
    'ws://0.0.0.0:4101',
  ])('disables an invalid production endpoint without aborting startup: %s', (endpoint) => {
    expect(resolveDocumentsCollaborationEndpoint(endpoint, { nodeEnv: 'production' })).toBeNull()
  })

  it('allows loopback for development and explicit integration environments', () => {
    const endpoint = 'ws://127.0.0.1:4101'

    expect(resolveDocumentsCollaborationEndpoint(endpoint, { nodeEnv: 'development' })).toBe(endpoint)
    expect(resolveDocumentsCollaborationEndpoint(endpoint, {
      nodeEnv: 'production',
      allowLoopback: true,
    })).toBe(endpoint)
  })
})

describe('Documents collaboration runtime', () => {
  const validSecret = 'é'.repeat(16)
  const managedProduction = {
    DOCUMENTS_COLLAB_MODE: 'managed',
    DOCUMENTS_COLLAB_JWT_SECRET_V2: validSecret,
    APP_URL: 'https://app.example.test:8080/portal',
  }

  it('only enables automatic startup in opted-in development apps', () => {
    expect(resolveRuntime({}, false)).toMatchObject({ mode: 'off', endpoint: null })
    const optIn = { DOCUMENTS_COLLAB_DEV_AUTO: 'true' }
    expect(resolveRuntime(optIn, true)).toMatchObject({ mode: 'off', endpoint: null })
    expect(resolveRuntime(optIn, false)).toEqual({
      mode: 'managed', port: 4101, endpoint: 'ws://127.0.0.1:4101', needsDevSecret: true, error: null,
    })
    expect(resolveRuntime({ ...optIn, DOCUMENTS_COLLAB_MODE: 'off', DOCUMENTS_COLLAB_URL: 'ws://localhost' }, false))
      .toMatchObject({ mode: 'off', endpoint: null })
    expect(resolveRuntime({ ...optIn, DOCUMENTS_COLLAB_MODE: 'unrecognized' }, false))
      .toMatchObject({ mode: 'invalid', endpoint: null, error: 'mode' })
    expect(resolveRuntime({ ...optIn, DOCUMENTS_COLLAB_MODE: 'external' }, false))
      .toMatchObject({ mode: 'external', endpoint: null, error: 'endpoint' })
  })

  it('prefers runtime overrides and preserves older external deployments', () => {
    const build = 'wss://build.example.test'
    const env = {
      DOCUMENTS_COLLAB_JWT_SECRET_V2: validSecret,
      DOCUMENTS_COLLAB_DEV_AUTO: 'true',
    }
    const legacy = { ...env, NEXT_PUBLIC_DOCUMENTS_COLLAB_URL: 'wss://legacy.example.test' }
    const configured = { ...legacy, DOCUMENTS_COLLAB_URL: 'wss://runtime.example.test' }
    expect(resolveRuntime(env, true, build)).toMatchObject({ mode: 'external', endpoint: build })
    expect(resolveRuntime(legacy, false, build)).toMatchObject({ mode: 'external', endpoint: legacy.NEXT_PUBLIC_DOCUMENTS_COLLAB_URL })
    expect(resolveRuntime(configured, true, build)).toMatchObject({ mode: 'external', endpoint: configured.DOCUMENTS_COLLAB_URL })
    expect(resolveRuntime({ ...configured, DOCUMENTS_COLLAB_MODE: 'managed' }, true, build)).toMatchObject({ mode: 'managed', error: 'origin' })
  })

  it.each([
    'wss:example.test', 'ws:///host', 'wss://user:pass@host', 'ws://@host', 'wss://host#hash',
    'ws://foo..example.test', 'wss://*.example.test', 'ws://host:0', 'ws://a_b.test', 'ws://host;script-src',
  ])('does not replace invalid explicit endpoints with legacy or managed endpoints (%s)', (url) => {
    const env = { DOCUMENTS_COLLAB_DEV_AUTO: 'true', DOCUMENTS_COLLAB_URL: url }
    expect(resolveRuntime(env, false, 'wss://build.example.test'))
      .toMatchObject({ mode: 'external', error: 'endpoint', endpoint: null })
  })

  it.each(['0', '-1', '65536', '1e3', 'abc', '80.5'])('rejects invalid managed port %s', (port) => {
    expect(resolveRuntime({ DOCUMENTS_COLLAB_MODE: 'managed', DOCUMENTS_COLLAB_PORT: port }, false))
      .toMatchObject({ error: 'port', endpoint: null })
  })

  it('requires a valid trusted HTTPS app origin and a persistent secret for managed production', () => {
    expect(resolveRuntime(managedProduction, true, 'wss://previous.example.test')).toEqual({
      mode: 'managed', endpoint: 'wss://app.example.test:8080/documents-collab', error: null, needsDevSecret: false, port: 4101,
    })
    for (const appUrl of ['', 'https://localhost', 'http://app.example.test', 'https://user:password@app.example.test']) {
      expect(resolveRuntime({ ...managedProduction, APP_URL: appUrl }, true)).toMatchObject({ error: 'origin', endpoint: null })
    }
    expect(resolveRuntime({ ...managedProduction, DOCUMENTS_COLLAB_JWT_SECRET_V2: '' }, true))
      .toMatchObject({ error: 'secret', needsDevSecret: false })
  })

  it.each([' ', 'é'.repeat(15), validSecret])('never overwrites weak or reused explicit development secrets', (secret) => {
    expect(resolveRuntime({
      DOCUMENTS_COLLAB_MODE: 'managed',
      DOCUMENTS_COLLAB_JWT_SECRET: validSecret,
      DOCUMENTS_COLLAB_JWT_SECRET_V2: secret,
    }, false)).toMatchObject({ error: 'secret', needsDevSecret: false })
  })
})
