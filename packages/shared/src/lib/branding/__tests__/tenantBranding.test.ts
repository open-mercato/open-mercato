import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import type { AppContainer } from '../../di/container'
import { registerTelemetryRuntime, resetTelemetryRuntime, type TelemetryRuntime } from '../../telemetry/runtime'
import type { BrandStyle } from '../brand-style'
import {
  invalidateTenantBrandingCache,
  noopTenantBrandingProvider,
  projectTenantBrandingToChromeBrand,
  resetTenantBrandingCircuit,
  resolveTenantBranding,
  sanitizeTenantBranding,
  TENANT_BRANDING_CIRCUIT_MS,
  type TenantBranding,
  type TenantBrandingProvider,
} from '../tenantBranding'

const validTenantStyle: BrandStyle = {
  version: 1,
  logo: null,
  light: {
    '--primary': '#0C71C6',
    '--primary-hover': '#095A9E',
    '--primary-foreground': '#FFFFFF',
  },
  dark: {
    '--primary': '#60A5FA',
    '--primary-hover': '#3B82F6',
    '--primary-foreground': '#0A0A0A',
  },
}

function makeContainer(overrides: Record<string, unknown> = {}): AppContainer {
  const map = new Map<string, unknown>(Object.entries(overrides))
  return {
    hasRegistration: (key: string) => map.has(key),
    resolve: (key: string) => {
      if (!map.has(key)) throw new Error(`Missing registration: ${key}`)
      return map.get(key)
    },
  } as unknown as AppContainer
}

