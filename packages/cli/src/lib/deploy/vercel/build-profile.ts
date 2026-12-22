import { createHash } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { subset, validRange } from 'semver'
import { z } from 'zod'

const hostedBuild = 'corepack yarn generate && NODE_OPTIONS=--max-old-space-size=5120 corepack yarn next build'
const verifiedCiBuild = 'corepack yarn generate && OM_SKIP_NEXT_BUILD_TYPECHECK="$OM_TYPES_VERIFIED" NODE_OPTIONS=--max-old-space-size=4096 corepack yarn next build'
const pilotBuild = hostedBuild.replace('NODE_OPTIONS=', 'OM_TYPES_VERIFIED=1 NODE_OPTIONS=')
const resolverStart = 'export default function resolveNextConfig(phase: string): typeof nextConfig {'
const productionReturn = '  if (phase !== PHASE_DEVELOPMENT_SERVER) return nextConfig'
const hostedNextConfig = `  if (process.env.VERCEL === '1' && phase !== PHASE_DEVELOPMENT_SERVER) {
    if (nextConfig.distDir !== '.mercato/next') throw new Error('Vercel requires .mercato/next as distDir.')
    return {
      ...nextConfig,
      typescript: { ...nextConfig.typescript, ignoreBuildErrors: process.env.OM_TYPES_VERIFIED === '1' },
      outputFileTracingIncludes: {
        ...nextConfig.outputFileTracingIncludes,
        '/*': [...new Set([
          ...(nextConfig.outputFileTracingIncludes?.['/*'] ?? []),
          './node_modules/pdfjs-dist/package.json',
          './node_modules/pdfjs-dist/legacy/build/*.mjs',
          './node_modules/pdfjs-dist/cmaps/**/*',
          './node_modules/pdfjs-dist/standard_fonts/**/*',
          './node_modules/pdfjs-dist/wasm/**/*',
        ])],
      },
    }
  }`

