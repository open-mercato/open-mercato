import { getRedisKeyPrefix, prefixRedisKey } from '../redisConnection'
import {
  getRedisKeyPrefix as sharedGetRedisKeyPrefix,
  prefixRedisKey as sharedPrefixRedisKey,
} from '@open-mercato/shared/lib/redis/connection'

function envWith(value?: string): NodeJS.ProcessEnv {
  return value === undefined ? {} : { REDIS_KEY_PREFIX: value }
}

describe('REDIS_KEY_PREFIX helpers', () => {
  it('returns null and leaves keys unchanged when unset or blank', () => {
    expect(getRedisKeyPrefix(envWith())).toBeNull()
    expect(getRedisKeyPrefix(envWith('   '))).toBeNull()
    expect(prefixRedisKey('cache:', envWith())).toBe('cache:')
  })

  it('prefixes keys with a colon separator', () => {
    expect(getRedisKeyPrefix(envWith('om-stg'))).toBe('om-stg')
    expect(prefixRedisKey('rl', envWith('om-stg'))).toBe('om-stg:rl')
  })

  it('strips exactly one trailing colon', () => {
    expect(getRedisKeyPrefix(envWith('om-stg:'))).toBe('om-stg')
    expect(getRedisKeyPrefix(envWith('app:stg:'))).toBe('app:stg')
    expect(() => getRedisKeyPrefix(envWith('om-stg::'))).toThrow('[internal] REDIS_KEY_PREFIX')
  })

  it('keeps Redis Cluster hash-tag braces verbatim', () => {
    expect(getRedisKeyPrefix(envWith('{om-prod}'))).toBe('{om-prod}')
    expect(prefixRedisKey('bull', envWith('{om-prod}'))).toBe('{om-prod}:bull')
  })

  it('accepts single-character and 64-character values', () => {
    expect(getRedisKeyPrefix(envWith('a'))).toBe('a')
    expect(getRedisKeyPrefix(envWith('a'.repeat(64)))).toBe('a'.repeat(64))
  })

  it.each([
    ['spaces', 'om stg'],
    ['illegal characters', 'om/stg'],
    ['leading dash', '-om'],
    ['trailing dot', 'om.'],
    ['too long', 'a'.repeat(65)],
    ['a lone brace', '{'],
    ['unbalanced braces', '{om'],
    ['empty hash tag', '{}'],
    ['two hash tags', '{a}{b}'],
    ['the reserved bull root', 'bull'],
    ['the reserved cache root', '{cache}:stg'],
    ['the reserved rl root', 'rl'],
    ['a nested reserved bull segment', 'om-stg:bull'],
    ['a nested reserved tag segment', 'om-stg:{tag}:preview'],
  ])('rejects %s without echoing other configuration', (_label, value) => {
    expect(() => getRedisKeyPrefix(envWith(value))).toThrow(/^\[internal\] REDIS_KEY_PREFIX must be/)
  })

  it('re-reads the env object when the value changes', () => {
    const env = envWith('one')
    expect(getRedisKeyPrefix(env)).toBe('one')
    env.REDIS_KEY_PREFIX = 'two'
    expect(getRedisKeyPrefix(env)).toBe('two')
    delete env.REDIS_KEY_PREFIX
    expect(getRedisKeyPrefix(env)).toBeNull()
  })

  it('is re-exported unchanged from @open-mercato/shared', () => {
    expect(sharedGetRedisKeyPrefix).toBe(getRedisKeyPrefix)
    expect(sharedPrefixRedisKey).toBe(prefixRedisKey)
  })
})
