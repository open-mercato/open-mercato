import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import type { ProjectLink } from './live'

const help = `Usage: mercato deploy vercel [--dry-run | --verify <deployment-url> | --promote <preview-url>] [--scope <team>] [--project <name>] [--environment <preview|production>]

Deploy a standalone app to Vercel. Preview is the default. Production deploys a Preview of the current app, prepares its independent Production database and promotes the verified build.
  --bootstrap-empty-project      Approve the static 404 for an empty project selected with --scope and --project.
  --with-worker                  Include the BullMQ worker image. Repeat on promotion to run one paid Production daemon.
  --dry-run                      Inspect the plan without contacting Vercel or changing files.
  --verify <deployment-url>      Check an existing immutable Preview URL from its linked app.
  --promote <preview-url>        Stage and promote a matching release using Production configuration.
                                 Add --environment production to provision and release the Production database.
  --check-production-isolation   Authorize checking both database bindings before a Preview release.
  --scope <team>                 Vercel team slug or ID. Prompted for unlinked apps in a terminal.
  --project <name>               Vercel project name or ID. Prompted for unlinked apps in a terminal.
  --environment, --env <target>  Deployment target (preview or production).
  --existing-neon-endpoint <id>  Confirm the ep-... endpoint of an existing preview database.
  --allow-protection-bypass      Allow Vercel CLI to create or use its automation bypass for health verification.
  -h, --help                     Show this help.`

const productionReleasePlan = [
  '  Production database: provision or reuse dedicated Neon bindings and verify isolation from Preview.',
  '  Production release: initialize or migrate the database under its release lock using Production credentials.',
]

const manifestSchema = z.object({
  name: z.string().min(1),
  dependencies: z.record(z.string(), z.string()),
  scripts: z.object({ build: z.string().min(1), generate: z.string().min(1) }),
})

const linkSchema = z.object({
  orgId: z.string().min(1),
  projectId: z.string().min(1),
  projectName: z.string().min(1).optional(),
})

async function readJsonFile(path: string): Promise<unknown> {
  const content = await readFile(path, 'utf8')
  try {
    return JSON.parse(content)
  } catch {
    throw new Error(`Invalid JSON in ${path}.`)
  }
}

async function readProjectLink(cwd: string) {
  try {
    const link = linkSchema.safeParse(await readJsonFile(join(cwd, '.vercel', 'project.json')))
    if (!link.success) throw new Error('Invalid .vercel/project.json. Expected a projectId and orgId.')
    return link.data
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function ask(question: string) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try { return (await prompt.question(question)).trim() } finally { prompt.close() }
}

async function confirm(question: string) {
  return /^(?:y|yes)$/i.test(await ask(question + ' [y/N] '))
}

export async function selectVercelTeam(teams: string[], question: (message: string) => Promise<string>) {
  const choices = teams.map((slug, index) => `${index + 1}. ${slug}`).join('\n')
  const answer = await question((choices ? choices + '\n' : '') + 'Vercel team number, slug or ID: ')
  if (/^\d+$/.test(answer) && teams[Number(answer) - 1]) return teams[Number(answer) - 1]
  return answer
}

function parseOptions(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        help: { type: 'boolean', short: 'h' },
        'dry-run': { type: 'boolean' },
        'bootstrap-empty-project': { type: 'boolean' },
        'with-worker': { type: 'boolean' },
        verify: { type: 'string' },
        promote: { type: 'string' },
        'check-production-isolation': { type: 'boolean' },
        scope: { type: 'string' },
        project: { type: 'string' },
        'existing-neon-endpoint': { type: 'string' },
        'allow-protection-bypass': { type: 'boolean' },
        environment: { type: 'string' },
        env: { type: 'string' },
      },
    }).values
  } catch {
    throw new Error('Invalid Vercel deploy arguments. Run mercato deploy vercel --help for supported options.')
  }
}

