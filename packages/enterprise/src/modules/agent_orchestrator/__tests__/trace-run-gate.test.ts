import fs from 'node:fs'
import path from 'node:path'
import { isRunGated } from '../components/trace/runGate'

describe('trace detail "Gated" badge', () => {
  it('is gated while any proposal is still pending', () => {
    expect(isRunGated([{ disposition: 'approved' }, { disposition: 'pending' }])).toBe(true)
  })

  it('clears once every proposal has a verdict, human or rule', () => {
    expect(isRunGated([{ disposition: 'approved' }])).toBe(false)
    expect(isRunGated([{ disposition: 'auto_approved' }])).toBe(false)
    expect(isRunGated([{ disposition: 'rejected' }, { disposition: 'edited' }])).toBe(false)
    expect(isRunGated([{ disposition: 'none_proposed' }])).toBe(false)
  })

  it('is not gated for a run with no proposals', () => {
    expect(isRunGated([])).toBe(false)
  })

  it('derives the badge from the run proposals, never from a run-level confirmation stamp', () => {
    const page = fs.readFileSync(path.join(__dirname, '..', 'backend', 'traces', '[id]', 'page.tsx'), 'utf8')
    expect(page).toContain('const gated = isRunGated(detail.proposals)')
    expect(page).not.toContain('humanConfirmedAt')
  })
})
