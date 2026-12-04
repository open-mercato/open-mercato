import { queueDriver } from '../index'

const settings = {
  projectId: 'mercato-test', topic: 'test-work', subscription: 'test-work-subscription',
  deadLetterTopic: 'test-dead-letter', deadLetterSubscription: 'test-dead-letter-inspection',
}

let priorEnterprise: string | undefined
beforeEach(() => {
  priorEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES
  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
})
afterEach(() => {
  if (priorEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
  else process.env.OM_ENABLE_ENTERPRISE_MODULES = priorEnterprise
})

it('does not advertise guaranteed forwarding or a timer', () => {
  expect(queueDriver.prepareRoute({ queueName: 'test', settings })).toMatchObject({
    sourceIdentity: 'projects/mercato-test/subscriptions/test-work-subscription',
    deadLetterIdentity: 'projects/mercato-test/subscriptions/test-dead-letter-inspection',
    capabilities: { deadLetter: 'best-effort', maxDelayMs: 0, leaseRenewal: true, statusMetrics: [] },
  })
})

it('rejects aliases, cross-project paths and credentials', () => {
  for (const override of [
    { deadLetterTopic: settings.topic },
    { deadLetterSubscription: settings.subscription },
    { topic: 'projects/foreign-project/topics/work' },
    { credentials: 'sensitive-fixture' },
  ]) {
    expect(() => queueDriver.prepareRoute({ queueName: 'fixture', settings: { ...settings, ...override } }))
      .toThrow(expect.objectContaining({ code: 'invalid_route', message: expect.not.stringContaining('sensitive-fixture') }))
  }
})

it('requires Enterprise at the package boundary', async () => {
  delete process.env.OM_ENABLE_ENTERPRISE_MODULES
  expect(() => queueDriver.prepareRoute({ queueName: 'fixture', settings }))
    .toThrow(expect.objectContaining({ code: 'enterprise_required' }))
  await expect(queueDriver.createDriver({ routes: new Map(), signal: AbortSignal.timeout(3000), timeoutMs: 3000 }))
    .rejects.toMatchObject({ code: 'enterprise_required' })
})
