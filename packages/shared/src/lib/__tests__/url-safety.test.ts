import {
  assertSafeOutboundUrl,
  assertStaticallySafeOutboundUrl,
  createPinnedDnsLookup,
  parseOutboundUrl,
  resolveSafeOutboundUrl,
  safeOutboundFetch,
  UnsafeOutboundUrlError,
} from '../url-safety'

describe('url-safety — parseOutboundUrl', () => {
  it('accepts plain http and https URLs', () => {
    expect(parseOutboundUrl('https://example.test/hook').hostname).toBe('example.test')
    expect(parseOutboundUrl('http://api.example.com:8080/in').hostname).toBe('api.example.com')
  })

  it('rejects non-http(s) protocols', () => {
    expect(() => parseOutboundUrl('ftp://example.test/hook')).toThrow(UnsafeOutboundUrlError)
    expect(() => parseOutboundUrl('file:///etc/passwd')).toThrow(UnsafeOutboundUrlError)
    expect(() => parseOutboundUrl('gopher://example.test/')).toThrow(UnsafeOutboundUrlError)
  })

  it('rejects embedded basic-auth credentials', () => {
    expect(() => parseOutboundUrl('https://user:pass@example.test/hook')).toThrow(
      UnsafeOutboundUrlError,
    )
  })

  it('rejects garbage', () => {
    expect(() => parseOutboundUrl('not-a-url')).toThrow(UnsafeOutboundUrlError)
    expect(() => parseOutboundUrl('')).toThrow(UnsafeOutboundUrlError)
  })

  it('emits reason field for pattern matching', () => {
    try {
      parseOutboundUrl('ftp://example.test/')
      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(UnsafeOutboundUrlError)
      expect((error as UnsafeOutboundUrlError).reason).toBe('forbidden_protocol')
    }
  })

  it('respects custom errorFactory (subclass support)', () => {
    class CustomErr extends UnsafeOutboundUrlError {
      constructor(reason: any, message: string) {
        super(reason, message)
        this.name = 'CustomErr'
      }
    }
    expect(() =>
      parseOutboundUrl('ftp://example.test/', {
        errorFactory: (reason, message) => new CustomErr(reason, message),
      }),
    ).toThrow(CustomErr)
  })
})

describe('url-safety — assertStaticallySafeOutboundUrl', () => {
  it('accepts plain public hostnames', () => {
    expect(() => assertStaticallySafeOutboundUrl('https://api.stripe.com/v1/webhook')).not.toThrow()
  })

  it('rejects private IPv4 literals', () => {
    expect(() => assertStaticallySafeOutboundUrl('http://127.0.0.1:8080/x')).toThrow(
      UnsafeOutboundUrlError,
    )
    expect(() => assertStaticallySafeOutboundUrl('http://169.254.169.254/')).toThrow(
      UnsafeOutboundUrlError,
    )
    expect(() => assertStaticallySafeOutboundUrl('http://10.0.0.5/admin')).toThrow(
      UnsafeOutboundUrlError,
    )
    expect(() => assertStaticallySafeOutboundUrl('http://192.168.1.1/')).toThrow(
      UnsafeOutboundUrlError,
    )
  })

  it('rejects IPv6 loopback literal', () => {
    expect(() => assertStaticallySafeOutboundUrl('http://[::1]/')).toThrow(UnsafeOutboundUrlError)
    expect(() => assertStaticallySafeOutboundUrl('http://[fc00::1]/')).toThrow(
      UnsafeOutboundUrlError,
    )
  })

  it('rejects well-known blocked hostnames', () => {
    expect(() => assertStaticallySafeOutboundUrl('http://localhost/')).toThrow(
      UnsafeOutboundUrlError,
    )
    expect(() => assertStaticallySafeOutboundUrl('http://metadata.google.internal/')).toThrow(
      UnsafeOutboundUrlError,
    )
    expect(() => assertStaticallySafeOutboundUrl('http://foo.local/')).toThrow(
      UnsafeOutboundUrlError,
    )
  })

  it('bypasses private host checks when allowPrivate=true', () => {
    expect(() =>
      assertStaticallySafeOutboundUrl('http://localhost:3000/dev', { allowPrivate: true }),
    ).not.toThrow()
    expect(() =>
      assertStaticallySafeOutboundUrl('http://10.0.0.5/dev', { allowPrivate: true }),
    ).not.toThrow()
  })

  it('still rejects invalid protocols when allowPrivate=true', () => {
    expect(() =>
      assertStaticallySafeOutboundUrl('file:///etc/passwd', { allowPrivate: true }),
    ).toThrow(UnsafeOutboundUrlError)
  })
})

