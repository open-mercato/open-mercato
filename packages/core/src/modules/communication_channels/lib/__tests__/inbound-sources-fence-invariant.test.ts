import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Guard for the ingest fence (lib/inbound-sources-fence.ts): the code that runs
 * under the fence's FOR SHARE lock on the channel row must not update or
 * row-lock `communication_channels`, or each batch would wait on its own fence.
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
