import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectHealthyPreview, run, saveLink, stageSource, type ProjectLink } from './live'
import { verifyDeploymentHealth } from './health'
import { checkVercelProductionReadiness } from './production-config'
import { ensureVercelProductionDatabase } from './production-database'
import { assertManagedProductionKeys, prepareVercelProductionRelease } from './production-release'
import { promoteStagedProduction, readActiveProduction } from './production-route'
import { stageProductionBuild } from './production-stage'

export async function promoteVercelPreview(
  cwd: string, link: ProjectLink, source: string, allowProtectionBypass: boolean,
  dependencies = { assertManagedProductionKeys, ensureVercelProductionDatabase, prepareVercelProductionRelease, inspectHealthyPreview, checkVercelProductionReadiness, readActiveProduction, stageSource, stageProductionBuild, verifyDeploymentHealth, promoteStagedProduction, run, fetch: globalThis.fetch },
  withWorker = false,
  options: { prepareProduction?: boolean; requestAdminEmail?: () => Promise<string>; approveProtectionBypass?: (url: URL) => Promise<boolean> } = {},
) {
  const context = { cwd, ...link }
  const previous = await dependencies.readActiveProduction(context, dependencies.run)
  const preview = await dependencies.inspectHealthyPreview(cwd, link, source, allowProtectionBypass, dependencies, options.approveProtectionBypass)
  const expectedDigest = preview.meta?.omSourceDigest
  const previewEndpoint = preview.meta?.omPreviewEndpoint
  if (!expectedDigest || !/^[a-f0-9]{64}$/.test(expectedDigest) || !previewEndpoint) {
    throw new Error('This Preview lacks the source fingerprint or database endpoint required for promotion. Deploy a new Preview with this CLI first.')
  }
  const scratch = await mkdtemp(join(tmpdir(), 'mercato-production-'))
  try {
    const sourceDigest = await dependencies.stageSource(cwd, scratch, join(scratch, 'app'), expectedDigest, withWorker)
    if (sourceDigest !== expectedDigest) throw new Error('Local standalone source differs from the verified Preview. Restore the matching revision before promotion.')
    let releaseEndpoint: string | undefined
    if (options.prepareProduction) {
      console.log('Preparing an isolated Production database for the verified source…')
      const database = await dependencies.ensureVercelProductionDatabase(context, previewEndpoint, dependencies.run, join(scratch, 'upload'))
      releaseEndpoint = database.expectedNeonEndpointId
      await dependencies.prepareVercelProductionRelease({
        ...context, app: join(scratch, 'app'), ...database, requestAdminEmail: options.requestAdminEmail, withWorker,
      }, dependencies.run)
    }
    console.log(`Checking Production database readiness for Preview ${preview.id}…`)
    const bindings = await dependencies.checkVercelProductionReadiness(context, dependencies.run, withWorker)
    if (previewEndpoint !== bindings.previewEndpoint) throw new Error('The Preview database binding has changed since this release was built.')
    if (releaseEndpoint && bindings.productionEndpoint !== releaseEndpoint) throw new Error('Production database bindings changed after the database release.')
    const releaseKeys = options.prepareProduction ? await dependencies.assertManagedProductionKeys(context, dependencies.run) : undefined
    const upload = join(scratch, 'upload')
    await saveLink(upload, link)
    console.log(`Staging the Production build. Current Production deployment: ${previous.id}`)
    const staged = await dependencies.stageProductionBuild({ ...context, cwd: upload, previewId: preview.id, sourceDigest, expectedDigest }, dependencies.run)
    console.log(`Checking staged Production deployment ${staged.url} before switching traffic…`)
    await dependencies.verifyDeploymentHealth({ cwd: upload, scope: link.orgId, url: new URL(staged.url), allowProtectionBypass, ...(options.approveProtectionBypass && { approveProtectionBypass: options.approveProtectionBypass }) }, dependencies)
    const currentBindings = await dependencies.checkVercelProductionReadiness(context, dependencies.run, withWorker)
    if (currentBindings.previewEndpoint !== bindings.previewEndpoint || currentBindings.productionEndpoint !== bindings.productionEndpoint) {
      throw new Error('Database bindings changed during the Production build. Check the staged release before retrying.')
    }
    if (withWorker && (!bindings.workerBindingFingerprint || bindings.workerBindingFingerprint !== currentBindings.workerBindingFingerprint)) {
      throw new Error('Worker bindings changed during the Production build. Check the staged release before retrying.')
    }
    if (releaseKeys && await dependencies.assertManagedProductionKeys(context, dependencies.run) !== releaseKeys) {
      throw new Error('Production release keys changed during the staged build. Verify the project configuration before retrying.')
    }
    const productionUrl = await dependencies.promoteStagedProduction(context, previous, staged, dependencies.run)
    return { previous, staged, productionUrl }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