describe('url-safety — assertSafeOutboundUrl (DNS rebinding guard)', () => {
  it('rejects hostnames that resolve to private IPs', async () => {
    const lookupHost = async () => [{ address: '10.0.0.5', family: 4 }]
    await expect(
      assertSafeOutboundUrl('https://rebind.evil.example/', { lookupHost, allowPrivate: false }),
    ).rejects.toMatchObject({ reason: 'private_ip_resolved' })
  })

  it('rejects AWS metadata even if only one resolved address is private', async () => {
    const lookupHost = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]
    await expect(
      assertSafeOutboundUrl('https://mixed.example/', { lookupHost, allowPrivate: false }),
    ).rejects.toMatchObject({ reason: 'private_ip_resolved' })
  })

  it('accepts hostnames that resolve to public IPs', async () => {
    const lookupHost = async () => [{ address: '93.184.216.34', family: 4 }]
    await expect(
      assertSafeOutboundUrl('https://good.example/', { lookupHost, allowPrivate: false }),
    ).resolves.toBeUndefined()
  })

  it('rejects hostnames whose DNS lookup fails', async () => {
    const lookupHost = async () => {
      throw new Error('ENOTFOUND')
    }
    await expect(
      assertSafeOutboundUrl('https://broken.example/', { lookupHost, allowPrivate: false }),
    ).rejects.toMatchObject({ reason: 'dns_resolution_failed' })
  })

  it('rejects hostnames whose DNS lookup returns nothing', async () => {
    const lookupHost = async () => []
    await expect(
      assertSafeOutboundUrl('https://empty.example/', { lookupHost, allowPrivate: false }),
    ).rejects.toMatchObject({ reason: 'dns_resolution_empty' })
  })

  it('short-circuits direct private IP literal without DNS lookup', async () => {
    const lookupHost = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }])
    await expect(
      assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/', {
        lookupHost,
        allowPrivate: false,
      }),
    ).rejects.toMatchObject({ reason: 'private_ip_literal' })
    expect(lookupHost).not.toHaveBeenCalled()
  })

  it('bypasses checks when allowPrivate=true', async () => {
    const lookupHost = jest.fn()
    await expect(
      assertSafeOutboundUrl('http://127.0.0.1:8080/dev', { lookupHost, allowPrivate: true }),
    ).resolves.toBeUndefined()
    expect(lookupHost).not.toHaveBeenCalled()
  })

  it('still rejects invalid protocols when allowPrivate=true', async () => {
    await expect(
      assertSafeOutboundUrl('file:///etc/passwd', { allowPrivate: true }),
    ).rejects.toMatchObject({ reason: 'forbidden_protocol' })
  })
})

describe('url-safety — resolveSafeOutboundUrl', () => {
  it('returns the validated DNS records for use as pinning input', async () => {
    const records = [
      { address: '93.184.216.34', family: 4 },
      { address: '93.184.216.35', family: 4 },
    ]
    const lookupHost = jest.fn(async () => records)
    const result = await resolveSafeOutboundUrl('https://good.example/', {
      lookupHost,
      allowPrivate: false,
    })
    expect(result.hostname).toBe('good.example')
    expect(result.addresses).toEqual(records)
    expect(lookupHost).toHaveBeenCalledTimes(1)
  })

  it('returns null addresses for IP literal hosts (no DNS to pin)', async () => {
    const result = await resolveSafeOutboundUrl('https://1.1.1.1/x', { allowPrivate: false })
    expect(result.addresses).toBeNull()
  })

  it('returns null addresses when allowPrivate short-circuits validation', async () => {
    const lookupHost = jest.fn()
    const result = await resolveSafeOutboundUrl('http://internal.example/', {
      lookupHost,
      allowPrivate: true,
    })
    expect(result.addresses).toBeNull()
    expect(lookupHost).not.toHaveBeenCalled()
  })

  it('throws on private resolution before returning addresses', async () => {
    const lookupHost = jest.fn(async () => [{ address: '10.0.0.5', family: 4 }])
    await expect(
      resolveSafeOutboundUrl('https://rebind.evil.example/', {
        lookupHost,
        allowPrivate: false,
      }),
    ).rejects.toMatchObject({ reason: 'private_ip_resolved' })
  })
})

