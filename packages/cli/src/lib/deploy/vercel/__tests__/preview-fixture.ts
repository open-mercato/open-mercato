import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { runVercelPreviewRelease } from '../release'
import type { stageSource as stageSourceType } from '../live'

export const serverProject = { id: 'prj_123', name: 'shop', accountId: 'team_456' }
export const team = { id: 'team_456', slug: 'commerce' }
export const ep = 'ep-shop-test'
export const database = {
  DATABASE_URL: `postgresql://one:private@${ep}-pooler.us.neon.tech/app?sslmode=require`,
  DATABASE_URL_UNPOOLED: `postgresql://one:private@${ep}.us.neon.tech/app?sslmode=require`,
}
const secrets = { JWT_SECRET: 'jwt', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'encryption', LOOKUP_HASH_PEPPER: 'pepper' }
export const url = 'https://shop-123.vercel.app'

export function setupPreviewFixture(cwd: string, fresh = false, exists = true) {
  const history: { uid: string }[] = exists ? [{ uid: 'dpl_initial' }] : []
  const metadata: Record<string, string> = {}
  const placeholder = { meta: metadata, id: 'dpl_static', url: 'shop-placeholder.vercel.app', ownerId: team.id, projectId: serverProject.id,
    teamId: team.id, target: 'production', readyState: 'READY', readySubstate: 'STAGED' }
  let promoted = false
  let bound = !fresh
  const provision = { interrupted: false, lostReply: false }
  const bindings: Record<string, string> = fresh ? {} : { ...database, ...secrets }
  const prod: string[] = []
  const previewRecords: Record<string, { target?: string[]; type?: string; customEnvironmentIds?: string[] }> = {}
  const storeHints: Record<string, string> = { DATABASE_URL: 'store_1', DATABASE_URL_UNPOOLED: 'store_1' }
  const storeBinding = (key: string) => ({
    id: 'env_' + key, key, type: 'encrypted', target: ['preview'], contentHint: { type: 'integration-store-secret', storeId: storeHints[key] },
  })
  const resources: { name: string; id: string; projects: string[] }[] = []
  const deployment: { url: string; readyState: string; target: string | null; environment?: string } = { url, readyState: 'READY', target: null, environment: 'preview' }
  const release = jest.fn(async (_options: Parameters<typeof runVercelPreviewRelease>[0]) => {})
  const fetch = jest.fn(async () => Response.json({ status: 'ok' }))
  const profile = { regions: ['iad1'] }
  const stageSource = jest.fn(async (...[, scratch]: Parameters<typeof stageSourceType>) => {
    const upload = join(scratch, 'upload')
    await mkdir(upload)
    await writeFile(join(upload, 'vercel.json'), JSON.stringify(profile))
    return 'a'.repeat(64)
  })
  const run = jest.fn(async (_command: string, args: string[], _app: string, input?: string) => {
    const [verb, sub] = args
    if (verb === 'api' && sub.startsWith('/v10/projects/prj_123/env?')) {
      return JSON.stringify({ envs: Object.keys(storeHints).map(storeBinding) })
    }
    if (verb === 'api' && sub.startsWith('/v1/projects/prj_123/env/env_')) {
      const key = sub.split('env/env_')[1].split('?')[0]
      return JSON.stringify({ ...storeBinding(key), value: bindings[key], decrypted: true })
    }
    if (verb === 'api' && sub.startsWith('/v2/teams/')) return JSON.stringify(team)
    if (verb === 'api' && /\/v9\/projects\?/.test(sub)) return JSON.stringify({ projects: exists ? [serverProject] : [] })
    if (verb === 'api' && sub.startsWith('/v9/projects/prj_123')) return JSON.stringify({
      ...serverProject, targets: promoted ? { production: { ...placeholder, readySubstate: 'PROMOTED' } } : {},
    })
    if (verb === 'api' && sub.startsWith('/v13/deployments/dpl_static?')) return JSON.stringify(placeholder)
    if (verb === 'deploy' && args.includes('--prebuilt')) {
      expect(history).toHaveLength(0)
      for (const [index, arg] of args.entries()) {
        if (arg === '--meta') {
          const [key, value] = args[index + 1].split('=')
          metadata[key] = value
        }
      }
      history.push({ uid: placeholder.id })
      return JSON.stringify({ deployment: { ...placeholder, url: 'https://' + placeholder.url } })
    }
    if (verb === 'promote' && sub === placeholder.id) { promoted = true; return '' }
    if (verb === 'api' && sub.startsWith('/v11/projects')) { exists = true; return JSON.stringify(serverProject) }
    if (verb === 'api' && sub.startsWith('/v6/deployments?')) {
      const query = new URLSearchParams(sub.split('?')[1])
      expect(Object.fromEntries(query)).toEqual({ projectId: serverProject.id, teamId: team.id, limit: expect.stringMatching(/^[12]$/) })
      return JSON.stringify({ deployments: history })
    }
    if (verb === 'env' && sub === 'ls') return JSON.stringify({
      envs: (args.includes('production') ? prod : Object.keys(bindings)).map(key => ({
        key, type: 'encrypted', target: [args.includes('production') ? 'production' : 'preview'], ...previewRecords[key],
      })),
    })
    if (verb === 'env' && sub === 'pull') {
      expect(args).toContain('preview')
      await writeFile(args[2], Object.entries(bindings).map(([key, value]) => `${key}="${value}"`).join('\n'))
      return ''
    }
    if (verb === 'integration' && sub === 'list') return JSON.stringify({ resources })
    if (verb === 'integration' && sub === 'add') {
      if (provision.interrupted) throw new Error('provisioning interrupted')
      expect(bound).toBe(false)
      expect(args).toEqual(expect.arrayContaining(['free_v3', `region=${profile.regions[0]}`, 'auth=false', 'preview', '--no-env-pull']))
      bound = true
      resources.push({ name: args[args.indexOf('--name') + 1], id: 'store_1', projects: [serverProject.name] })
      Object.assign(bindings, database)
      if (provision.lostReply) throw new Error('integration response lost')
      return JSON.stringify({ connected: true, billingPlan: { id: 'free_v3' }, resource: { id: 'store_1' } })
    }
    if (verb === 'env' && sub === 'add') {
      if (args[2] === 'OM_VERCEL_PREVIEW_KEYS_SHA256') {
        expect(input).toMatch(/^[a-f0-9]{64}$/)
        expect(args).not.toContain('--sensitive')
        bindings[args[2]] = input!
        return ''
      }
      expect(args).toContain('--sensitive')
      if (args[2] !== 'JWT_SECRET' && process.env[args[2]]) expect(input).toBe(process.env[args[2]])
      else expect(input).toMatch(/^[a-f0-9]{64}$/)
      expect(args).not.toContain(input)
      expect(bindings[args[2]]).toBeUndefined()
      bindings[args[2]] = '[SENSITIVE]'
      return ''
    }
    if (verb === 'deploy') {
      expect(args).toEqual(expect.arrayContaining(['--environment', 'preview', '--build-env', 'OM_TYPES_VERIFIED=1']))
      expect(args).not.toContain('--prod')
      expect(args).toEqual(expect.arrayContaining([expect.stringMatching(/^omSourceDigest=[a-f0-9]{64}$/)]))
      expect(args).toContain(`omPreviewEndpoint=${new URL(bindings.DATABASE_URL_UNPOOLED).hostname.split('.')[0]}`)
      return JSON.stringify({ status: 'ok', deployment })
    }
    if (verb === 'curl') {
      await writeFile(args[args.indexOf('--output') + 1], JSON.stringify({ status: 'ok' }))
      return '200'
    }
    throw new Error(`Unexpected command ${verb} ${sub}`)
  })
  const deps = { run, release, fetch, stageSource }
  const opts = { cwd, project: 'shop', scope: 'commerce', expectedNeonEndpointId: fresh ? undefined : ep }
  return { deps, opts, profile, bindings, prod, previewRecords, resources, deployment, provision, history, storeHints }
}