describe('shared/lib/branding/tenantBranding', () => {
  beforeEach(() => {
    resetTenantBrandingCircuit()
    resetTelemetryRuntime()
    jest.useRealTimers()
  })

  afterEach(() => {
    resetTenantBrandingCircuit()
    resetTelemetryRuntime()
    jest.useRealTimers()
  })

  it('short-circuits null tenantId without calling the provider', async () => {
    const resolve = jest.fn(async () => ({ productName: 'Should Not Run' }))
    const provider: TenantBrandingProvider = { id: 'custom', resolve }
    const container = makeContainer({ tenantBrandingProvider: provider })

    const result = await resolveTenantBranding(container, {
      tenantId: null,
      organizationId: null,
      surface: 'backend',
      host: null,
    })

    expect(result).toBeNull()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('returns null when provider is missing or noopTenantBrandingProvider', async () => {
    expect(await resolveTenantBranding(makeContainer(), {
      tenantId: 'tenant-1',
      organizationId: null,
      surface: 'backend',
      host: null,
    })).toBeNull()

    expect(await resolveTenantBranding(makeContainer({ tenantBrandingProvider: noopTenantBrandingProvider }), {
      tenantId: 'tenant-1',
      organizationId: null,
      surface: 'backend',
      host: null,
    })).toBeNull()
  })

  it('drops CSS-injection payloads and non-null style.logo while keeping valid fields', () => {
    const withCssInjection = sanitizeTenantBranding({
      productName: '  Acme\u0007 Corp  ',
      logos: {
        light: { src: '/api/branding_profiles/logo/t1/light?v=abc', alt: 'Acme' },
      },
      style: {
        ...validTenantStyle,
        light: { ...validTenantStyle.light, '--primary': 'red;}body{display:none' },
      },
    })
    expect(withCssInjection).toEqual({
      productName: 'Acme Corp',
      logos: { light: { src: '/api/branding_profiles/logo/t1/light?v=abc', alt: 'Acme' } },
    })

    const withScriptClose = sanitizeTenantBranding({
      productName: 'Acme',
      style: {
        ...validTenantStyle,
        dark: { ...validTenantStyle.dark, '--primary': '</style><script>alert(1)</script>' },
      },
    })
    expect(withScriptClose).toEqual({ productName: 'Acme' })

    // Non-null style.logo must be rejected for TenantBranding providers
    const withInlineLogoInStyle = sanitizeTenantBranding({
      productName: 'Acme',
      style: {
        ...validTenantStyle,
        logo: 'data:image/png;base64,aGVsbG8=',
      },
    })
    expect(withInlineLogoInStyle).toEqual({ productName: 'Acme' })

    // Valid style with logo: null is accepted
    const withNullLogoStyle = sanitizeTenantBranding({
      productName: 'Acme',
      style: validTenantStyle,
    })
    expect(withNullLogoStyle?.style).toEqual(validTenantStyle)
  })

  it('rejects protocol-relative, svg, javascript, and http logo URLs while accepting root-relative, raster data URLs, and https', () => {
    const rejected = [
      '//evil.example/logo.png',
      'http://insecure.example/logo.png',
      'javascript:alert(1)',
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'relative/no-leading-slash.png',
    ]
    for (const src of rejected) {
      expect(sanitizeTenantBranding({ logos: { light: { src } } })).toBeNull()
    }

    const accepted = [
      '/api/branding_profiles/logo/t1/light?v=1234',
      'data:image/png;base64,iVBORw0KGgo=',
      'https://cdn.example.com/logo.webp',
    ]
    for (const src of accepted) {
      expect(sanitizeTenantBranding({ logos: { light: { src } } })).toEqual({
        logos: { light: { src } },
      })
    }

    // Invalid dark logo drops only dark, keeping light
    expect(sanitizeTenantBranding({
      logos: {
        light: { src: '/light.png' },
        dark: { src: '//evil.example/dark.png' },
      },
    })).toEqual({
      logos: { light: { src: '/light.png' } },
    })

    // Consecutive https:// URLs containing control characters must BOTH be dropped (no stateful /g lastIndex bug)
    expect(sanitizeTenantBranding({
      logos: {
        light: { src: 'https://cdn.example.com/a\u0007.png' },
        dark: { src: 'https://cdn.example.com/b\u0007.png' },
      },
    })).toBeNull()
    expect(sanitizeTenantBranding({
      logos: {
        light: { src: 'https://cdn.example.com/c\u0007.png' },
      },
    })).toBeNull()

    // Over-length productName (>60) drops only productName
    expect(sanitizeTenantBranding({
      productName: 'A'.repeat(61),
      logos: { light: { src: '/light.png' } },
    })).toEqual({
      logos: { light: { src: '/light.png' } },
    })
  })

  it('caches hits, misses (negative cache), separates varyByOrganization/varyByHost keys, and isolates tenants', async () => {
    const cache = createCacheService({ strategy: 'memory' })
    const resolve = jest.fn(async (input) => {
      if (input.tenantId === 'tenant-empty') return null
      return { productName: `${input.tenantId}:${input.organizationId ?? 'none'}:${input.host ?? 'nohost'}` }
    })
    const provider: TenantBrandingProvider = {
      id: 'branding_profiles',
      varyByOrganization: true,
      varyByHost: true,
      resolve,
    }
    const container = makeContainer({ tenantBrandingProvider: provider, cache })

    // First call hits provider, second call hits cache
    const first = await resolveTenantBranding(container, {
      tenantId: 't-a',
      organizationId: 'org-1',
      surface: 'backend',
      host: 'a.example.com',
    })
    const second = await resolveTenantBranding(container, {
      tenantId: 't-a',
      organizationId: 'org-1',
      surface: 'backend',
      host: 'a.example.com',
    })
    expect(first).toEqual({ productName: 't-a:org-1:a.example.com' })
    expect(second).toEqual(first)
    expect(resolve).toHaveBeenCalledTimes(1)

    // Different organization gets a separate cache key when varyByOrganization is true
    const org2 = await resolveTenantBranding(container, {
      tenantId: 't-a',
      organizationId: 'org-2',
      surface: 'backend',
      host: 'a.example.com',
    })
    expect(org2).toEqual({ productName: 't-a:org-2:a.example.com' })
    expect(resolve).toHaveBeenCalledTimes(2)

    // Different host gets a separate cache key when varyByHost is true
    const hostB = await resolveTenantBranding(container, {
      tenantId: 't-a',
      organizationId: 'org-1',
      surface: 'backend',
      host: 'b.example.com',
    })
    expect(hostB).toEqual({ productName: 't-a:org-1:b.example.com' })
    expect(resolve).toHaveBeenCalledTimes(3)

    // Negative cache: null is cached so provider is called only once
    expect(await resolveTenantBranding(container, {
      tenantId: 'tenant-empty',
      organizationId: null,
      surface: 'auth',
      host: null,
    })).toBeNull()
    expect(await resolveTenantBranding(container, {
      tenantId: 'tenant-empty',
      organizationId: null,
      surface: 'auth',
      host: null,
    })).toBeNull()
    expect(resolve).toHaveBeenCalledTimes(4)
  })

  it('resolves without ambient tenant context, invalidates only the target tenant branding tag, and leaves other tenants and other tags cached', async () => {
    const cache = createCacheService({ strategy: 'memory' })
    let versionA = 1
    const resolve = jest.fn(async (input) => ({
      productName: input.tenantId === 'tenant-a' ? `Acme v${versionA}` : 'Beta Corp',
    }))
    const provider: TenantBrandingProvider = { id: 'branding_profiles', resolve }
    const container = makeContainer({ tenantBrandingProvider: provider, cache })

    // Store an unrelated cached key under tenant-a with shared tenant tag
    await runWithCacheTenant('tenant-a', () =>
      cache.set('other:module:key', { ok: true }, { tags: ['tenant:tenant-a', 'other-tag'], ttl: 60_000 }),
    )

    // Resolve BOTH tenants with NO ambient runWithCacheTenant context (simulating server shell)
    expect(await resolveTenantBranding(container, {
      tenantId: 'tenant-a',
      organizationId: null,
      surface: 'backend',
      host: null,
    })).toEqual({ productName: 'Acme v1' })
    expect(await resolveTenantBranding(container, {
      tenantId: 'tenant-b',
      organizationId: null,
      surface: 'backend',
      host: null,
    })).toEqual({ productName: 'Beta Corp' })
    expect(resolve).toHaveBeenCalledTimes(2)

    // Invalidate tenant-a
    versionA = 2
    await invalidateTenantBrandingCache(container, 'tenant-a')

    // Next resolve for tenant-a calls provider again and returns updated branding
    expect(await resolveTenantBranding(container, {
      tenantId: 'tenant-a',
      organizationId: null,
      surface: 'backend',
      host: null,
    })).toEqual({ productName: 'Acme v2' })
    expect(resolve).toHaveBeenCalledTimes(3)

    // Tenant-b remains cached (no extra provider call)
    expect(await resolveTenantBranding(container, {
      tenantId: 'tenant-b',
      organizationId: null,
      surface: 'backend',
      host: null,
    })).toEqual({ productName: 'Beta Corp' })
    expect(resolve).toHaveBeenCalledTimes(3)

    // Unrelated tenant-a cache entry tagged with tenant:tenant-a was NOT flushed
    const otherEntry = await runWithCacheTenant('tenant-a', () => cache.get('other:module:key'))
    expect(otherEntry).toEqual({ ok: true })
  })

  it('enforces timeout, reports error through shared telemetry runtime, and trips 30s per-tenant circuit breaker', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_c, _n, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    } satisfies TelemetryRuntime)

    const nowSpy = jest.spyOn(Date, 'now')
    let now = 1_000_000
    nowSpy.mockImplementation(() => now)

    const resolve = jest.fn(
      () => new Promise<TenantBranding | null>((resolvePromise) => {
        const timer = setTimeout(() => resolvePromise({ productName: 'Late' }), 500)
        timer.unref?.()
      }),
    )
    const provider: TenantBrandingProvider = { id: 'slow-provider', resolve }
    const container = makeContainer({ tenantBrandingProvider: provider })

    // Timeout after 25ms
    const result1 = await resolveTenantBranding(
      container,
      { tenantId: 'tenant-slow', organizationId: null, surface: 'auth', host: null },
      { timeoutMs: 25 },
    )
    expect(result1).toBeNull()
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'branding' }),
    )

    // Circuit open: provider is not called again within 30s for the same tenant
    now += 5_000
    const result2 = await resolveTenantBranding(
      container,
      { tenantId: 'tenant-slow', organizationId: null, surface: 'auth', host: null },
      { timeoutMs: 25 },
    )
    expect(result2).toBeNull()
    expect(resolve).toHaveBeenCalledTimes(1)

    // Different tenant is NOT affected by tenant-slow's circuit
    resolve.mockResolvedValueOnce({ productName: 'Healthy Tenant' })
    const healthy = await resolveTenantBranding(
      container,
      { tenantId: 'tenant-other', organizationId: null, surface: 'auth', host: null },
      { timeoutMs: 25 },
    )
    expect(healthy).toEqual({ productName: 'Healthy Tenant' })
    expect(resolve).toHaveBeenCalledTimes(2)

    // After 30s circuit expires, tenant-slow retries
    now += TENANT_BRANDING_CIRCUIT_MS
    resolve.mockResolvedValueOnce({ productName: 'Recovered' })
    const recovered = await resolveTenantBranding(
      container,
      { tenantId: 'tenant-slow', organizationId: null, surface: 'auth', host: null },
      { timeoutMs: 25 },
    )
    expect(recovered).toEqual({ productName: 'Recovered' })
    expect(resolve).toHaveBeenCalledTimes(3)
    nowSpy.mockRestore()
  })

  it('projects TenantBranding to chrome brand cleanly for null, name-only, and light/dark logos', () => {
    expect(projectTenantBrandingToChromeBrand(null)).toBeNull()
    expect(projectTenantBrandingToChromeBrand(undefined)).toBeNull()
    expect(projectTenantBrandingToChromeBrand({ style: validTenantStyle })).toBeNull()

    expect(projectTenantBrandingToChromeBrand({ productName: 'Acme Commerce' })).toEqual({
      name: 'Acme Commerce',
    })

    expect(projectTenantBrandingToChromeBrand({
      productName: 'Acme Commerce',
      logos: {
        light: { src: '/api/branding_profiles/logo/t1/light?v=1', alt: 'Acme light', width: 200, height: 60 },
        dark: { src: '/api/branding_profiles/logo/t1/dark?v=2', alt: 'Acme dark', width: 200, height: 60 },
      },
      style: validTenantStyle,
    })).toEqual({
      name: 'Acme Commerce',
      logo: { src: '/api/branding_profiles/logo/t1/light?v=1', alt: 'Acme light' },
      darkLogo: { src: '/api/branding_profiles/logo/t1/dark?v=2', alt: 'Acme dark' },
    })

    expect(projectTenantBrandingToChromeBrand({
      logos: {
        light: { src: '/api/branding_profiles/logo/t1/light?v=1' },
      },
    })).toEqual({
      logo: { src: '/api/branding_profiles/logo/t1/light?v=1' },
    })
  })
})