export async function runVercelDeploy(args: string[], cwd = process.cwd()): Promise<void> {
  const options = parseOptions(args)
  if (options.help) {
    console.log(help)
    return
  }
  const environment = options.environment ?? options.env ?? 'preview'
  if (!['preview', 'production'].includes(environment) || (options.environment !== undefined && options.env !== undefined && options.environment !== options.env)) {
    throw new Error('Select one Vercel environment: preview or production.')
  }
  const prepareProduction = environment === 'production'
  if ([options.project, options.scope].some((value) => value !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value))) {
    throw new Error('Use a Vercel project name or ID and a team slug or ID.')
  }

  if (options.promote !== undefined && (options['bootstrap-empty-project'] || options.verify !== undefined || options.scope || options.project || options['existing-neon-endpoint'] !== undefined || options['check-production-isolation'] || (!prepareProduction && (options.environment || options.env)))) {
    throw new Error('--promote accepts a linked Preview URL, --environment production, --with-worker, --dry-run and --allow-protection-bypass.')
  }
  if (options.verify !== undefined && (prepareProduction || options['bootstrap-empty-project'] || options['with-worker'] || options['check-production-isolation'] || options['dry-run'] || options['existing-neon-endpoint'] !== undefined || options.scope || options.project)) {
    throw new Error('--verify uses the local project link and checks Preview deployments. Omit --environment production, --with-worker, --dry-run, --existing-neon-endpoint, --scope and --project.')
  }

  if (options['bootstrap-empty-project'] && (!options.scope || !options.project)) {
    throw new Error('--bootstrap-empty-project requires an explicit --scope and --project.')
  }

  const manifest = manifestSchema.safeParse(await readJsonFile(join(cwd, 'package.json')))
  if (!manifest.success || !manifest.data.dependencies.next || !manifest.data.dependencies['@open-mercato/core']
    || manifest.data.dependencies['@open-mercato/core'].startsWith('workspace:')) {
    throw new Error('Run this command from a standalone Open Mercato Next.js app with build and generate scripts.')
  }
  const link = await readProjectLink(cwd)
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const allowProtectionBypass = options['allow-protection-bypass'] === true
  let projectBypassApproved = allowProtectionBypass
  const approveProtectionBypass = async (url: URL) => {
    if (!projectBypassApproved) {
      projectBypassApproved = await confirm(`Allow Vercel CLI to use or create a persistent automation bypass for this project's health checks, starting with ${url.hostname}?`)
    }
    return projectBypassApproved
  }
  const promote = async (target: ProjectLink, source: string) => {
    const { promoteVercelPreview } = await import('./production')
    const { previous, staged, productionUrl } = await promoteVercelPreview(cwd, target, source, allowProtectionBypass, undefined, options['with-worker'] === true, {
      prepareProduction,
      ...(interactive && prepareProduction ? {
        requestAdminEmail: () => ask('Email for the first Production administrator: '),
        approveProtectionBypass,
      } : {}),
    })
    console.log([
      productionUrl ? `Vercel Production: ${productionUrl}` : 'Production promoted. Find the project URL in Vercel Project Settings → Domains.',
      `Immutable deployment: ${staged.url}`,
      `Previous Production deployment: ${previous.id}`,
    ].join('\n'))
  }
  if (options.promote !== undefined) {
    if (!link) throw new Error('--promote requires a linked standalone app with .vercel/project.json.')
    const { previewUrl } = await import('./live')
    const source = previewUrl(options.promote).origin
    if (options['dry-run']) {
      console.log([
        `Production promotion plan for ${link.orgId}/${link.projectId}`,
        `Verify immutable Preview ${source} and match its recorded source fingerprint.`,
        ...(prepareProduction ? productionReleasePlan : []),
        'Check the current rollback target, independent database branches and applied Production migration journals.',
        'Build with Production configuration and automatic domain assignment disabled.',
        'Verify the staged app and switch traffic only after its health check passes.',
        ...(options['with-worker'] ? ['Promotion starts one billable BullMQ worker daemon in iad1 using Production Redis.'] : []),
      ].join('\n'))
      return
    }
    await promote(link, source)
    return
  }
  if (options.verify !== undefined) {
    if (!link) throw new Error('--verify requires a linked standalone app with .vercel/project.json.')
    const { verifyLinkedVercelPreview } = await import('./live')
    const url = await verifyLinkedVercelPreview(cwd, link, options.verify, options['allow-protection-bypass'] === true)
    console.log(`Vercel Preview: ${url}`)
    return
  }
  if (link && options.scope?.startsWith('team_') && options.scope !== link.orgId) {
    throw new Error('The requested team ID differs from the local .vercel/project.json link.')
  }
  if (link && options.project && (link.projectName || options.project.startsWith('prj_'))
    && options.project !== link.projectId && options.project !== link.projectName) {
    throw new Error('The requested project differs from the local .vercel/project.json link.')
  }

  const expectedNeonEndpointId = options['existing-neon-endpoint']
  if (expectedNeonEndpointId !== undefined && !/^ep-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(expectedNeonEndpointId)) {
    throw new Error('Expected a Neon endpoint ID starting with ep-.')
  }

  if (!options['dry-run']) {
    let scope = options.scope ?? link?.orgId
    let project = options.project ?? link?.projectName ?? link?.projectId
    if (interactive && (!scope || !project)) {
      if (!scope) {
        const { run } = await import('./live')
        const rawTeams = await run('vercel', ['teams', 'list', '--json', '--limit', '100'], cwd, undefined, AbortSignal.timeout(30_000))
        const teams = z.object({ teams: z.array(z.object({ slug: z.string().min(1) })) }).parse(JSON.parse(rawTeams)).teams
        scope = await selectVercelTeam(teams.map(team => team.slug), ask)
      }
      if (!project) {
        const name = manifest.data.name.replace(/^@[^/]+\//, '').toLowerCase()
        const defaultName = /^[a-z0-9][a-z0-9-]{0,99}$/.test(name) ? name : undefined
        project = (await ask(`Vercel project name or ID${defaultName ? ' [' + defaultName + ']' : ''}: `)) || defaultName
      }
    }
    if (!scope || !project) throw new Error('Provide --scope and --project for an unlinked Vercel app.')
    const { runVercelPreview } = await import('./live')
    const result = await runVercelPreview({
      cwd, scope, project, link, expectedNeonEndpointId,
      ...(interactive ? {
        requestAdminEmail: () => ask('Email for the first Preview administrator: '),
        approveProtectionBypass,
      } : {}),
      ...(options['bootstrap-empty-project'] ? { approveFirstProduction: async () => true } : interactive ? {
        approveFirstProduction: (target: {orgId: string; projectId: string; projectName?: string}) =>
          confirm(`Publish an empty static 404 as the first Production deployment for ${target.orgId}/${target.projectName ?? target.projectId}? The app will deploy to Preview first.`),
      } : {}),
      ...(options['with-worker'] ? { withWorker: true } : {}),
      ...(prepareProduction || options['check-production-isolation'] ? { checkProductionIsolation: true } : {}),
      allowProtectionBypass,
    })
    console.log(`Vercel Preview: ${result.url}`)
    if (prepareProduction) {
      const { url, ...target } = result
      await promote(target, url)
    }
    return
  }

  const scopeNote = link && options.scope && options.scope !== link.orgId ? ' (team slug unverified offline)' : ''
  const projectNote = link && options.project && !link.projectName && options.project !== link.projectId
    ? ' (project name unverified offline)' : ''

  console.log([
    'Vercel deployment plan (dry run)',
    `  Environment: ${environment}`,
    `  Scope: ${options.scope ?? link?.orgId ?? '(select a Vercel team when linking)'}${scopeNote}`,
    `  Project: ${options.project ?? link?.projectName ?? link?.projectId ?? manifest.data.name}${projectNote}`,
    `  Local link: ${link ? `${link.orgId}/${link.projectId}` : 'unlinked'}`,
    '  Project prerequisite: a prior Vercel deployment. For an empty project, approve the empty static placeholder in the terminal or supply --bootstrap-empty-project with an explicit target.',
    '  Web runtime: Next.js on Node.js 24',
    '  Validation: generate modules and run yarn typecheck on the exact revision submitted for the hosted build.',
    '  Build: yarn build with Next.js output in .mercato/next. Verify PDF.js runtime assets are included in function traces.',
    '  Release: initialize or migrate the preview database once under an environment lock using a direct connection.',
    '  Web database: use a pooled connection to the same preview database.',
    '  Services: configure PostgreSQL, shared cache, object storage and a worker for background jobs.',
    ...(prepareProduction ? [
      ...productionReleasePlan,
      '  Cutover: verify the staged Production build and switch the project domain after its health check passes.',
    ] : []),
    ...(options['with-worker'] ? [prepareProduction
      ? '  Worker: starts one billable BullMQ worker daemon in iad1 using Production Redis.'
      : '  Worker: stage the standalone BullMQ worker image. Vercel runs daemons only in Production. Repeat --with-worker on promotion to start one billable worker in iad1.'] : []),
  ].join('\n'))
}
