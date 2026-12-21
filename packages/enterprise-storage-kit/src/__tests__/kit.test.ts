import { chmod, lstat, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import {
  ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV,
  ENTERPRISE_MODULES_ENV,
  assertCredentialsEnvPrefixAllowed,
  assertEnterpriseStorageEnabled,
  assertSafeCustodyFile,
  assertSafeStorageEndpoint,
  assertStaticallySafeStorageEndpoint,
  assertStorageKeyScoped,
  assertStorageListPrefixScoped,
  buildStorageObjectKey,
  filterScopedObjects,
  isAllowInternalStorageEndpointsEnabled,
  isEnterpriseStorageEnabled,
  isStorageKeyScoped,
  normalizeObjectPathPrefix,
  parseAllowedCredentialPrefixes,
  safeStorageFetch,
  sanitizeObjectFileName,
  toLocalPathFromStream,
  trimSlashes,
  trimTrailingSlashes,
} from '../index'

describe('@open-mercato/enterprise-storage-kit helpers', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'om-ent-storage-kit-'))
    await chmod(workDir, 0o700)
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  describe('Enterprise edition gate & credential prefix policy', () => {
    it('fails closed with edition_unavailable unless OM_ENABLE_ENTERPRISE_MODULES=true', () => {
      expect(isEnterpriseStorageEnabled({})).toBe(false)
      expect(isEnterpriseStorageEnabled({ [ENTERPRISE_MODULES_ENV]: 'false' })).toBe(false)
      expect(isEnterpriseStorageEnabled({ [ENTERPRISE_MODULES_ENV]: 'true' })).toBe(true)

      let caught: unknown
      try {
        assertEnterpriseStorageEnabled({}, '@open-mercato/enterprise-storage-cloudflare-r2')
      } catch (err) {
        caught = err
      }
      expect(isStorageDriverError(caught)).toBe(true)
      if (isStorageDriverError(caught)) {
        expect(caught.code).toBe('edition_unavailable')
        expect(caught.missing).toContain(ENTERPRISE_MODULES_ENV)
        expect(caught.message).toContain('@open-mercato/enterprise-storage-cloudflare-r2')
      }

      expect(() =>
        assertEnterpriseStorageEnabled(
          { [ENTERPRISE_MODULES_ENV]: 'true' },
          '@open-mercato/enterprise-storage-cloudflare-r2',
        ),
      ).not.toThrow()
    })

    it('parses and enforces allowed credential env prefixes', () => {
      expect(parseAllowedCredentialPrefixes(undefined)).toEqual([])
      expect(parseAllowedCredentialPrefixes('TENANT_A, TENANT_B, TENANT_A')).toEqual([
        'TENANT_A',
        'TENANT_B',
      ])
      expect(() => parseAllowedCredentialPrefixes('bad-prefix')).toThrow(/invalid/i)

      expect(
        assertCredentialsEnvPrefixAllowed('TENANT_A', {
          allowedPrefixes: ['TENANT_A'],
          isSuperAdmin: false,
        }),
      ).toBe('TENANT_A')

      expect(
        assertCredentialsEnvPrefixAllowed('ANY_VALID_PREFIX', {
          allowedPrefixes: [],
          isSuperAdmin: true,
        }),
      ).toBe('ANY_VALID_PREFIX')

      expect(() =>
        assertCredentialsEnvPrefixAllowed('TENANT_B', {
          allowedPrefixes: ['TENANT_A'],
          isSuperAdmin: false,
          providerName: 'cloudflare-r2',
        }),
      ).toThrow(/not allowlisted/i)

      expect(() =>
        assertCredentialsEnvPrefixAllowed('lowercase_invalid', { isSuperAdmin: true }),
      ).toThrow(/Invalid credentialsEnvPrefix/i)
    })
  })

  describe('Canonical tenant+namespace key-scope helpers', () => {
    const scope = { organizationId: 'org-111', tenantId: 'ten-222' }

    it('builds canonical scoped private and public keys matching spec format', () => {
      const privateKey = buildStorageObjectKey({
        pathPrefix: '/prod/files/',
        namespace: 'invoices',
        orgId: scope.organizationId,
        tenantId: scope.tenantId,
        fileName: '../../secret/report (1).pdf',
        nowMs: 1700000000000,
        uniqueSuffix: 'abcdef012345',
      })
      expect(privateKey).toBe(
        'prod/files/invoices/org_org-111/tenant_ten-222/1700000000000_abcdef012345_report__1_.pdf',
      )

      const publicKey = buildStorageObjectKey({
        pathPrefix: 'assets',
        namespace: 'banners',
        orgId: scope.organizationId,
        tenantId: scope.tenantId,
        fileName: 'hero.webp',
        visibility: 'public',
        nowMs: 1700000000001,
        uniqueSuffix: '123456789abc',
      })
      expect(publicKey).toBe(
        'assets/public/banners/org_org-111/tenant_ten-222/1700000000001_123456789abc_hero.webp',
      )

      const sharedKey = buildStorageObjectKey({
        partitionCode: 'shared',
        fileName: '...hidden',
        nowMs: 1700000000002,
        uniqueSuffix: 'fedcba987654',
      })
      expect(sharedKey).toBe('shared/org_shared/tenant_shared/1700000000002_fedcba987654_hidden')
    })

    it('trims leading/trailing slashes linearly without polynomial backtracking', () => {
      expect(trimSlashes('///a/b///')).toBe('a/b')
      expect(trimSlashes('////')).toBe('')
      expect(trimTrailingSlashes('https://example.com///')).toBe('https://example.com')

      const manySlashes = `${'/'.repeat(25_000)}prefix${'/'.repeat(25_000)}`
      const startedAt = Date.now()
      expect(trimSlashes(manySlashes)).toBe('prefix')
      expect(normalizeObjectPathPrefix(manySlashes)).toBe('prefix/')
      expect(Date.now() - startedAt).toBeLessThan(200)
    })

    it('rejects partial scope and unsafe pathPrefix/namespace/fileName traversal', () => {
      expect(() =>
        buildStorageObjectKey({
          namespace: 'invoices',
          orgId: 'org-111',
          tenantId: null,
          fileName: 'a.txt',
        }),
      ).toThrow(/partial scope/i)

      expect(() => normalizeObjectPathPrefix('../escape')).toThrow(/disallowed path segments/i)
      expect(() => normalizeObjectPathPrefix('foo\\bar')).toThrow(/unsafe characters/i)
      expect(sanitizeObjectFileName('../../..')).toBe('file')
      expect(sanitizeObjectFileName('')).toBe('file')

      // Reject org_* / tenant_* namespaces
      for (const badNs of ['org_123', 'tenant_456', 'public']) {
        expect(() =>
          buildStorageObjectKey({ namespace: badNs, fileName: 'a.txt' }),
        ).toThrow(/safe path segment/i)
        expect(() =>
          assertStorageKeyScoped('invoices/org_o1/tenant_t1/a.txt', scope, { namespace: badNs }),
        ).toThrow(/safe path segment/i)
      }
    })

    it('enforces tenant, organization, namespace, and pathPrefix containment on keys', () => {
      const validKey = 'app/invoices/org_org-111/tenant_ten-222/1700_abc123456789_doc.pdf'
      const validPublicKey = 'app/public/invoices/org_org-111/tenant_ten-222/1700_abc123456789_doc.pdf'
      const foreignTenantKey = 'app/invoices/org_org-111/tenant_ten-999/1700_abc123456789_doc.pdf'
      const foreignOrgKey = 'app/invoices/org_org-999/tenant_ten-222/1700_abc123456789_doc.pdf'
      const otherNamespaceKey = 'app/exports/org_org-111/tenant_ten-222/1700_abc123456789_doc.pdf'
      const conflictingKey =
        'app/invoices/org_org-111/tenant_ten-222/org_other/1700_abc123456789_doc.pdf'
      const sharedKey = 'app/invoices/org_shared/tenant_shared/1700_abc123456789_doc.pdf'

      expect(
        assertStorageKeyScoped(validKey, scope, { pathPrefix: 'app', namespace: 'invoices' }),
      ).toBe(validKey)
      expect(
        assertStorageKeyScoped(validPublicKey, scope, { pathPrefix: 'app', namespace: 'invoices' }),
      ).toBe(validPublicKey)

      expect(isStorageKeyScoped(foreignTenantKey, scope, { pathPrefix: 'app' })).toBe(false)
      expect(isStorageKeyScoped(foreignOrgKey, scope, { pathPrefix: 'app' })).toBe(false)
      expect(
        isStorageKeyScoped(otherNamespaceKey, scope, { pathPrefix: 'app', namespace: 'invoices' }),
      ).toBe(false)
      expect(isStorageKeyScoped(conflictingKey, scope, { pathPrefix: 'app' })).toBe(false)
      expect(isStorageKeyScoped(sharedKey, scope, { pathPrefix: 'app' })).toBe(false)
      expect(
        isStorageKeyScoped(sharedKey, scope, { pathPrefix: 'app', allowShared: true }),
      ).toBe(true)

      for (const badPath of [
        '../../etc/passwd',
        '/leading/slash.txt',
        'app/invoices//org_org-111/tenant_ten-222/file.txt',
        'app\\invoices\\org_org-111\\tenant_ten-222\\file.txt',
        'app/invoices/org_org-111/tenant_ten-222/../file.txt',
      ]) {
        let err: unknown
        try {
          assertStorageKeyScoped(badPath, scope)
        } catch (caught) {
          err = caught
        }
        expect(isStorageDriverError(err)).toBe(true)
        if (isStorageDriverError(err)) {
          expect(err.code).toBe('path_traversal')
        }
      }
    })

    it('validates list prefixes and filters listed objects to active scope', () => {
      expect(
        assertStorageListPrefixScoped('app/invoices/org_org-111/tenant_ten-222/', scope, {
          pathPrefix: 'app',
          namespace: 'invoices',
          requireScopeSegments: true,
        }),
      ).toBe('app/invoices/org_org-111/tenant_ten-222/')

      expect(() =>
        assertStorageListPrefixScoped('app/invoices/org_org-111/tenant_ten-999/', scope, {
          pathPrefix: 'app',
        }),
      ).toThrow(/tenant scope/i)

      expect(() =>
        assertStorageListPrefixScoped('app/invoices/', scope, {
          pathPrefix: 'app',
          requireScopeSegments: true,
        }),
      ).toThrow(/must include/i)

      // Scoped listObjects requires org/tenant segments by default to prevent foreign-tenant token leaks
      expect(() =>
        assertStorageListPrefixScoped('app/invoices/', scope, {
          pathPrefix: 'app',
          namespace: 'invoices',
        }),
      ).toThrow(/must include/i)
      expect(() =>
        assertStorageListPrefixScoped('', scope, {
          pathPrefix: 'app',
        }),
      ).toThrow(/must include/i)

      // Clamp empty and bare pathPrefix to pathPrefix + trailing '/'
      expect(assertStorageListPrefixScoped('', null, { pathPrefix: 'app' })).toBe('app/')
      expect(assertStorageListPrefixScoped('app', null, { pathPrefix: 'app' })).toBe('app/')
      expect(assertStorageListPrefixScoped('', null, { pathPrefix: 'app', namespace: 'invoices' })).toBe(
        'app/invoices/',
      )
      expect(
        assertStorageListPrefixScoped('app/invoices', null, { pathPrefix: 'app', namespace: 'invoices' }),
      ).toBe('app/invoices/')

      // Clamp boundary-less tenant prefix to trailing '/' so sibling tenant_ten-2220/ cannot match
      expect(
        assertStorageListPrefixScoped('app/invoices/org_org-111/tenant_ten-222', scope, {
          pathPrefix: 'app',
          namespace: 'invoices',
        }),
      ).toBe('app/invoices/org_org-111/tenant_ten-222/')

      // Preserve filename sub-prefix after tenant segment without forcing trailing '/'
      expect(
        assertStorageListPrefixScoped('app/invoices/org_org-111/tenant_ten-222/inv', scope, {
          pathPrefix: 'app',
          namespace: 'invoices',
        }),
      ).toBe('app/invoices/org_org-111/tenant_ten-222/inv')

      expect(() =>
        assertStorageListPrefixScoped('other-prefix/invoices/', scope, { pathPrefix: 'app' }),
      ).toThrow(/pathPrefix/i)

      const filtered = filterScopedObjects(
        [
          { key: 'app/invoices/org_org-111/tenant_ten-222/a.pdf', size: 10 },
          { key: 'app/invoices/org_org-111/tenant_ten-999/b.pdf', size: 20 },
          { key: 'app/invoices/org_org-999/tenant_ten-222/c.pdf', size: 30 },
          { key: 'app/public/invoices/org_org-111/tenant_ten-222/d.pdf', size: 40 },
        ],
        scope,
        { pathPrefix: 'app', namespace: 'invoices' },
      )
      expect(filtered.map((item) => item.key)).toEqual([
        'app/invoices/org_org-111/tenant_ten-222/a.pdf',
        'app/public/invoices/org_org-111/tenant_ten-222/d.pdf',
      ])

      expect(() =>
        filterScopedObjects([], { organizationId: 'org-111', tenantId: '' }),
      ).toThrow(/partial scope/i)
    })
  })

  describe('Hardened SSRF endpoint guard', () => {
    const blockedUrls = [
      'http://127.0.0.1:9000',
      'http://[::1]:9000',
      'http://localhost:9000',
      'http://s3.localhost:9000',
      'http://10.0.0.5:9000',
      'http://172.16.10.2:9000',
      'http://192.168.1.50:9000',
      'http://169.254.169.254/latest/meta-data/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://metadata/computeMetadata/v1/',
      'http://metadata./computeMetadata/v1/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/computeMetadata/v1/',
      'http://[::ffff:127.0.0.1]:9000',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:10.0.0.1]:9000',
      'file:///etc/passwd',
      'ftp://storage.example.com/bucket',
      'https://user:SENTINEL_CRED@storage.example.com',
    ]

    it.each(blockedUrls)('statically blocks unsafe endpoint %s with unsafe_endpoint', (url) => {
      let err: unknown
      try {
        assertStaticallySafeStorageEndpoint(url, { env: {} })
      } catch (caught) {
        err = caught
      }
      expect(isStorageDriverError(err)).toBe(true)
      if (isStorageDriverError(err)) {
        expect(err.code).toBe('unsafe_endpoint')
        expect(err.message).not.toContain('SENTINEL_CRED')
      }
    })

    it('blocks DNS resolution to loopback, RFC1918, metadata, and IPv4-mapped IPv6 addresses', async () => {
      for (const resolvedIp of [
        { address: '127.0.0.1', family: 4 },
        { address: '10.1.2.3', family: 4 },
        { address: '169.254.169.254', family: 4 },
        { address: 'fd00:ec2::254', family: 6 },
        { address: '::ffff:169.254.169.254', family: 6 },
      ]) {
        await expect(
          assertSafeStorageEndpoint('https://r2.storage.example.com', {
            env: {},
            lookupHost: async () => [resolvedIp],
          }),
        ).rejects.toMatchObject({ code: 'unsafe_endpoint' })
      }

      // Public IP passes
      const resolved = await assertSafeStorageEndpoint('https://r2.storage.example.com', {
        env: {},
        lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
      })
      expect(resolved?.hostname).toBe('r2.storage.example.com')
    })

    it('honors OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true while still blocking credentials/non-http', async () => {
      const env = { [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true' }
      expect(isAllowInternalStorageEndpointsEnabled(env)).toBe(true)
      expect(() => assertStaticallySafeStorageEndpoint('http://127.0.0.1:9000', { env })).not.toThrow()
      await expect(assertSafeStorageEndpoint('http://127.0.0.1:9000', { env })).resolves.not.toBeNull()

      // Still rejects file:// and embedded credentials even when internal endpoints are opted in
      expect(() => assertStaticallySafeStorageEndpoint('file:///etc/passwd', { env })).toThrow()
      expect(() =>
        assertStaticallySafeStorageEndpoint('http://admin:secret@127.0.0.1:9000', { env }),
      ).toThrow()
    })

    it('rejects HTTP 3xx redirects fail-closed in safeStorageFetch', async () => {
      let err: unknown
      try {
        await safeStorageFetch(
          'https://r2.storage.example.com/bucket/key',
          { method: 'GET' },
          {
            env: {},
            lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
            fetchImpl: async () =>
              new Response(null, {
                status: 302,
                headers: { location: 'http://169.254.169.254/latest/meta-data/' },
              }),
          },
        )
      } catch (caught) {
        err = caught
      }
      expect(isStorageDriverError(err)).toBe(true)
      if (isStorageDriverError(err)) {
        expect(err.code).toBe('unsafe_endpoint')
        expect(err.message).toMatch(/redirect/i)
      }
    })
  })

  describe('0600 non-symlink custody file validator', () => {
    it('accepts 0600 and 0400 regular non-symlink files', async () => {
      const key600 = join(workDir, 'gcp-key-600.json')
      await writeFile(key600, '{"type":"service_account"}', { mode: 0o600 })
      await chmod(key600, 0o600)
      await expect(assertSafeCustodyFile(key600)).resolves.toBe(key600)

      const key400 = join(workDir, 'gcp-key-400.json')
      await writeFile(key400, '{"type":"service_account"}', { mode: 0o400 })
      await chmod(key400, 0o400)
      await expect(assertSafeCustodyFile(key400)).resolves.toBe(key400)
    })

    it('rejects loose permissions, executable bits, symlinks, directories, relative paths, and missing files', async () => {
      const key600 = join(workDir, 'valid.json')
      await writeFile(key600, '{}', { mode: 0o600 })
      await chmod(key600, 0o600)

      for (const badMode of [0o644, 0o640, 0o604, 0o700]) {
        const file = join(workDir, `mode-${badMode.toString(8)}.json`)
        await writeFile(file, '{}', { mode: badMode })
        await chmod(file, badMode)
        await expect(assertSafeCustodyFile(file, 'GCP key file')).rejects.toMatchObject({
          code: 'custody_permissions_unsafe',
        })
      }

      const linkPath = join(workDir, 'symlink.json')
      await symlink(key600, linkPath)
      await expect(assertSafeCustodyFile(linkPath, 'GCP key file')).rejects.toMatchObject({
        code: 'custody_permissions_unsafe',
      })

      await expect(assertSafeCustodyFile(workDir, 'GCP key file')).rejects.toMatchObject({
        code: 'custody_permissions_unsafe',
      })
      await expect(assertSafeCustodyFile('relative/key.json', 'GCP key file')).rejects.toMatchObject({
        code: 'custody_permissions_unsafe',
      })
      await expect(
        assertSafeCustodyFile(join(workDir, 'missing.json'), 'GCP key file'),
      ).rejects.toMatchObject({
        code: 'custody_permissions_unsafe',
      })
    })

    it('rejects SUID/SGID/sticky special mode bits, uid mismatch, and symlinked parent directories', async () => {
      // Special bits (0o7000): sticky (0o1600), SGID (0o2600), SUID (0o4600)
      for (const specialMode of [0o1600, 0o2600, 0o4600]) {
        const file = join(workDir, `special-${specialMode.toString(8)}.json`)
        await writeFile(file, '{}', { mode: 0o600 })
        await chmod(file, specialMode)
        const stat = await lstat(file)
        if ((stat.mode & 0o7000) !== 0) {
          await expect(assertSafeCustodyFile(file, 'GCP key file')).rejects.toMatchObject({
            code: 'custody_permissions_unsafe',
          })
        }
      }

      // Symlinked parent directory
      const realSubDir = await mkdtemp(join(workDir, 'real-parent-'))
      await chmod(realSubDir, 0o700)
      const innerFile = join(realSubDir, 'key.json')
      await writeFile(innerFile, '{}', { mode: 0o600 })
      await chmod(innerFile, 0o600)
      const linkParentDir = join(workDir, 'symlink-parent')
      await symlink(realSubDir, linkParentDir)
      await expect(
        assertSafeCustodyFile(join(linkParentDir, 'key.json'), 'GCP key file'),
      ).rejects.toMatchObject({
        code: 'custody_permissions_unsafe',
      })

      // UID ownership mismatch
      if (typeof process.getuid === 'function') {
        const actualUid = process.getuid()
        const uidSpy = jest.spyOn(process, 'getuid').mockReturnValue(actualUid + 1)
        try {
          await expect(assertSafeCustodyFile(innerFile, 'GCP key file')).rejects.toMatchObject({
            code: 'custody_permissions_unsafe',
          })
        } finally {
          uidSpy.mockRestore()
        }
      }
    })
  })

  describe('Streaming temp file helper (toLocalPathFromStream)', () => {
    it('creates 0700 temp dir and 0600 temp file, sanitizes filename hint, and cleans up idempotently', async () => {
      const chunks = [Buffer.from('chunk-1-'), Buffer.from('chunk-2')]
      const result = await toLocalPathFromStream(Readable.from(chunks), '../../weird name?.pdf', {
        baseTmpDir: workDir,
      })

      const tempDir = dirname(result.filePath)
      expect(tempDir.startsWith(workDir)).toBe(true)
      expect(result.filePath.endsWith('weird_name_.pdf')).toBe(true)

      const dirStat = await lstat(tempDir)
      expect(dirStat.mode & 0o077).toBe(0)
      const fileStat = await lstat(result.filePath)
      expect(fileStat.mode & 0o177).toBe(0)
      expect(await readFile(result.filePath, 'utf8')).toBe('chunk-1-chunk-2')

      await result.cleanup()
      await expect(lstat(tempDir)).rejects.toThrow()
      // Idempotent second cleanup
      await expect(result.cleanup()).resolves.toBeUndefined()
    })

    it('atomically removes temp directory when stream errors or exceeds maxBytes', async () => {
      async function* failingStream(): AsyncGenerator<Buffer> {
        yield Buffer.from('partial-data')
        throw new Error('upstream connection reset')
      }

      await expect(
        toLocalPathFromStream(failingStream(), 'fail.bin', { baseTmpDir: workDir }),
      ).rejects.toMatchObject({ code: 'download_failed' })
      expect(await readdir(workDir)).toEqual([])

      await expect(
        toLocalPathFromStream(Readable.from([Buffer.from('0123456789')]), 'big.bin', {
          baseTmpDir: workDir,
          maxBytes: 5,
        }),
      ).rejects.toMatchObject({ code: 'download_failed' })
      expect(await readdir(workDir)).toEqual([])
    })

    it('sanitizes traversal prefix and allows cleanup() retry after transient rm error', async () => {
      const subBase = await mkdtemp(join(workDir, 'sub-base-'))
      await chmod(subBase, 0o700)

      const result = await toLocalPathFromStream(Readable.from([Buffer.from('retry-ok')]), 'doc.txt', {
        baseTmpDir: subBase,
        prefix: '../../escape/../',
      })
      const tempDir = dirname(result.filePath)
      expect(dirname(tempDir)).toBe(subBase)

      // Force a transient rm failure by revoking write permission on parent dir (non-root users)
      const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
      if (!isRoot) {
        await chmod(subBase, 0o500)
        try {
          await expect(result.cleanup()).rejects.toThrow()
        } finally {
          await chmod(subBase, 0o700)
        }
        // Directory still exists and a retry succeeds
        await expect(lstat(tempDir)).resolves.toBeDefined()
        await expect(result.cleanup()).resolves.toBeUndefined()
        await expect(lstat(tempDir)).rejects.toThrow()
      } else {
        await result.cleanup()
        await expect(lstat(tempDir)).rejects.toThrow()
      }
    })
  })
})
