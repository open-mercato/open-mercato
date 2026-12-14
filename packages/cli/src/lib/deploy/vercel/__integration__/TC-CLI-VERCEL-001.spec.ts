import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import { integrationMeta } from './TC-CLI-VERCEL-001.meta'

const exec = promisify(execFile)

test.describe('standalone Vercel preview', () => {
  test.skip(integrationMeta.requiredEnvVars.some((name) => !process.env[name]), 'Requires a disposable linked preview and its release credentials.')

  test('deploys twice to the same linked project and verifies the preview health check', async () => {
    test.setTimeout(60 * 60 * 1000)
    const cwd = process.env.OM_VERCEL_TEST_APP_ROOT!
    const linkPath = resolve(cwd, '.vercel/project.json')
    const projectLink = JSON.parse(await readFile(linkPath, 'utf8'))
    const cli = resolve(process.cwd(), 'packages/cli/bin/mercato')
    const args = [
      cli, 'deploy', 'vercel',
      '--scope', process.env.OM_VERCEL_TEST_TEAM!,
      '--project', process.env.OM_VERCEL_TEST_PROJECT!,
      '--existing-neon-endpoint', process.env.OM_VERCEL_TEST_NEON_ENDPOINT!,
      '--allow-protection-bypass',
    ]
    for (let attempt = 0; attempt < 2; attempt++) {
      const command = attempt === 0 ? args : [cli, 'deploy', 'vercel', '--allow-protection-bypass']
      const { stdout } = await exec(process.execPath, command, { cwd, env: process.env, maxBuffer: 8 * 1024 * 1024 })
      expect(stdout).toMatch(/^Vercel Preview: https:\/\/[a-z\d-]+\.vercel\.app\/?$/m)
      if (attempt === 0) {
        const deploymentUrl = stdout.match(/^Vercel Preview: (https:\/\/[a-z\d-]+\.vercel\.app\/?)$/m)![1]
        const listArgs = ['api', `/v6/deployments?projectId=${projectLink.projectId}&teamId=${projectLink.orgId}&limit=1`, '--scope', process.env.OM_VERCEL_TEST_TEAM!]
        const latestDeploymentId = async () => {
          const response = await exec('vercel', listArgs, { cwd })
          const { deployments } = JSON.parse(response.stdout)
          expect(`https://${deployments[0].url}`).toBe(new URL(deploymentUrl).origin)
          return deployments[0].uid
        }
        const before = await latestDeploymentId()
        const verified = await exec(process.execPath, [cli, 'deploy', 'vercel', '--verify', deploymentUrl, '--allow-protection-bypass'], {
          cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: '1', VERCEL_TOKEN: process.env.VERCEL_TOKEN },
        })
        expect(verified.stdout).toContain(deploymentUrl)
        expect(await latestDeploymentId()).toBe(before)
      }
      const confirmed = JSON.parse(await readFile(resolve(cwd, '.vercel/mercato-preview.json'), 'utf8'))
      expect(confirmed.endpointId).toBe(process.env.OM_VERCEL_TEST_NEON_ENDPOINT)
      expect(JSON.parse(await readFile(linkPath, 'utf8'))).toMatchObject({
        projectId: projectLink.projectId,
        orgId: projectLink.orgId,
      })
    }
  })
})
