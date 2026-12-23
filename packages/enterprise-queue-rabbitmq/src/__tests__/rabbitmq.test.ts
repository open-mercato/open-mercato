import { queueDriver } from '..'

const settings = {
  broker: 'amqps://queue.example.test/%2F',
  source: 'work',
  deadLetter: 'work-dead',
  urlEnv: 'RABBITMQ_URL',
}

describe('RabbitMQ provider configuration', () => {
  it('requires Enterprise activation at the factory boundary', () => {
    const original = process.env.OM_ENABLE_ENTERPRISE_MODULES
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    try {
      expect(() => queueDriver.createDriver({
        routes: new Map(), signal: AbortSignal.timeout(100), timeoutMs: 100,
      })).toThrow(expect.objectContaining({ code: 'enterprise_required' }))
    } finally {
      if (original === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
      else process.env.OM_ENABLE_ENTERPRISE_MODULES = original
    }
  })

  it.each([
    { broker: 'amqps://example:do-not-log@queue.example.test/%2F' },
    { broker: 'amqp://queue.example.test' },
    { broker: 'amqps://queue.example.test:99999' },
    { deadLetter: 'work' },
    { urlEnv: 'invalid.env.key' },
    { deliveryLimit: 0 },
    { inlinePassword: 'do-not-log' },
  ])('fails closed on unsafe settings with a sanitized error', (override) => {
    try {
      queueDriver.prepareRoute({ queueName: 'example', settings: { ...settings, ...override } })
      throw new Error('[internal] RabbitMQ route accepted invalid settings')
    } catch (error) {
      expect(error).toMatchObject({ code: 'invalid_route' })
      expect(String(error)).not.toContain('do-not-log')
    }
  })

  it('includes the virtual host and effective port in the broker resource identity', () => {
    const prepare = (broker: string) => queueDriver.prepareRoute({ queueName: 'example', settings: { ...settings, broker } })
    const route = prepare('amqps://queue.example.test/%2F')
    expect(prepare('amqps://queue.example.test:5671').sourceIdentity).toBe(route.sourceIdentity)
    expect(prepare('amqps://queue.example.test/another').sourceIdentity).not.toBe(route.sourceIdentity)
    expect(prepare('amqps://queue.example.test:5675').sourceIdentity).not.toBe(route.sourceIdentity)
    expect(route.deadLetterIdentity).not.toBe(route.sourceIdentity)
  })
})
