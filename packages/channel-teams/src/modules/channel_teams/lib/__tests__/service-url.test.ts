import { normalizeServiceUrl, SERVICE_URL_HOSTS_ENV } from '../service-url'

describe('normalizeServiceUrl', () => {
  const original = process.env[SERVICE_URL_HOSTS_ENV]
  afterEach(() => {
    if (original === undefined) delete process.env[SERVICE_URL_HOSTS_ENV]
    else process.env[SERVICE_URL_HOSTS_ENV] = original
  })

  it.each([
    ['https://smba.trafficmanager.net/emea/', 'https://smba.trafficmanager.net/emea'],
    ['https://smba.trafficmanager.net/amer', 'https://smba.trafficmanager.net/amer'],
    ['https://SMBA.TrafficManager.net/teams/', 'https://smba.trafficmanager.net/teams'],
    ['https://smba.trafficmanager.net', 'https://smba.trafficmanager.net'],
    ['https://smba.trafficmanager.net:443/emea/', 'https://smba.trafficmanager.net/emea'],
    ['https://europe.webchat.botframework.com/', 'https://europe.webchat.botframework.com'],
    ['  https://smba.trafficmanager.net/apac/  ', 'https://smba.trafficmanager.net/apac'],
  ])('accepts %s', (input, expected) => {
    expect(normalizeServiceUrl(input)).toBe(expected)
  })

  it.each([
    ['http (not https)', 'http://smba.trafficmanager.net/emea/'],
    ['look-alike suffix', 'https://smba.trafficmanager.net.evil.com/emea/'],
    ['look-alike prefix', 'https://evilsmba.trafficmanager.net/emea/'],
    ['other trafficmanager profile', 'https://attacker.trafficmanager.net/'],
    ['look-alike botframework', 'https://evilbotframework.com/'],
    ['botframework as subdomain of attacker', 'https://botframework.com.attacker.io/'],
    ['userinfo', 'https://user:pass@smba.trafficmanager.net/emea/'],
    ['userinfo host confusion', 'https://smba.trafficmanager.net@evil.com/'],
    ['backslash host confusion', 'https://evil.com\\@smba.trafficmanager.net/'],
    ['non-default port', 'https://smba.trafficmanager.net:8443/emea/'],
    ['trailing dot host', 'https://smba.trafficmanager.net./emea/'],
    ['query string', 'https://smba.trafficmanager.net/emea/?x=1'],
    ['fragment', 'https://smba.trafficmanager.net/emea/#x'],
    ['ip literal', 'https://127.0.0.1/'],
    ['ipv6 literal', 'https://[::1]/'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['not a url', 'smba.trafficmanager.net/emea'],
    ['empty', ''],
    ['non-string', 42],
    ['too long', `https://smba.trafficmanager.net/${'a'.repeat(3000)}`],
  ])('rejects %s', (_label, input) => {
    expect(normalizeServiceUrl(input)).toBeNull()
  })

  it('accepts env-extended hosts and ignores invalid entries', () => {
    process.env[SERVICE_URL_HOSTS_ENV] = '*.example-teams.com, net ,, bad host'
    expect(normalizeServiceUrl('https://x.example-teams.com/a/')).toBe('https://x.example-teams.com/a')
    expect(normalizeServiceUrl('https://anything.net/')).toBeNull()
  })
})