function withNextProfile(source: string): string {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const resolver = (...lines: string[]) => [resolverStart, ...lines, productionReturn, ''].join('\n').replaceAll('\n', newline)
  const legacyResolver = resolver(hostedNextConfig)
  const upgraded = resolver(hostedNextConfig.replace('      ...nextConfig,',
    '      ...nextConfig,\n      experimental: { ...nextConfig.experimental, cpus: 1 },'))
  if (!/^\s*distDir:\s*['"]\.mercato\/next['"],?\s*$/m.test(source)) {
    throw new Error('The Vercel profile requires .mercato/next as the Next.js distDir. Review next.config.ts.')
  }
  if (source.includes(upgraded)) return source
  if (source.includes(legacyResolver)) return source.replace(legacyResolver, upgraded)
  const original = resolver()
  if (!source.includes(original)) {
    throw new Error('This custom next.config.ts does not use the supported standalone config resolver. Merge the Vercel settings into the staged config resolver before deploying.')
  }
  return source.replace(original, upgraded)
}

function supportsCiBuildProfile(nextConfig: string): boolean {
  const lines = new Set(nextConfig.split(/\r?\n/).map(line => line.trim()))
  return [
    "const isCiGateBuild = process.env.OM_SKIP_NEXT_BUILD_TYPECHECK === '1'",
    'typescript: { ignoreBuildErrors: isCiGateBuild },',
    '...(isCiGateBuild ? { turbopackFileSystemCacheForBuild: false } : {}),',
  ].every(line => lines.has(line))
}

const neonRegion = z.enum(['cle1', 'iad1', 'pdx1', 'fra1', 'lhr1', 'syd1', 'sin1', 'gru1'])
const neonPlacement = z.object({ regions: z.tuple([neonRegion]) })

export async function readNeonProvisioningRegion(upload: string): Promise<string> {
  const placement = neonPlacement.safeParse(JSON.parse(await readFile(join(upload, 'vercel.json'), 'utf8')))
  if (!placement.success) {
    throw new Error(`Creating a Neon database requires one supported region in vercel.json. Set regions to a single value from: ${neonRegion.options.join(', ')}.`)
  }
  return placement.data.regions[0]
}

const workerDockerfile = 'Dockerfile.mercato-worker'
const workerRecipe = `FROM node:24-alpine AS build
WORKDIR /app
RUN apk add --no-cache ca-certificates openssl python3 make g++ && corepack enable
COPY . .
RUN yarn install --immutable
ARG OM_ENABLE_ENTERPRISE_MODULES
ARG OM_ENABLE_ENTERPRISE_MODULES_BACKUPS
RUN yarn generate

FROM node:24-alpine
RUN apk add --no-cache ca-certificates openssl
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app /app
USER node
CMD ["node", "node_modules/@open-mercato/cli/bin/mercato", "queue", "worker", "--all"]
`

function withVercelSettings(source: string | null, useCiProfile: boolean, withWorker: boolean): string {
  const config: unknown = source === null ? {} : JSON.parse(source)
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected an object in vercel.json.')
  const record = config as Record<string, unknown>
  if ('builds' in record) throw new Error('Legacy builds in vercel.json override the Next.js build profile.')
  let updated = false
  if (withWorker) {
    if ('daemons' in record) throw new Error('The managed worker profile conflicts with existing daemons in vercel.json.')
    record.daemons = { worker: { root: '.', entrypoint: workerDockerfile, instances: { iad1: 1 } } }
    updated = true
  }
  if (!('regions' in record)) {
    record.regions = ['iad1']
    updated = true
  }
  const buildCommand = useCiProfile ? verifiedCiBuild : hostedBuild
  const settings = { framework: 'nextjs', installCommand: 'corepack yarn install --immutable', buildCommand, outputDirectory: '.mercato/next' }
  for (const [name, value] of Object.entries(settings)) {
    if (record[name] === value) continue
    if (name in record && !(name === 'buildCommand' && (record[name] === pilotBuild || record[name] === hostedBuild))) {
      throw new Error(`The Vercel profile conflicts with the configured ${name} in vercel.json. Expected: ${value}`)
    }
    record[name] = value
    updated = true
  }
  return updated || source === null ? JSON.stringify(record, null, 2) + '\n' : source
}

function withNodeRuntime(source: string): string {
  const manifest: unknown = JSON.parse(source)
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Expected an object in package.json.')
  const record = manifest as Record<string, unknown>
  const engines = record.engines === undefined ? {} : record.engines
  if (!engines || typeof engines !== 'object' || Array.isArray(engines)) throw new Error('Expected an engines object in package.json.')
  const nodeRange = 'node' in engines ? engines.node : undefined
  if (nodeRange === '24.x') return source
  if (nodeRange !== undefined && (typeof nodeRange !== 'string' || !validRange(nodeRange) || !subset('24.x', nodeRange))) {
    throw new Error('The Vercel profile requires an engines.node range that permits Node 24.x.')
  }
  record.engines = { ...engines, node: '24.x' }
  return JSON.stringify(record, null, 2) + '\n'
}

const ignores = [
  '.git', '.vercel', '.mercato', '.next', 'node_modules', '.yarn/cache', '.yarn/unplugged', '.yarn/install-state.gz',
  '*.tsbuildinfo', '*.log', '/storage/', '/data/', '*.pem', '*.key', '.env', '.env.*', '**/.env', '**/.env.*',
]

function withUploadIgnores(source: string): string {
  const suffix = ignores.join('\n') + '\n'
  if (source.endsWith(suffix)) return source
  return source + (source && !source.endsWith('\n') ? '\n' : '') + suffix
}

async function readOptionalFile(path: string): Promise<string | null> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!stat) return null
  if (!stat.isFile()) throw new Error(`The Vercel profile requires a regular file at ${path}.`)
  return readFile(path, 'utf8')
}

