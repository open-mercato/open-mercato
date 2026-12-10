import { readFileSync } from 'node:fs'
import { resolveIntegrationMcpMutationMode } from '../__integration__/helpers/aiAssistantFixtures'

jest.mock('node:fs', () => ({
  readFileSync: jest.fn(),
}))

const mockReadFileSync = readFileSync as jest.MockedFunction<typeof readFileSync>

describe('resolveIntegrationMcpMutationMode', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.OM_MCP_MUTATION_MODE
    delete process.env.NODE_ENV
    delete process.env.OM_TEST_APP_ROOT
    mockReadFileSync.mockReset()
    mockReadFileSync.mockImplementation(() => {
      throw new Error('ENOENT')
    })
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('defaults to approval in production when OM_MCP_MUTATION_MODE is unset or blank', () => {
    process.env.NODE_ENV = 'production'
    expect(resolveIntegrationMcpMutationMode()).toBe('approval')

    process.env.OM_MCP_MUTATION_MODE = '   '
    expect(resolveIntegrationMcpMutationMode()).toBe('approval')
  })

  it('defaults to direct outside production when OM_MCP_MUTATION_MODE is unset', () => {
    process.env.NODE_ENV = 'development'
    expect(resolveIntegrationMcpMutationMode()).toBe('direct')

    delete process.env.NODE_ENV
    expect(resolveIntegrationMcpMutationMode()).toBe('direct')
  })

  it('honors valid explicit OM_MCP_MUTATION_MODE values', () => {
    process.env.NODE_ENV = 'production'

    process.env.OM_MCP_MUTATION_MODE = 'direct'
    expect(resolveIntegrationMcpMutationMode()).toBe('direct')

    process.env.OM_MCP_MUTATION_MODE = ' DENY '
    expect(resolveIntegrationMcpMutationMode()).toBe('deny')

    process.env.NODE_ENV = 'development'
    process.env.OM_MCP_MUTATION_MODE = 'Approval'
    expect(resolveIntegrationMcpMutationMode()).toBe('approval')
  })

  it('resolves invalid nonblank OM_MCP_MUTATION_MODE values to deny to match runtime', () => {
    process.env.NODE_ENV = 'production'
    process.env.OM_MCP_MUTATION_MODE = 'bogus'
    expect(resolveIntegrationMcpMutationMode()).toBe('deny')

    process.env.NODE_ENV = 'development'
    process.env.OM_MCP_MUTATION_MODE = 'invalid-mode'
    expect(resolveIntegrationMcpMutationMode()).toBe('deny')
  })

  it('resolves values read from .env through the same rules', () => {
    process.env.NODE_ENV = 'production'
    mockReadFileSync.mockReturnValue('OM_MCP_MUTATION_MODE=not-a-mode\n')
    expect(resolveIntegrationMcpMutationMode()).toBe('deny')

    mockReadFileSync.mockReturnValue('OM_MCP_MUTATION_MODE=direct\n')
    expect(resolveIntegrationMcpMutationMode()).toBe('direct')
  })
})