describe('url-safety — createPinnedDnsLookup', () => {
  it('returns the pinned address only for the expected hostname', () => {
    const lookup = createPinnedDnsLookup('good.example', { address: '93.184.216.34', family: 4 })
    const cb = jest.fn()
    lookup('good.example', {}, cb)
    expect(cb).toHaveBeenCalledWith(null, '93.184.216.34', 4)
  })

  it('returns an address array when Node requests all lookup results', () => {
    const pinned = { address: '93.184.216.34', family: 4 }
    const lookup = createPinnedDnsLookup('good.example', pinned)
    const cb = jest.fn()

    lookup('good.example', { all: true }, cb)

    expect(cb).toHaveBeenCalledWith(null, [pinned])
  })

  it('refuses to resolve a different hostname (defeats redirect to private host via Host header)', () => {
    const lookup = createPinnedDnsLookup('good.example', { address: '93.184.216.34', family: 4 })
    const cb = jest.fn()
    lookup('attacker.example', {}, cb)
    expect(cb).toHaveBeenCalledTimes(1)
    const [err, address, family] = (cb as jest.Mock).mock.calls[0]
    expect(err).toBeInstanceOf(Error)
    expect((err as NodeJS.ErrnoException).code).toBe('EREFUSED')
    expect(address).toBe('')
    expect(family).toBe(0)
  })
})

