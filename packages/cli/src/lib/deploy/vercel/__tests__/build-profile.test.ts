import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { prepareVercelBuildProfile } from '../build-profile'

const template = resolve(__dirname, '../../../../../../create-app/template/next.config.ts')
const key = '  if (phase !== PHASE_DEVELOPMENT_SERVER) return nextConfig'
const legacyBuild = 'corepack yarn generate && NODE_OPTIONS=--max-old-space-size=5120 corepack yarn next build'
const pilotBuild = 'corepack yarn generate && OM_TYPES_VERIFIED=1 NODE_OPTIONS=--max-old-space-size=5120 corepack yarn next build'

describe('the staged Vercel build profile', () => {
  let appDir: string
  let next: string

  beforeEach(async () => {
    appDir = await mkdtemp(join(tmpdir(), 'mercato-next-profile-'))
    await writeFile(join(appDir, 'package.json'), JSON.stringify({ name: 'store', engines: { node: '>=24.0.0', yarn: '4.x' } }))
    next = await readFile(template, 'utf8')
    await writeFile(join(appDir, 'next.config.ts'), next)
  })

  afterEach(async () => { await rm(appDir, { recursive: true, force: true }) })

  it.each([
    'src/app/page.tsx',
    'src/app/(backend)/backend/layout.tsx',
    'src/app/(backend)/backend/page.tsx',
  ])('ships independent auth bootstrap in %s without rewriting it during staging', async name => {
    const file = join(appDir, name)
    const source = await readFile(join(dirname(template), name), 'utf8')
    expect(source).toMatch(name.endsWith('/layout.tsx')
      ? /bootstrap\(\)[\s\S]+const \{ auth, dateLocaleSettings \} = await resolveStaffRenderSettings\(\)/
      : /bootstrap\(\)[\s\S]+const auth = await/)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, source)
    await prepareVercelBuildProfile(appDir)
    expect(await readFile(file, 'utf8')).toBe(source)
  })

  it('repairs the published 0.10.1 dashboard entry once and leaves customized pages intact', async () => {
    const file = join(appDir, 'src/app/(backend)/backend/page.tsx')
    const legacy = (await readFile(join(__dirname, 'fixtures/standalone-0.10.1-backend-index.txt'), 'utf8')).replaceAll('\n', '\r\n')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, legacy)
    await prepareVercelBuildProfile(appDir)
    const staged = await readFile(file, 'utf8')
    expect(staged).toContain("import { bootstrap } from '@/bootstrap'")
    expect(staged).toMatch(/  bootstrap\(\)\r\n  const auth = await getAuthFromCookies\(\)/)
    expect(staged.replaceAll('\r\n', '')).not.toContain('\n')
    await prepareVercelBuildProfile(appDir)
    expect(await readFile(file, 'utf8')).toBe(staged)
    const custom = legacy + '\r\nexport const preferredRegion = "fra1"\r\n'
    await writeFile(file, custom)
    await prepareVercelBuildProfile(appDir)
    expect(await readFile(file, 'utf8')).toBe(custom)
  })

  it('updates the shipped standalone resolver and retains its development behavior', async () => {
    await prepareVercelBuildProfile(appDir)
    const source = await readFile(join(appDir, 'next.config.ts'), 'utf8')
    expect(source).toContain("process.env.VERCEL === '1' && phase !== PHASE_DEVELOPMENT_SERVER")
    expect(source).toContain("ignoreBuildErrors: process.env.OM_TYPES_VERIFIED === '1'")
    expect(source).toContain('experimental: { ...nextConfig.experimental, cpus: 1 },')
    expect(source).toContain("...(nextConfig.outputFileTracingIncludes?.['/*'] ?? [])")
    for (const asset of ['package.json', 'legacy/build/*.mjs', 'cmaps/**/*', 'standard_fonts/**/*', 'wasm/**/*']) {
      expect(source).toContain(`./node_modules/pdfjs-dist/${asset}`)
    }
    expect(source.endsWith(next.slice(next.indexOf(key)))).toBe(true)
    const config = JSON.parse(await readFile(join(appDir, 'vercel.json'), 'utf8'))
    expect(JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'))).toEqual({ name: 'store', engines: { node: '24.x', yarn: '4.x' } })
    expect(config.regions).toEqual(['iad1'])
    expect(config.outputDirectory).toBe('.mercato/next')
    expect(config.daemons).toBeUndefined()
    expect(config.buildCommand).toContain('OM_SKIP_NEXT_BUILD_TYPECHECK="$OM_TYPES_VERIFIED"')
    expect(config.buildCommand).toContain('--max-old-space-size=4096')
    if (process.platform !== 'win32') {
      const probe = 'corepack() { if [ "$2" = next ]; then printf "%s" "$OM_SKIP_NEXT_BUILD_TYPECHECK"; fi; }'
      for (const verified of ['', '0', '1']) {
        const selected = execFileSync('sh', ['-c', probe + '\n' + config.buildCommand], {
          env: { ...process.env, OM_TYPES_VERIFIED: verified, OM_SKIP_NEXT_BUILD_TYPECHECK: '1' }, encoding: 'utf8',
        })
        expect(selected).toBe(verified)
      }
    }
    expect(config.installCommand).toContain('--immutable')
  })

  it('stages an isolated worker image and one Production daemon only on opt-in', async () => {
    await writeFile(join(appDir, '.dockerignore'), 'custom-fixtures/')
    await prepareVercelBuildProfile(appDir, true)
    const config = JSON.parse(await readFile(join(appDir, 'vercel.json'), 'utf8'))
    expect(config.daemons).toEqual({ worker: { root: '.', entrypoint: 'Dockerfile.mercato-worker', instances: { iad1: 1 } } })
    const recipe = await readFile(join(appDir, config.daemons.worker.entrypoint), 'utf8')
    expect(recipe.indexOf('COPY . .')).toBeLessThan(recipe.indexOf('yarn install --immutable'))
    expect(recipe).toContain('RUN yarn generate')
    expect(recipe).toContain('USER node\nCMD ["node", "node_modules/@open-mercato/cli/bin/mercato", "queue", "worker", "--all"]')
    const dockerIgnore = await readFile(join(appDir, 'Dockerfile.mercato-worker.dockerignore'), 'utf8')
    expect(dockerIgnore.split('\n')).toEqual(expect.arrayContaining(['custom-fixtures/', '.vercel', '.mercato']))
    expect(await readFile(join(appDir, '.vercelignore'), 'utf8')).toContain('!Dockerfile.mercato-worker\n')
  })

  it('preserves existing daemon definitions and refuses to overwrite them on opt-in', async () => {
    await writeFile(join(appDir, 'vercel.json'), JSON.stringify({ daemons: { custom: {} } }))
    await expect(prepareVercelBuildProfile(appDir, true)).rejects.toThrow('daemons')
    expect(await readFile(join(appDir, 'next.config.ts'), 'utf8')).toBe(next)
    await prepareVercelBuildProfile(appDir)
    expect(JSON.parse(await readFile(join(appDir, 'vercel.json'), 'utf8')).daemons).toEqual({ custom: {} })
  })

  it.each(['Dockerfile.mercato-worker', 'Dockerfile.mercato-worker.dockerignore'])('preserves a conflicting %s', async name => {
    await writeFile(join(appDir, name), 'custom')
    await expect(prepareVercelBuildProfile(appDir, true)).rejects.toThrow('reserves')
    expect(await readFile(join(appDir, name), 'utf8')).toBe('custom')
    expect(await readFile(join(appDir, 'next.config.ts'), 'utf8')).toBe(next)
  })

  it('uses one page-data worker on older scaffolds while retaining their build command', async () => {
    await writeFile(join(appDir, 'next.config.ts'), next.split('\n').filter(line => !line.includes('isCiGateBuild')).join('\n'))
    await prepareVercelBuildProfile(appDir)
    const previous = JSON.stringify({
      regions: ['iad1'], framework: 'nextjs', installCommand: 'corepack yarn install --immutable',
      buildCommand: legacyBuild, outputDirectory: '.mercato/next',
    }, null, 2) + '\n'
    expect(await readFile(join(appDir, 'vercel.json'), 'utf8')).toBe(previous)
    const previousNext = await readFile(join(appDir, 'next.config.ts'), 'utf8')
    expect(previousNext).toContain('experimental: { ...nextConfig.experimental, cpus: 1 },')
    expect(previousNext).toContain("ignoreBuildErrors: process.env.OM_TYPES_VERIFIED === '1'")
    await prepareVercelBuildProfile(appDir)
    expect(await readFile(join(appDir, 'vercel.json'), 'utf8')).toBe(previous)
    expect(await readFile(join(appDir, 'next.config.ts'), 'utf8')).toBe(previousNext)
  })

  it('upgrades the prior hosted command on a compatible scaffold and preserves custom settings', async () => {
    await writeFile(join(appDir, 'vercel.json'), JSON.stringify({ regions: ['fra1'], buildCommand: legacyBuild }))
    await prepareVercelBuildProfile(appDir)
    const content = await readFile(join(appDir, 'vercel.json'), 'utf8')
    expect(JSON.parse(content)).toMatchObject({ regions: ['fra1'], buildCommand: expect.stringContaining('--max-old-space-size=4096') })
    await prepareVercelBuildProfile(appDir)
    expect(await readFile(join(appDir, 'vercel.json'), 'utf8')).toBe(content)
  })

  it.each(['\n', '\r\n'])('upgrades the previously generated Vercel resolver idempotently (%j)', async newline => {
    await writeFile(join(appDir, 'next.config.ts'), next.replaceAll('\n', newline))
    await prepareVercelBuildProfile(appDir)
    const file = join(appDir, 'next.config.ts')
    const singleWorker = await readFile(file, 'utf8')
    const old = singleWorker.replace('      experimental: { ...nextConfig.experimental, cpus: 1 },' + newline, '')
    expect(old).not.toEqual(singleWorker)
    await writeFile(file, old)
    await prepareVercelBuildProfile(appDir)
    expect(await readFile(file, 'utf8')).toBe(singleWorker)
    await prepareVercelBuildProfile(appDir)
    expect(await readFile(file, 'utf8')).toBe(singleWorker)
  })

  it('keeps an existing Node 24 pin byte-for-byte', async () => {
    const source = '{"engines":{"node":"24.x"},"name":"store"}'
    await writeFile(join(appDir, 'package.json'), source)
    await prepareVercelBuildProfile(appDir)
    expect(await readFile(join(appDir, 'package.json'), 'utf8')).toBe(source)
  })

  it('upgrades pilot settings, preserves custom tracing and regions, and is idempotent', async () => {
    const customized = next.replace("  distDir: '.mercato/next',", "  distDir: '.mercato/next',\n  outputFileTracingIncludes: { '/*': ['./custom-assets/**'] },")
    await writeFile(join(appDir, 'next.config.ts'), customized.replaceAll('\n', '\r\n'))
    await writeFile(join(appDir, 'vercel.json'), JSON.stringify({ regions: ['fra1'], buildCommand: pilotBuild }))
    await writeFile(join(appDir, '.vercelignore'), 'sandbox-fixtures/\n!.env.production')
    await prepareVercelBuildProfile(appDir)
    const files = ['next.config.ts', 'vercel.json', '.vercelignore']
    const contents = () => Promise.all(files.map(name => readFile(join(appDir, name), 'utf8')))
    const [modified, vercel, ignore] = await contents()
    expect(modified).toContain("'./custom-assets/**'")
    expect(modified).not.toMatch(/(?<!\r)\n/)
    expect(JSON.parse(vercel).regions).toEqual(['fra1'])
    expect(ignore.indexOf('!.env.production')).toBeLessThan(ignore.lastIndexOf('**/.env.*'))
    await prepareVercelBuildProfile(appDir)
    expect(await contents()).toEqual([modified, vercel, ignore])
  })

  it.each([
    ['next.config.ts', 'export default {}'],
    ['package.json', JSON.stringify({ engines: { node: '>=26' } })],
    ['package.json', JSON.stringify({ engines: { node: '24.0.0' } })],
    ['vercel.json', JSON.stringify({ buildCommand: 'yarn bespoke' })],
    ['vercel.json', JSON.stringify({ builds: [] })],
    ['next.config.mjs', 'export default {}'],
  ])('rejects incompatible %s before modifying any files', async (name, value) => {
    await writeFile(join(appDir, name), value)
    const before = await readdir(appDir)
    await expect(prepareVercelBuildProfile(appDir)).rejects.toThrow()
    expect(await readFile(join(appDir, name), 'utf8')).toBe(value)
    expect(await readdir(appDir)).toEqual(before)
    if (name !== 'next.config.ts') expect(await readFile(join(appDir, 'next.config.ts'), 'utf8')).toBe(next)
  })

  it('rejects a linked upload configuration before changing the source', async () => {
    await symlink('next.config.ts', join(appDir, 'vercel.json'))
    await expect(prepareVercelBuildProfile(appDir)).rejects.toThrow('regular file')
    expect(await readFile(join(appDir, 'next.config.ts'), 'utf8')).toBe(next)
  })
})
