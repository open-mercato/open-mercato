import { getImapClient, setImapClient, type ImapConnectionOptions } from '../imap-client'

let serverAdvertisesStartTls = false
const sentInCleartext: string[] = []

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async (_host: string) => [{ address: '93.184.216.34', family: 4 }]),
}))

jest.mock('imapflow', () => {
  class FakeImapFlow {
    secureConnection = false
    constructor(private readonly options: Record<string, unknown>) {}
    on() {}
    async connect() {
      if (this.options.secure !== true && this.options.doSTARTTLS !== false) {
        if (serverAdvertisesStartTls) {
          this.secureConnection = true
        } else if (this.options.doSTARTTLS === true) {
          throw Object.assign(new Error('Server does not support STARTTLS'), { tlsFailed: true })
        }
      }
      if (!this.secureConnection) {
        const auth = this.options.auth as { user: string; pass: string }
        sentInCleartext.push(`LOGIN ${auth.user} ${auth.pass}`)
      }
    }
    async logout() {}
  }
  return { ImapFlow: FakeImapFlow }
})

const starttlsConnection: ImapConnectionOptions = {
  host: 'imap.example.com',
  port: 143,
  user: 'user@example.com',
  pass: 'secret',
  transport: 'starttls',
}

describe('ImapflowClient.openConnection — STARTTLS is required before authentication', () => {
  beforeEach(() => {
    setImapClient(null)
    sentInCleartext.length = 0
  })
  afterAll(() => setImapClient(null))

  it('AC-1: a starttls connection to a server without STARTTLS fails without sending credentials in cleartext', async () => {
    serverAdvertisesStartTls = false
    await expect(getImapClient().connectAndValidate(starttlsConnection)).rejects.toThrow()
    expect(sentInCleartext).toEqual([])
  })

  it('AC-2: a starttls connection to a server that advertises STARTTLS still connects', async () => {
    serverAdvertisesStartTls = true
    await expect(getImapClient().connectAndValidate(starttlsConnection)).resolves.toBeDefined()
    expect(sentInCleartext).toEqual([])
  })
})
