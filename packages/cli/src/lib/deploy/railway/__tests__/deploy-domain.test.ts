import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRailwayGraphqlClient } from '../graphql-client'
import { runRailwayDeploy } from '../index'
import { railwayOperations } from '../operations'
import type { RailwayGraphqlClient, RailwayGraphqlOperation } from '../types'

jest.mock('../graphql-client', () => ({
  ...jest.requireActual<typeof import('../graphql-client')>('../graphql-client'),
  createRailwayGraphqlClient: jest.fn(),
}))

describe('Railway deployment domain propagation', () => {
  it.each(['http://localhost:3000', undefined])(
    'starts the final worker with the public domain when the local APP_URL is %s',
    async (localAppUrl) => {
      const cwd = mkdtempSync(join(tmpdir(), 'mercato-railway-domain-'))
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
      const publicAppUrl = 'https://shop.up.railway.app'
      const deploymentVersions = new Map<string, number>()
      const request = jest.fn(async (
        operation: RailwayGraphqlOperation,
        variables: Record<string, unknown> = {},
      ): Promise<unknown> => {
        switch (operation.name) {
          case railwayOperations.me.name:
            return { me: { id: 'user-1', workspaces: [{ id: 'workspace-1', name: 'Test' }] } }
          case railwayOperations.project.name:
            return { project: { id: 'project-1', name: 'my-shop', workspaceId: 'workspace-1' } }
          case railwayOperations.environment.name:
            return { environment: { id: 'environment-1' } }
          case railwayOperations.service.name:
            return { service: { id: variables.id, projectId: 'project-1' } }
          case railwayOperations.serviceConnect.name:
          case railwayOperations.serviceInstanceUpdate.name:
          case railwayOperations.variableUpsert.name:
            return {}
          case railwayOperations.variables.name:
            return { variables: {} }
          case railwayOperations.deployments.name: {
            const serviceId = String(variables.serviceId)
            const version = deploymentVersions.get(serviceId) ?? 0
            return {
              deployments: { edges: [{ node: { id: `${serviceId}-deploy-${version}`, status: 'SUCCESS' } }] },
            }
          }
          case railwayOperations.deploy.name: {
            const serviceId = String(variables.serviceId)
            deploymentVersions.set(serviceId, (deploymentVersions.get(serviceId) ?? 0) + 1)
            return {}
          }
          case railwayOperations.deployment.name:
            return { deployment: { id: variables.id, status: 'SUCCESS' } }
          case railwayOperations.domains.name:
            return { domains: { serviceDomains: [{ id: 'domain-1', domain: 'shop.up.railway.app' }] } }
          default:
            throw new Error(`[internal] Unexpected Railway operation: ${operation.name}`)
        }
      })
      const client: RailwayGraphqlClient = {
        request: async <T>(operation: RailwayGraphqlOperation, variables?: Record<string, unknown>): Promise<T> => (
          await request(operation, variables) as T
        ),
      }
      jest.mocked(createRailwayGraphqlClient).mockReturnValue(client)

      try {
        mkdirSync(join(cwd, '.mercato'), { recursive: true })
        writeFileSync(join(cwd, 'package.json'), JSON.stringify({
          name: 'my-shop',
          dependencies: { '@open-mercato/core': '0.12.0' },
        }))
        writeFileSync(join(cwd, '.env'), [
          ...(localAppUrl ? [`APP_URL=${localAppUrl}`] : []),
          'AUTH_SECRET=app-only-auth-secret',
          'JWT_SECRET=app-only-jwt-secret',
          'AUTH_TOKEN_SECRET=shared-token-hash-secret',
          'GITHUB_TOKEN=local-only-token',
          'NEXT_PUBLIC_APP_URL=http://localhost:3000',
        ].join('\n'))
        writeFileSync(join(cwd, '.mercato', 'railway.json'), JSON.stringify({
          schemaVersion: 1,
          provider: 'railway',
          projectId: 'project-1',
          workspaceId: 'workspace-1',
          projectName: 'my-shop',
          environments: {
            production: {
              environmentId: 'environment-1',
              postgresServiceId: 'postgres-1',
              redisServiceId: 'redis-1',
              appServiceId: 'app-1',
              workerServiceId: 'worker-1',
            },
          },
          writtenBy: { cliVersion: 'test' },
        }))

        await runRailwayDeploy(['--non-interactive', '--token', 'test-account-token'], {
          cwd,
          prompt: null,
          resolveSource: () => ({
            mode: 'git',
            reason: 'test source',
            repo: 'example/my-shop',
            branch: 'main',
            commitSha: '0123456789abcdef0123456789abcdef01234567',
          }),
        })

        type VariableInput = { serviceId: string; variables: Record<string, string> }
        const workerUploads = request.mock.calls.flatMap(([operation, variables]) => {
          if (operation.name !== railwayOperations.variableUpsert.name) return []
          const input = variables?.input as VariableInput
          return input.serviceId === 'worker-1' ? [input.variables] : []
        })
        expect(workerUploads.at(-1)).toMatchObject({
          APP_URL: publicAppUrl,
          AUTH_TOKEN_SECRET: 'shared-token-hash-secret',
          QUEUE_PAYLOAD_ENCRYPTION_MODE: 'write',
        })
        for (const variables of workerUploads) {
          expect(variables.AUTH_SECRET).toBeUndefined()
          expect(variables.JWT_SECRET).toBeUndefined()
          expect(variables.GITHUB_TOKEN).toBeUndefined()
          expect(variables.NEXT_PUBLIC_APP_URL).toBeUndefined()
        }
        const finalWorkerUploadIndex = request.mock.calls.findIndex(([operation, variables]) => {
          if (operation.name !== railwayOperations.variableUpsert.name) return false
          const input = variables?.input as VariableInput
          return input.serviceId === 'worker-1' && input.variables.APP_URL === publicAppUrl
        })
        expect(finalWorkerUploadIndex).toBeGreaterThanOrEqual(0)
        expect(request.mock.calls.slice(finalWorkerUploadIndex + 1)).toContainEqual([
          railwayOperations.deploy,
          expect.objectContaining({ serviceId: 'worker-1' }),
        ])
      } finally {
        log.mockRestore()
        warn.mockRestore()
        rmSync(cwd, { recursive: true, force: true })
      }
    },
  )
})
