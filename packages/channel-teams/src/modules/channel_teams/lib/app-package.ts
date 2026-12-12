import { createHash } from 'node:crypto'
import JSZip from 'jszip'

export const TEAMS_MANIFEST_VERSION = '1.21'
export const TEAMS_APP_PACKAGE_VERSION = '1.0.0'
const APP_ID_NAMESPACE = '6f0f3a0e-5f6e-4c1a-9a53-8f0f2d6a7b11'
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Generated once (192x192 color, 32x32 white-on-transparent) and mirrored in assets/*.png.
const COLOR_ICON_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAACcUlEQVR42u3csY2FQBAFwY0Ol3TJDlJAWMt0Pan90zLlfd06zuuWqi2PIAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkADbv7bwVAOOP/Ou8MQC5o4cBAEcPAwCOHgYAHD4IADh8EABw+CAA4PBBAMDxQwCAwwcBAMcPAQCOHwIAHD8EADh+CABw+CC0ARgEABgARQAGQRaAQZAFYBBkARgEWQAGAQAGQBGAQZAFYBAAYAAUARgEABgARQAGAQAGQBGAQQCAAVAEYBAAYAAAYADEABgEABgAABgAMQAGAQAGAAAGQAyAQQCAAQCAAQCAAQCAAQCAAQCAATAYgEEAgAEAgAEAgAEAgAEAgAEAgAEAgAEAgAEAgAHgpxDm+AEwAAAwAAAwAAAwAAAwAAAwAPxjLEsfPwAGAAAGAAQWPH4ADAAADAAILHj8ABgAABgAEFjw+AEwAP78x0Pg+AEwAMoAIHD8ABgAZQAQOH4ADIAyAAgcfx4ABI4fAAOgDAACx58HAIHjzwOAwPHnAUDg+PMAIHD8ABgAZQAQOP48ABAcPgAQOH4AIHD8AEDg+AGAoH38AIQh+OYAZBH41gAkIfi2ACQh+JYAJCH4dgAkIfhWAOQw+CYA5DB4ewByGLwxAONxeCsAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQABICHEAASABIAEgASABIAEgASABIAEgASABIAEgASABIAEgASABIAEgDSvj3Id7Fb6nQ8FwAAAABJRU5ErkJggg=='
const OUTLINE_ICON_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAATUlEQVR42u3WsQ0AIAwDwey/tGloaUKQLfS3QL5AJFUALmizDD2xDX4aoibr8LEIa4CGEGAd3o6wB/AGIgL4CSOWUcQ6jjhIYk4y4DsLX8trzW+JT4sAAAAASUVORK5CYII='

export type BuildTeamsAppPackageInput = {
  appId: string
  botDisplayName: string
  publicBaseUrl: string
  developerName?: string
  accentColor?: string
}

export class TeamsAppPackageInputError extends Error {
  constructor(readonly field: 'appId' | 'botDisplayName' | 'publicBaseUrl', message: string) {
    super(`[internal] ${message}`)
    this.name = 'TeamsAppPackageInputError'
  }
}

function uuidV5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex')
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest()
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function deriveTeamsAppId(botAppId: string): string {
  return uuidV5(botAppId.trim().toLowerCase(), APP_ID_NAMESPACE)
}

function parsePublicBaseUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new TeamsAppPackageInputError('publicBaseUrl', 'publicBaseUrl is not a valid URL')
  }
  if (url.protocol !== 'https:') throw new TeamsAppPackageInputError('publicBaseUrl', 'publicBaseUrl must use https')
  if (url.username || url.password || url.search || url.hash) {
    throw new TeamsAppPackageInputError('publicBaseUrl', 'publicBaseUrl must not contain credentials, query or fragment')
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new TeamsAppPackageInputError('publicBaseUrl', 'publicBaseUrl must not contain a path')
  }
  return url
}

export function buildTeamsManifest(input: BuildTeamsAppPackageInput): Record<string, unknown> {
  const appId = input.appId.trim()
  if (!GUID_RE.test(appId)) throw new TeamsAppPackageInputError('appId', 'appId must be a GUID')
  const botName = input.botDisplayName.trim()
  if (!botName || Array.from(botName).length > 30) {
    throw new TeamsAppPackageInputError('botDisplayName', 'botDisplayName must be 1-30 characters')
  }
  const base = parsePublicBaseUrl(input.publicBaseUrl)
  const origin = base.origin
  return {
    $schema: `https://developer.microsoft.com/json-schemas/teams/v${TEAMS_MANIFEST_VERSION}/MicrosoftTeams.schema.json`,
    manifestVersion: TEAMS_MANIFEST_VERSION,
    version: TEAMS_APP_PACKAGE_VERSION,
    id: deriveTeamsAppId(appId),
    developer: {
      name: input.developerName?.trim() || 'Open Mercato',
      websiteUrl: origin,
      privacyUrl: origin,
      termsOfUseUrl: origin,
    },
    name: { short: botName, full: `${botName} notifications` },
    description: {
      short: 'Receive Open Mercato notifications in Teams.',
      full: 'Receive your Open Mercato notifications as personal Microsoft Teams messages.',
    },
    icons: { color: 'color.png', outline: 'outline.png' },
    accentColor: input.accentColor ?? '#464EB8',
    bots: [
      {
        botId: appId,
        scopes: ['personal'],
        isNotificationOnly: false,
        supportsFiles: false,
      },
    ],
    validDomains: [base.host],
  }
}

export async function buildTeamsAppPackage(input: BuildTeamsAppPackageInput): Promise<Uint8Array> {
  const manifest = buildTeamsManifest(input)
  const zip = new JSZip()
  const fixedDate = new Date(Date.UTC(2020, 0, 1))
  zip.file('manifest.json', JSON.stringify(manifest, null, 2), { date: fixedDate })
  zip.file('color.png', Buffer.from(COLOR_ICON_BASE64, 'base64'), { date: fixedDate })
  zip.file('outline.png', Buffer.from(OUTLINE_ICON_BASE64, 'base64'), { date: fixedDate })
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}
