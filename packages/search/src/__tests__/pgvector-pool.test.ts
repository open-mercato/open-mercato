import { EventEmitter } from 'node:events'

jest.mock('pg', () => ({
  Pool: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  resolveDatabaseConnectionUrl: jest.fn((_purpose: string, url: string) => url),
}))

import { Pool } from 'pg'
import { resolveDatabaseConnectionUrl } from '@open-mercato/shared/lib/db/runtime'
import {
  DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
  DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
  DEFAULT_PGVECTOR_POOL_MAX,
  createPgVectorPool,
  resolvePgVectorPoolConfig,
} from '../vector/drivers/pgvector/pool'

describe('pgvector secondary pool configuration', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('uses bounded defaults when env vars are unset', () => {
    expect(resolvePgVectorPoolConfig({} as NodeJS.ProcessEnv)).toEqual({
      max: DEFAULT_PGVECTOR_POOL_MAX,
      connectionTimeoutMillis: DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
    })
  })

  it('respects valid positive integer env overrides and ignores invalid values', () => {
    expect(
      resolvePgVectorPoolConfig({
        OM_SEARCH_VECTOR_DB_POOL_MAX: '8',
        OM_SEARCH_VECTOR_DB_POOL_CONNECT_TIMEOUT_MS: '12000',
        OM_SEARCH_VECTOR_DB_POOL_IDLE_TIMEOUT_MS: '60000',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      max: 8,
      connectionTimeoutMillis: 12_000,
      idleTimeoutMillis: 60_000,
    })

    expect(
      resolvePgVectorPoolConfig({
        OM_SEARCH_VECTOR_DB_POOL_MAX: '0',
        OM_SEARCH_VECTOR_DB_POOL_CONNECT_TIMEOUT_MS: '-5',
        OM_SEARCH_VECTOR_DB_POOL_IDLE_TIMEOUT_MS: 'not-a-number',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      max: DEFAULT_PGVECTOR_POOL_MAX,
      connectionTimeoutMillis: DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
    })
  })

  it('constructs a bounded pool with error listeners that swallow idle and client socket errors', () => {
    const mockPool = Object.assign(new EventEmitter(), {
      connect: jest.fn(),
      query: jest.fn(),
      end: jest.fn(),
    })
    jest.mocked(Pool).mockImplementationOnce(() => mockPool as unknown as Pool)
    jest.mocked(resolveDatabaseConnectionUrl).mockReturnValueOnce('postgres://runtime/vector')

    const pool = createPgVectorPool('postgres://raw/vector', {
      OM_SEARCH_VECTOR_DB_POOL_MAX: '3',
      OM_DB_DEFAULT_TIMEZONE: 'Europe/Warsaw',
    } as NodeJS.ProcessEnv)

    expect(pool).toBe(mockPool)
    expect(Pool).toHaveBeenCalledWith({
      connectionString: 'postgres://runtime/vector',
      options: '-c TimeZone=Europe/Warsaw',
      max: 3,
      connectionTimeoutMillis: DEFAULT_PGVECTOR_POOL_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: DEFAULT_PGVECTOR_POOL_IDLE_TIMEOUT_MS,
    })
    expect(mockPool.listenerCount('error')).toBe(1)
    expect(() => mockPool.emit('error', new Error('idle socket closed'))).not.toThrow()

    const mockClient = new EventEmitter()
    mockPool.emit('connect', mockClient)
    expect(mockClient.listenerCount('error')).toBe(1)
    expect(() => mockClient.emit('error', new Error('client socket closed'))).not.toThrow()
  })
})