// Only rewrite shipped standalone pages. Custom pages own their bootstrap order.
const standaloneAuthPages = {
  'src/app/page.tsx': ['c0a34e457a49748de6171a113383280e424992bbb8f70f97848a12762d23da26'],
  'src/app/(backend)/backend/layout.tsx': [
    'c7ee22555f6a72696d74140c9baeb998fe10af79eeb93e0fd92ddcb509900857',
    'efa4a7fcfd683a32fa7b5a3d97e7996053b240a3547b489544a2d10d5079e2c0',
  ],
  'src/app/(backend)/backend/page.tsx': [
    '1e04283b2b8162b04cb75cad433d848c0936bbca9eb869dadb3a52ec83d096d0',
    '00152581140a277804acff24284eea16490c873fe8100151965ccdf724914ff6',
  ],
}

async function prepareStandaloneAuthPages(appDir: string): Promise<void> {
  for (const [name, knownSources] of Object.entries(standaloneAuthPages)) {
    const file = join(appDir, name)
    const source = await readOptionalFile(file)
    if (source === null) continue
    const normalized = source.replaceAll('\r\n', '\n')
    if (!knownSources.includes(createHash('sha256').update(normalized).digest('hex'))) continue
    const page = name === 'src/app/page.tsx'
      ? normalized.replace('  const auth = await getAuthFromCookies()', [
        "  if ((await cookies()).has('auth_token')) {",
        "    const { bootstrap } = await import('@/bootstrap-api')",
        '    bootstrap()',
        '  }',
        '  const auth = await getAuthFromCookies()',
      ].join('\n'))
      : "import { bootstrap } from '@/bootstrap'\n" + normalized.replace('  const auth = await ', '  bootstrap()\n  const auth = await ')
    await writeFile(file, source.includes('\r\n') ? page.replaceAll('\n', '\r\n') : page)
  }
}

/** Configure the upload source before generation and exact-source verification. */
export async function prepareVercelBuildProfile(appDir: string, withWorker = false): Promise<void> {
  for (const name of ['vercel.ts', 'vercel.toml', 'next.config.js', 'next.config.mjs', 'next.config.mts', 'next.config.cjs']) {
    if (await readOptionalFile(join(appDir, name)) !== null) {
      throw new Error(`The standalone Vercel profile cannot combine ${name} with next.config.ts and vercel.json.`)
    }
  }
  const names = ['next.config.ts', 'vercel.json', '.vercelignore', 'package.json']
  const [next, vercel, ignore, manifest] = await Promise.all(names.map(name => readOptionalFile(join(appDir, name))))
  if (next === null) throw new Error('The standalone Vercel profile requires next.config.ts.')
  if (manifest === null) throw new Error('The standalone Vercel profile requires package.json.')
  const original: (string | null)[] = [next, vercel, ignore, manifest]
  const useCiProfile = supportsCiBuildProfile(next)
  const updated = [withNextProfile(next), withVercelSettings(vercel, useCiProfile, withWorker), withUploadIgnores(ignore ?? ''), withNodeRuntime(manifest)]
  if (withWorker) {
    const managed = [workerDockerfile, workerDockerfile + '.dockerignore']
    for (const name of managed) {
      if (await readOptionalFile(join(appDir, name)) !== null) throw new Error(`The standalone Vercel worker profile reserves ${name}. Rename the existing file before deploying.`)
    }
    const dockerIgnore = await readOptionalFile(join(appDir, '.dockerignore'))
    const privateBuildFiles = ['.vercel', '.git', 'node_modules', '.mercato', '**/.env', '**/.env.*']
    names.push(...managed)
    original.push(null, null)
    updated.push(workerRecipe, [dockerIgnore ?? '', ...privateBuildFiles, ''].join('\n'))
    updated[2] += managed.map(name => '!' + name + '\n').join('')
  }
  for (const [index, name] of names.entries()) {
    if (original[index] !== updated[index]) await writeFile(join(appDir, name), updated[index], { flag: original[index] === null ? 'wx' : 'w' })
  }
  await prepareStandaloneAuthPages(appDir)
}
