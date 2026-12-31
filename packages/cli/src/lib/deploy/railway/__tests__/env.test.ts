import {
  computeRailwayVariables,
  generateProtectedSecrets,
  parseEnvFile,
} from '../env'

describe('Railway environment variables', () => {
  it('parses common dotenv syntax', () => {
    expect(parseEnvFile(`
# comment
PLAIN=value
export QUOTED="hello world"
SINGLE='x'
`)).toEqual({
      PLAIN: 'value',
      QUOTED: 'hello world',
      SINGLE: 'x',
    })
  })

  it('generates missing protected secrets and preserves existing ones', () => {
    const secrets = generateProtectedSecrets({ AUTH_SECRET: 'existing' })
    expect(secrets.AUTH_SECRET).toBe('existing')
    expect(secrets.JWT_SECRET).toHaveLength(128)
    expect(secrets.TENANT_DATA_ENCRYPTION_FALLBACK_KEY.length).toBeGreaterThan(30)
    expect(secrets.QUEUE_PAYLOAD_ENCRYPTION_KEY.length).toBeGreaterThan(30)
  })

  it('computes app and worker settings without leaking Railway tokens', () => {
    const variables = computeRailwayVariables({
      env: {
        RAILWAY_API_TOKEN: 'never-upload',
        CUSTOM_SETTING: 'enabled',
      },
      role: 'app',
      workerEnabled: true,
      appUrl: 'https://example.up.railway.app',
      protectedSecrets: {
        AUTH_SECRET: 'auth',
        JWT_SECRET: 'jwt',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'encryption',
      },
    })
    expect(variables).toMatchObject({
      DATABASE_URL: '${{Postgres.DATABASE_URL}}',
      REDIS_URL: '${{Redis.REDIS_URL}}',
      CACHE_STRATEGY: 'redis',
      QUEUE_STRATEGY: 'async',
      AUTO_SPAWN_WORKERS: 'false',
      PORT: '3000',
      APP_URL: 'https://example.up.railway.app',
      CUSTOM_SETTING: 'enabled',
      OM_MCP_MUTATION_MODE: 'approval',
    })
    expect(variables.RAILWAY_API_TOKEN).toBeUndefined()
  })

  it('preserves an explicit OM_MCP_MUTATION_MODE override for Railway deployments', () => {
    const variables = computeRailwayVariables({
      env: { OM_MCP_MUTATION_MODE: 'deny' },
      role: 'app',
      workerEnabled: false,
      protectedSecrets: {
        AUTH_SECRET: 'auth',
        JWT_SECRET: 'jwt',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'encryption',
      },
    })
    expect(variables.OM_MCP_MUTATION_MODE).toBe('deny')
  })

  it('strips app-only auth secrets and local tokens from Railway worker variables', () => {
    const workerVars = computeRailwayVariables({
      env: {
        GITHUB_TOKEN: 'ghp_local_token',
        NEXT_PUBLIC_APP_NAME: 'Demo',
        CUSTOM_WORKER_FLAG: 'yes',
      },
      role: 'worker',
      workerEnabled: true,
      protectedSecrets: {
        AUTH_SECRET: 'auth-secret',
        JWT_SECRET: 'jwt-secret',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'encryption-key',
        QUEUE_PAYLOAD_ENCRYPTION_KEY: 'queue-key',
      },
    })
    expect(workerVars.AUTH_SECRET).toBeUndefined()
    expect(workerVars.JWT_SECRET).toBeUndefined()
    expect(workerVars.GITHUB_TOKEN).toBeUndefined()
    expect(workerVars.NEXT_PUBLIC_APP_NAME).toBeUndefined()
    expect(workerVars.TENANT_DATA_ENCRYPTION_FALLBACK_KEY).toBe('encryption-key')
    expect(workerVars.CUSTOM_WORKER_FLAG).toBe('yes')
    expect(workerVars.QUEUE_PAYLOAD_ENCRYPTION_KEY).toBe('queue-key')
    expect(workerVars.QUEUE_PAYLOAD_ENCRYPTION_MODE).toBe('write')
  })
})
