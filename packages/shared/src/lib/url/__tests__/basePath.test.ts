import { getBasePath, normalizeBasePath, stripBasePath, withBasePath } from '../basePath'

describe('normalizeBasePath', () => {
  test.each([
    [undefined, ''],
    ['', ''],
    ['/', ''],
    ['app', '/app'],
    ['/app/', '/app'],
    ['/demo/app', '/demo/app'],
    ['//evil.example', '/evil.example'],
    ['/a/../b', ''],
    ['/a b', ''],
    ['/a?b', ''],
  ])('normalizes %p to %p', (raw, expected) => {
    expect(normalizeBasePath(raw)).toBe(expected)
  })
})

describe('withBasePath', () => {
  test('is a no-op without a base path', () => {
    expect(withBasePath('/api/auth/login', '')).toBe('/api/auth/login')
  })

  test('prefixes app-relative paths once', () => {
    expect(withBasePath('/api/auth/login', '/app')).toBe('/app/api/auth/login')
    expect(withBasePath('/app/api/auth/login', '/app')).toBe('/app/api/auth/login')
    expect(withBasePath('/', '/app')).toBe('/app')
    expect(withBasePath('/?x=1', '/app')).toBe('/app?x=1')
    expect(withBasePath('/#top', '/app')).toBe('/app#top')
    expect(withBasePath('/app', '/app')).toBe('/app')
    expect(withBasePath('/app?x=1', '/app')).toBe('/app?x=1')
    expect(withBasePath('/app#top', '/app')).toBe('/app#top')
    expect(withBasePath('/application', '/app')).toBe('/app/application')
  })

  test('normalizes unnormalized explicit basePath arguments', () => {
    expect(withBasePath('/api/foo', '/')).toBe('/api/foo')
    expect(withBasePath('/api/foo', '/app/')).toBe('/app/api/foo')
    expect(withBasePath('/api/foo', 'app')).toBe('/app/api/foo')
  })

  test('leaves absolute, protocol-relative and relative URLs alone', () => {
    expect(withBasePath('https://example.com/api', '/app')).toBe('https://example.com/api')
    expect(withBasePath('//example.com/api', '/app')).toBe('//example.com/api')
    expect(withBasePath('api/x', '/app')).toBe('api/x')
  })
})

describe('stripBasePath', () => {
  test('removes the prefix only at a segment boundary', () => {
    expect(stripBasePath('/app/backend', '/app')).toBe('/backend')
    expect(stripBasePath('/app/backend', '/app/')).toBe('/backend')
    expect(stripBasePath('/app/backend', '/')).toBe('/app/backend')
    expect(stripBasePath('/app', '/app')).toBe('/')
    expect(stripBasePath('/app?x=1', '/app')).toBe('/?x=1')
    expect(stripBasePath('/app#top', '/app')).toBe('/#top')
    expect(stripBasePath('/application', '/app')).toBe('/application')
    expect(stripBasePath('/backend', '')).toBe('/backend')
  })

  test('round-trips root query and hash paths with withBasePath', () => {
    expect(withBasePath(stripBasePath('/app?x=1', '/app'), '/app')).toBe('/app?x=1')
    expect(withBasePath(stripBasePath('/app#top', '/app'), '/app')).toBe('/app#top')
  })

  test('does not strip prefix into a protocol-relative or backslash-prefixed URL', () => {
    expect(stripBasePath('/app//evil.com', '/app')).toBe('/app//evil.com')
    expect(stripBasePath('/app/\\evil.com', '/app')).toBe('/app/\\evil.com')
  })
})

describe('getBasePath', () => {
  const original = { ...process.env }
  afterEach(() => {
    process.env = { ...original }
  })

  test('prefers the public build-time value', () => {
    process.env.NEXT_PUBLIC_OM_BASE_PATH = '/app'
    process.env.OM_BASE_PATH = '/other'
    expect(getBasePath()).toBe('/app')
  })

  test('falls back to the server value and defaults to empty', () => {
    delete process.env.NEXT_PUBLIC_OM_BASE_PATH
    process.env.OM_BASE_PATH = 'app/'
    expect(getBasePath()).toBe('/app')
    delete process.env.OM_BASE_PATH
    expect(getBasePath()).toBe('')
  })
})
