type CommandInput = Record<string, unknown>

const sentCommands: Array<{ name: string; input: CommandInput }> = []
const account = '123456789012'
const region = 'eu-central-1'
const queueUrl = (name: string) => `https://sqs.${region}.amazonaws.com/${account}/${name}`
const queueArn = (name: string) => `arn:aws:sqs:${region}:${account}:${name}`
const standardQueues: Record<string, Record<string, string>> = {
  [queueUrl('work')]: {
    QueueArn: queueArn('work'),
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: queueArn('work-dead'), maxReceiveCount: 3 }),
    MessageRetentionPeriod: '345600',
  },
  [queueUrl('work-dead')]: { QueueArn: queueArn('work-dead'), MessageRetentionPeriod: '1209600' },
  [queueUrl('work-quarantine')]: { QueueArn: queueArn('work-quarantine'), MessageRetentionPeriod: '1209600' },
}

jest.mock('@aws-sdk/client-sqs', () => {
  const command = (name: string) => class {
    readonly name = name
    constructor(readonly input: CommandInput) {}
  }
  return {
    GetQueueAttributesCommand: command('GetQueueAttributesCommand'),
    SendMessageCommand: command('SendMessageCommand'),
    ReceiveMessageCommand: command('ReceiveMessageCommand'),
    DeleteMessageCommand: command('DeleteMessageCommand'),
    ChangeMessageVisibilityCommand: command('ChangeMessageVisibilityCommand'),
    SQSClient: class {
      async send(sent: { name: string; input: CommandInput }) {
        sentCommands.push({ name: sent.name, input: sent.input })
        if (sent.name === 'SendMessageCommand') return { MessageId: 'message-id' }
        if (sent.name !== 'GetQueueAttributesCommand') throw new Error('[internal] unexpected command')
        const names = sent.input.AttributeNames as string[]
        if (names.includes('FifoQueue')) {
          throw Object.assign(new Error('Unknown Attribute FifoQueue.'), { name: 'InvalidAttributeName' })
        }
        const attributes = standardQueues[sent.input.QueueUrl as string] ?? {}
        return { Attributes: Object.fromEntries(Object.entries(attributes).filter(([key]) => names.includes(key))) }
      }
      destroy() {}
    },
  }
})

import { queueDriver } from '..'

const settings = {
  region,
  source: queueUrl('work'),
  deadLetter: queueUrl('work-dead'),
  quarantine: queueUrl('work-quarantine'),
}

describe('Amazon SQS provider startup', () => {
  const original = process.env.OM_ENABLE_ENTERPRISE_MODULES

  beforeEach(() => {
    sentCommands.length = 0
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  })

  afterAll(() => {
    if (original === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    else process.env.OM_ENABLE_ENTERPRISE_MODULES = original
  })

  it('validates Standard queues without requesting the FIFO-only FifoQueue attribute', async () => {
    const route = queueDriver.prepareRoute({ queueName: 'example', settings })
    const driver = await queueDriver.createDriver({
      routes: new Map([['example', route]]),
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    })
    try {
      const requested = sentCommands.filter((sent) => sent.name === 'GetQueueAttributesCommand')
      expect(requested).toHaveLength(3)
      for (const sent of requested) expect(sent.input.AttributeNames).not.toContain('FifoQueue')
    } finally {
      await driver.close({ signal: AbortSignal.timeout(5_000) })
    }
  })

  it('rejects FIFO queue URLs when the route is prepared', () => {
    expect(() => queueDriver.prepareRoute({
      queueName: 'example',
      settings: { ...settings, source: queueUrl('work.fifo') },
    })).toThrow(expect.objectContaining({ code: 'invalid_route' }))
  })

  it('advertises the granularity used to round the native message delay', async () => {
    const route = queueDriver.prepareRoute({ queueName: 'example', settings })
    const signal = AbortSignal.timeout(5_000)
    const driver = await queueDriver.createDriver({
      routes: new Map([['example', route]]),
      signal,
      timeoutMs: 5_000,
    })
    try {
      expect(route.capabilities.delayGranularityMs).toBe(1000)
      await driver.publish(route, '{}', { delayMs: 1001, signal })
      expect(sentCommands.find(({ name }) => name === 'SendMessageCommand')?.input.DelaySeconds).toBe(2)
    } finally {
      await driver.close({ signal })
    }
  })
})