describe('url-safety — safeOutboundFetch', () => {
  it('rejects unsafe URLs before invoking fetchImpl (no socket attempted)', async () => {
    const fetchImpl = jest.fn() as unknown as typeof fetch
    await expect(
      safeOutboundFetch(
        'http://169.254.169.254/latest/meta-data/',
        {},
        { fetchImpl, allowPrivate: false },
      ),
    ).rejects.toMatchObject({ reason: 'private_ip_literal' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects DNS-rebinding hosts (lookup returns private) before fetch', async () => {
    const fetchImpl = jest.fn() as unknown as typeof fetch
    const lookupHost = jest.fn(async () => [{ address: '10.0.0.5', family: 4 }])
    await expect(
      safeOutboundFetch(
        'https://rebind.evil.example/',
        {},
        { fetchImpl, lookupHost, allowPrivate: false },
      ),
    ).rejects.toMatchObject({ reason: 'private_ip_resolved' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('invokes fetchImpl with redirect:"manual" by default', async () => {
    const fetchImpl = jest.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
    const lookupHost = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }])
    const response = await safeOutboundFetch(
      'https://good.example/hook',
      { method: 'POST' },
      { fetchImpl, lookupHost, allowPrivate: false },
    )
    expect(response.status).toBe(200)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [calledUrl, calledInit] = (fetchImpl as unknown as jest.Mock).mock.calls[0]
    expect(calledUrl).toBe('https://good.example/hook')
    expect(calledInit).toEqual(
      expect.objectContaining({ method: 'POST', redirect: 'manual' }),
    )
  })

  it('preserves caller-provided redirect override', async () => {
    const fetchImpl = jest.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
    await safeOutboundFetch(
      'http://127.0.0.1:3000/dev',
      { redirect: 'follow' },
      { fetchImpl, allowPrivate: true },
    )
    const [, calledInit] = (fetchImpl as unknown as jest.Mock).mock.calls[0]
    expect(calledInit.redirect).toBe('follow')
  })

  it('runs DNS validation exactly once (the same address is pinned for connect)', async () => {
    const fetchImpl = jest.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
    const lookupHost = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }])
    await safeOutboundFetch(
      'https://good.example/hook',
      {},
      { fetchImpl, lookupHost, allowPrivate: false },
    )
    expect(lookupHost).toHaveBeenCalledTimes(1)
  })

  it('uses the dispatcher-compatible fetch implementation for pinned requests', async () => {
    const pinnedFetchImpl = jest.fn(async () => new Response('ok', { status: 200 }))
    const lookupHost = jest.fn(async () => [{ address: '93.184.216.34', family: 4 }])

    const response = await safeOutboundFetch(
      'https://good.example/hook',
      {},
      { lookupHost, pinnedFetchImpl },
    )

    expect(response.status).toBe(200)
    expect(pinnedFetchImpl).toHaveBeenCalledTimes(1)
    expect(pinnedFetchImpl).toHaveBeenCalledWith(
      'https://good.example/hook',
      expect.objectContaining({ dispatcher: expect.any(Object), redirect: 'manual' }),
    )
  })

  it('defers connector lookup callbacks and supplies all validated addresses for family selection', async () => {
    const undici = jest.requireActual<typeof import('undici')>('undici')
    const OriginalAgent = undici.Agent
    const agent = jest.spyOn(undici, 'Agent').mockImplementation((options) => new OriginalAgent(options))
    const addresses = [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '1.1.1.1', family: 4 },
    ]
    const lookupHost = jest.fn(async () => addresses)
    const pinnedFetchImpl = jest.fn(async () => new Response('ok'))

    try {
      await safeOutboundFetch('https://good.example/hook', {}, { lookupHost, pinnedFetchImpl })

      const options = agent.mock.calls[0]?.[0]
      const connect = options?.connect
      if (!connect || typeof connect === 'function' || !('lookup' in connect) || !connect.lookup) {
        throw new Error('Expected the DNS-pinned connector lookup')
      }

      const all = jest.fn()
      const first = jest.fn()
      const rejected = jest.fn()
      connect.lookup('good.example', { all: true }, all)
      connect.lookup('good.example', {}, first)
      connect.lookup('other.example', { all: true }, rejected)
      expect(all).not.toHaveBeenCalled()
      expect(first).not.toHaveBeenCalled()
      expect(rejected).not.toHaveBeenCalled()

      await new Promise<void>((resolve) => setImmediate(resolve))

      expect(all).toHaveBeenCalledWith(null, addresses)
      expect(first).toHaveBeenCalledWith(null, addresses[0].address, addresses[0].family)
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: 'EREFUSED' }), '', 0)
      expect(options?.autoSelectFamily).toBe(true)
      expect(lookupHost).toHaveBeenCalledTimes(1)
    } finally {
      agent.mockRestore()
    }
  })

  it('aborts a hung DNS lookup when init.signal aborts (WHK-14)', async () => {
    const controller = new AbortController()
    const lookupHost = jest.fn(() => new Promise<never>(() => undefined))
    const fetchImpl = jest.fn() as unknown as typeof fetch

    const promise = safeOutboundFetch(
      'https://hung-dns.example/hook',
      { signal: controller.signal },
      { lookupHost, fetchImpl, allowPrivate: false, dnsTimeoutMs: 60_000 },
    )
    setTimeout(() => controller.abort(new Error('deadline exceeded')), 20)

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects a hung DNS lookup when dnsTimeoutMs elapses without unhandled rejection (WHK-14)', async () => {
    let rejectLookup!: (error: Error) => void
    const lookupHost = jest.fn(() => new Promise<never>((_resolve, reject) => {
      rejectLookup = reject
    }))
    const fetchImpl = jest.fn() as unknown as typeof fetch

    await expect(
      resolveSafeOutboundUrl('https://slow-dns.example/hook', {
        lookupHost,
        allowPrivate: false,
        dnsTimeoutMs: 25,
      }),
    ).rejects.toMatchObject({ reason: 'dns_resolution_failed', message: expect.stringMatching(/timed out/i) })

    // Late rejection after timeout must not trigger an unhandledRejection.
    rejectLookup(new Error('late EAI_AGAIN'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
