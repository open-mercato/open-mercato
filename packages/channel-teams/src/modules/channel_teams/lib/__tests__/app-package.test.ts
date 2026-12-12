import JSZip from 'jszip'
import { buildTeamsAppPackage, deriveTeamsAppId, TeamsAppPackageInputError } from '../app-package'

const APP_ID = '11111111-2222-4333-8444-555555555555'
const base = { appId: APP_ID, botDisplayName: 'Open Mercato', publicBaseUrl: 'https://app.example.com' }

function pngSize(bytes: Uint8Array): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
  return [view.getUint32(16), view.getUint32(20)]
}

describe('app-package', () => {
  it('produces a zip with manifest and both icons at the right sizes', async () => {
    const zip = await JSZip.loadAsync(await buildTeamsAppPackage(base))
    expect(Object.keys(zip.files).sort()).toEqual(['color.png', 'manifest.json', 'outline.png'])
    expect(pngSize(await zip.file('color.png')!.async('uint8array'))).toEqual([192, 192])
    expect(pngSize(await zip.file('outline.png')!.async('uint8array'))).toEqual([32, 32])
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'))
    expect(manifest).toEqual({
      $schema: 'https://developer.microsoft.com/json-schemas/teams/v1.21/MicrosoftTeams.schema.json',
      manifestVersion: '1.21',
      version: '1.0.0',
      id: deriveTeamsAppId(APP_ID),
      developer: {
        name: 'Open Mercato',
        websiteUrl: 'https://app.example.com',
        privacyUrl: 'https://app.example.com',
        termsOfUseUrl: 'https://app.example.com',
      },
      name: { short: 'Open Mercato', full: 'Open Mercato notifications' },
      description: expect.objectContaining({ short: expect.any(String), full: expect.any(String) }),
      icons: { color: 'color.png', outline: 'outline.png' },
      accentColor: '#464EB8',
      bots: [{ botId: APP_ID, scopes: ['personal'], isNotificationOnly: false, supportsFiles: false }],
      validDomains: ['app.example.com'],
    })
  })

  it('derives a stable, distinct, v5-shaped app id', () => {
    const id = deriveTeamsAppId(APP_ID)
    expect(id).toBe(deriveTeamsAppId(APP_ID.toUpperCase()))
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(id).not.toBe(APP_ID)
    expect(deriveTeamsAppId('aaaaaaaa-2222-4333-8444-555555555555')).not.toBe(id)
  })

  it('is deterministic across calls', async () => {
    const a = await buildTeamsAppPackage(base)
    const b = await buildTeamsAppPackage(base)
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true)
  })

  it('keeps host with port in validDomains', async () => {
    const zip = await JSZip.loadAsync(await buildTeamsAppPackage({ ...base, publicBaseUrl: 'https://app.example.com:8443/' }))
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'))
    expect(manifest.validDomains).toEqual(['app.example.com:8443'])
  })

  it.each([
    ['appId', { appId: 'not-a-guid' }],
    ['botDisplayName', { botDisplayName: '  ' }],
    ['botDisplayName', { botDisplayName: 'x'.repeat(31) }],
    ['publicBaseUrl', { publicBaseUrl: 'http://app.example.com' }],
    ['publicBaseUrl', { publicBaseUrl: 'https://app.example.com/path' }],
    ['publicBaseUrl', { publicBaseUrl: 'https://user:pw@app.example.com' }],
    ['publicBaseUrl', { publicBaseUrl: 'https://app.example.com/?x=1' }],
    ['publicBaseUrl', { publicBaseUrl: 'nonsense' }],
  ])('rejects invalid %s', async (field, override) => {
    const error = await buildTeamsAppPackage({ ...base, ...override }).catch((e) => e)
    expect(error).toBeInstanceOf(TeamsAppPackageInputError)
    expect(error.field).toBe(field)
  })
})
