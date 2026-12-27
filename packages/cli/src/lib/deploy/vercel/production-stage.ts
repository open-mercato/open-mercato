import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

export async function fingerprintVercelSource(appDir: string): Promise<string> {
  const digest = createHash('sha256').update('open-mercato-vercel-source-v1\0')
  async function visit(directory: string) {
    for (const name of (await readdir(directory)).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) {
      const file = path.join(directory, name)
      const metadata = await lstat(file)
      if (metadata.isDirectory()) {
        await visit(file)
        continue
      }
      if (!metadata.isFile()) throw new Error('Vercel source contains a symlink or unsupported file.')
      const content = createHash('sha256')
      for await (const chunk of createReadStream(file)) content.update(chunk)
      const relative = path.relative(appDir, file).split(path.sep).join('/')
      digest.update(JSON.stringify([relative, Boolean(metadata.mode & 0o111), content.digest('hex')])).update('\n')
    }
  }
  await visit(appDir)
  return digest.digest('hex')
}

type Run = (command: string, args: string[], cwd: string, input?: string, signal?: AbortSignal) => Promise<string>
type Source = { cwd: string; orgId: string; projectId: string; previewId: string; sourceDigest: string; expectedDigest: string }
const deploymentId = z.string().regex(/^dpl_[\w-]+$/)
const receipt = z.object({
  id: deploymentId, url: z.string().regex(/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.vercel\.app$/),
  target: z.literal('production'), readyState: z.literal('READY'),
})
const deploymentReceipt = z.union([z.object({ deployment: receipt }).transform(value => value.deployment), receipt])
const candidate = z.object({
  id: deploymentId, url: z.string(), ownerId: z.string(), projectId: z.string(), target: z.literal('production'),
  readyState: z.literal('READY'), readySubstate: z.literal('STAGED'), customEnvironmentId: z.null().optional(),
  meta: z.object({ omSourceDigest: z.string(), omPreviewId: deploymentId }),
})

export async function stageProductionBuild(source: Source, run: Run): Promise<{ id: string; url: string }> {
  const { cwd, orgId, projectId, previewId, sourceDigest, expectedDigest } = source
  if (!/^team_[\w-]+$/.test(orgId) || !/^prj_[\w-]+$/.test(projectId) || !deploymentId.safeParse(previewId).success) {
    throw new Error('Production staging requires the linked Vercel project, team, and immutable Preview deployment ID.')
  }
  if (!/^[a-f0-9]{64}$/.test(sourceDigest) || sourceDigest !== expectedDigest) {
    throw new Error('Production staging requires the same source digest as the verified Preview deployment.')
  }
  let output: string
  try {
    output = await run('vercel', [
      'deploy', '--scope', orgId, '--project', projectId, '--prod', '--skip-domain', '--yes', '--json',
      '--build-env', 'OM_TYPES_VERIFIED=1', '--meta', `omSourceDigest=${sourceDigest}`, '--meta', `omPreviewId=${previewId}`,
    ], cwd, undefined, AbortSignal.timeout(30 * 60_000))
  } catch {
    throw new Error('Production staging failed or timed out. Inspect the linked project for a staged build and its build logs before retrying.')
  }
  const parse = (value: string): unknown => {
    try { return JSON.parse(value) } catch { return undefined }
  }
  const result = deploymentReceipt.safeParse(parse(output))
  if (!result.success || result.data.id === previewId) {
    throw new Error('Vercel did not return a separate ready Production deployment. Inspect the linked project before retrying.')
  }
  const { id, url } = result.data
  let details: string
  try {
    details = await run('vercel', ['api', `/v13/deployments/${id}?teamId=${orgId}`, '--scope', orgId], cwd, undefined, AbortSignal.timeout(30_000))
  } catch {
    throw new Error(`Could not verify Production deployment ${id}. Inspect its status before retrying.`)
  }
  const verified = candidate.safeParse(parse(details))
  if (!verified.success || verified.data.id !== id || `https://${verified.data.url}` !== url ||
      verified.data.ownerId !== orgId || verified.data.projectId !== projectId ||
      verified.data.meta.omSourceDigest !== sourceDigest || verified.data.meta.omPreviewId !== previewId) {
    throw new Error(`Could not confirm ${id} is a ready, staged Production build of the verified Preview sources in the linked project. Inspect its status before retrying.`)
  }
  return { id, url }
}
