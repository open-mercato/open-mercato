import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Guard for the ingest fence (lib/inbound-sources-fence.ts): ingest takes a
 * shared lock on the channel row in each guarded write transaction, so it must
 * not update or exclusively lock `communication_channels` (upgrading that lock
 * would deadlock with a setting change waiting for `FOR UPDATE`).
 */
const UNDER_FENCE = [
  path.join(__dirname, '..', '..', 'commands', 'ingest-inbound-message.ts'),
  path.join(__dirname, '..', 'dead-letter.ts'),
]

describe('inbound sources fence invariant', () => {
  it.each(UNDER_FENCE)('%s neither writes nor locks the channel row', (file) => {
    const source = readFileSync(file, 'utf8')
    expect(source).not.toMatch(/LockMode\./)
    expect(source).not.toMatch(/\bchannel\.\w+\s*=[^=]/)
    expect(source).not.toMatch(/update\s+communication_channels/i)
    expect(source).not.toMatch(/nativeUpdate\(\s*CommunicationChannel/)
  })
})
