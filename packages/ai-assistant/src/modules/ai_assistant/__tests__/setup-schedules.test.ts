import { setup } from '../setup'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function makeContainer() {
  const register = jest.fn().mockResolvedValue(undefined)
  return {
    register,
    container: {
      resolve(name: string) {
        if (name !== 'schedulerService') throw new Error(`unexpected registration: ${name}`)
        return { register }
      },
    },
  }
}

describe('ai_assistant setup schedules', () => {
  it('registers module schedules with uuid ids accepted by the scheduler table', async () => {
    const { container, register } = makeContainer()

    await setup.seedDefaults?.({ container } as never)

    expect(register).toHaveBeenCalledTimes(3)
    const ids = register.mock.calls.map(([registration]) => registration.id)

    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(3)
    expect(ids).not.toContain('ai_assistant:pending-action-cleanup')
    expect(ids).not.toContain('ai_assistant:token-usage-prune')
    expect(ids).not.toContain('ai_assistant:agent-run-prune')
    expect(ids.every((id) => UUID_RE.test(id))).toBe(true)
  })

  it('registers the agent-run prune schedule on the ai-agent-run-prune queue', async () => {
    const { container, register } = makeContainer()

    await setup.seedDefaults?.({ container } as never)

    const queues = register.mock.calls.map(([registration]) => registration.targetQueue)
    expect(queues).toContain('ai-agent-run-prune')
  })

  it('uses ensureModuleSchedule for the three AI Assistant system schedules when available (#11109)', async () => {
    const ensureModuleSchedule = jest.fn(async (_registration: Record<string, unknown>) => {})
    const register = jest.fn(async () => {})
    const container = {
      hasRegistration(name: string) {
        return name === 'schedulerService'
      },
      resolve(name: string) {
        if (name !== 'schedulerService') throw new Error(`unexpected registration: ${name}`)
        return { ensureModuleSchedule, register }
      },
    }

    await setup.seedDefaults?.({ container } as never)

    expect(ensureModuleSchedule).toHaveBeenCalledTimes(3)
    expect(ensureModuleSchedule.mock.calls.map(([r]) => (r as Record<string, unknown>).targetQueue)).toEqual([
      'ai-pending-action-cleanup',
      'ai-token-usage-prune',
      'ai-agent-run-prune',
    ])
    expect(register).not.toHaveBeenCalled()
  })
})
