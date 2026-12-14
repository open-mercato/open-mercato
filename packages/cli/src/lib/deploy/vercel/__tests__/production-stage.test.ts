import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fingerprintVercelSource, stageProductionBuild } from '../production-stage'

const digest = '3'.repeat(64)
const source = { cwd: '/linked', orgId: 'team_one', projectId: 'prj_one', previewId: 'dpl_preview', sourceDigest: digest, expectedDigest: digest }
const receipt = { id: 'dpl_prod', url: 'https://store-123.vercel.app', target: 'production', readyState: 'READY' }
const details = {
  ...receipt, url: 'store-123.vercel.app', ownerId: source.orgId, projectId: source.projectId, readySubstate: 'STAGED',
  meta: { omSourceDigest: digest, omPreviewId: source.previewId },
}

it('fingerprints canonical paths, executable bits and contents independent of directory and insertion order', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'om-source-'))
  try {
    for (const [dir, names] of [['one', ['a', 'b']], ['two', ['b', 'a']]] as const) {
      await mkdir(path.join(temp, dir))
      for (const name of names) await writeFile(path.join(temp, dir, name), name)
    }
    const second = path.join(temp, 'two')
    const expected = await fingerprintVercelSource(path.join(temp, 'one'))
    expect(await fingerprintVercelSource(second)).toBe(expected)
    const file = path.join(second, 'a')
    await chmod(file, 0o755)
    expect(await fingerprintVercelSource(second)).not.toBe(expected)
    await chmod(file, 0o644)
    await writeFile(file, 'changed')
    expect(await fingerprintVercelSource(second)).not.toBe(expected)
    await writeFile(file, 'a')
    await rename(file, path.join(second, 'c'))
    expect(await fingerprintVercelSource(second)).not.toBe(expected)
    await symlink(path.join(temp, 'one'), path.join(second, 'external'))
    await expect(fingerprintVercelSource(second)).rejects.toThrow('symlink')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

it('rejects mismatched or unavailable Preview proof before starting the deployment', async () => {
  const run = jest.fn()
  await expect(stageProductionBuild({ ...source, expectedDigest: '' }, run)).rejects.toThrow('same source digest')
  await expect(stageProductionBuild({ ...source, previewId: 'alias.vercel.app' }, run)).rejects.toThrow('immutable Preview')
  expect(run).not.toHaveBeenCalled()
})

it('builds a separate Production deployment and verifies its staged state and immutable identity', async () => {
  const run = jest.fn().mockResolvedValueOnce(JSON.stringify({ deployment: receipt })).mockResolvedValueOnce(JSON.stringify(details))
  await expect(stageProductionBuild(source, run)).resolves.toEqual({ id: receipt.id, url: receipt.url })
  expect(run.mock.calls[0]).toEqual(['vercel', [
    'deploy', '--scope', source.orgId, '--project', source.projectId, '--prod', '--skip-domain', '--yes', '--json',
    '--build-env', 'OM_TYPES_VERIFIED=1', '--meta', `omSourceDigest=${digest}`, '--meta', `omPreviewId=${source.previewId}`,
  ], source.cwd, undefined, expect.any(AbortSignal)])
  expect(run.mock.calls[1]).toEqual(['vercel', ['api', '/v13/deployments/dpl_prod?teamId=team_one', '--scope', source.orgId], source.cwd, undefined, expect.any(AbortSignal)])
})

it.each([
  { readySubstate: 'PROMOTED' }, { readySubstate: 'ROLLING' }, { readySubstate: undefined },
  { readyState: 'BUILDING' }, { target: 'preview' }, { id: 'dpl_other' }, { ownerId: 'team_other' },
  { projectId: 'prj_other' }, { url: 'example.com' }, { customEnvironmentId: 'env_other' },
  { meta: { ...details.meta, omSourceDigest: '4'.repeat(64) } }, { meta: { ...details.meta, omPreviewId: 'dpl_other' } },
])('fails closed on unexpected deployment metadata %j', async (override) => {
  const run = jest.fn().mockResolvedValueOnce(JSON.stringify({ deployment: receipt })).mockResolvedValueOnce(JSON.stringify({ ...details, ...override }))
  await expect(stageProductionBuild(source, run)).rejects.toThrow('Could not confirm dpl_prod')
})

it.each(['invalid', '{}', JSON.stringify({ deployment: { ...receipt, id: source.previewId } })])('rejects an ambiguous CLI receipt', async (output) => {
  const run = jest.fn().mockResolvedValueOnce(output)
  await expect(stageProductionBuild(source, run)).rejects.toThrow('separate ready Production')
  expect(run).toHaveBeenCalledTimes(1)
})
