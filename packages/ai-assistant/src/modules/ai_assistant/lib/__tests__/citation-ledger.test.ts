jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

import {
  CITATION_LEDGER_MAX_PER_TURN,
  CITATION_READ_MAX_PER_CALL,
  CITATION_READ_MAX_PER_TURN,
  CITATION_SOURCES_MAX_PER_TURN,
  createCitationLedger,
} from '../citation-ledger'

function deal(id: string, label = `Deal ${id}`) {
  return { kind: 'record', ref: `customers:customer_deal:${id}`, label, href: `/backend/customers/deals/${id}` }
}

function registerCall(ledger: ReturnType<typeof createCitationLedger>, candidates: Parameters<ReturnType<ReturnType<typeof createCitationLedger>['forCall']>['collector']['register']>[0]) {
  const stage = ledger.forCall()
  stage.collector.register(candidates)
  stage.commit()
  return stage
}

describe('createCitationLedger', () => {
  it('returns no snapshot when nothing was registered', () => {
    const ledger = createCitationLedger()
    expect(ledger.hasCandidates()).toBe(false)
    expect(ledger.snapshot()).toBeNull()
  })

  it('keeps declared candidates as sources and every candidate as read', () => {
    const ledger = createCitationLedger()
    registerCall(ledger, [deal('a'), deal('b'), deal('c')])
    expect(ledger.declare(['customers:customer_deal:b', 'customers:customer_deal:x'])).toEqual({
      accepted: 1,
      rejected: ['customers:customer_deal:x'],
    })
    expect(ledger.snapshot()).toEqual({
      citations: [deal('b')],
      read: [deal('a'), deal('b'), deal('c')],
      readTotal: 3,
    })
  })

  it('returns an empty sources list as fallback when nothing is declared', () => {
    const ledger = createCitationLedger()
    registerCall(ledger, [deal('a')])
    expect(ledger.snapshot()).toEqual({ citations: [], read: [deal('a')], readTotal: 1 })
  })

  it('matches bare record ids and aliases only when unambiguous', () => {
    const ledger = createCitationLedger()
    registerCall(ledger, [
      { kind: 'record', ref: 'customers:customer_person_profile:p1', label: 'Jan', aliases: ['c1'] },
      { kind: 'record', ref: 'customers:customer_deal:same' },
      { kind: 'record', ref: 'catalog:catalog_product:same' },
    ])
    expect(ledger.declare(['c1', 'p1', 'same'])).toEqual({ accepted: 2, rejected: ['same'] })
    expect(ledger.snapshot()?.citations).toEqual([
      { kind: 'record', ref: 'customers:customer_person_profile:p1', label: 'Jan' },
    ])
  })

  it('dedupes repeated declarations keeping the first position', () => {
    const ledger = createCitationLedger()
    registerCall(ledger, [deal('a'), deal('b')])
    ledger.declare(['customers:customer_deal:b'])
    ledger.declare(['customers:customer_deal:a', 'customers:customer_deal:b'])
    expect(ledger.snapshot()?.citations.map((citation) => citation.ref)).toEqual([
      'customers:customer_deal:b',
      'customers:customer_deal:a',
    ])
  })

  it('rejects declarations before the record was read', () => {
    const ledger = createCitationLedger()
    expect(ledger.declare(['customers:customer_deal:a'])).toEqual({ accepted: 0, rejected: ['customers:customer_deal:a'] })
    registerCall(ledger, [deal('a')])
    expect(ledger.declare(['customers:customer_deal:a'])).toEqual({ accepted: 1, rejected: [] })
  })

  it('caps declared sources per turn', () => {
    const ledger = createCitationLedger()
    registerCall(ledger, Array.from({ length: 30 }, (_, index) => deal(`d${index}`)))
    ledger.declare(Array.from({ length: 20 }, (_, index) => `customers:customer_deal:d${index}`))
    const result = ledger.declare(['customers:customer_deal:d25'])
    expect(result).toEqual({ accepted: 0, rejected: ['customers:customer_deal:d25'] })
    expect(ledger.snapshot()?.citations).toHaveLength(CITATION_SOURCES_MAX_PER_TURN)
  })

  it('discards candidates of a failed call', () => {
    const ledger = createCitationLedger()
    const stage = ledger.forCall()
    stage.collector.register([deal('a')])
    stage.discard()
    stage.commit()
    expect(ledger.snapshot()).toBeNull()
  })

  it('lets the first tool win label and href, filling only missing fields', () => {
    const ledger = createCitationLedger()
    registerCall(ledger, [{ kind: 'record', ref: 'customers:customer_deal:a', label: 'First' }])
    registerCall(ledger, [{ kind: 'record', ref: 'customers:customer_deal:a', label: 'Second', href: '/x' }])
    expect(ledger.snapshot()?.read).toEqual([{ kind: 'record', ref: 'customers:customer_deal:a', label: 'First', href: '/x' }])
  })

  it('keeps at most five aliases when repeated reads merge them', () => {
    const ledger = createCitationLedger()
    const ref = 'customers:customer_person_profile:p1'
    registerCall(ledger, [{ kind: 'record', ref, aliases: ['a1', 'a2', 'a3', 'a4'] }])
    registerCall(ledger, [{ kind: 'record', ref, aliases: ['a5', 'a6', 'a7'] }])
    expect(ledger.declare(['a5'])).toMatchObject({ accepted: 1 })
    expect(ledger.declare(['a6'])).toMatchObject({ accepted: 0, rejected: ['a6'] })
  })

  it('caps the read list per call and per turn while a later record stays declarable', () => {
    const ledger = createCitationLedger()
    registerCall(ledger, Array.from({ length: 60 }, (_, index) => deal(`a${index}`)))
    registerCall(ledger, Array.from({ length: 60 }, (_, index) => deal(`b${index}`)))
    registerCall(ledger, Array.from({ length: 60 }, (_, index) => deal(`c${index}`)))
    expect(ledger.declare(['customers:customer_deal:a45'])).toEqual({ accepted: 1, rejected: [] })
    const snapshot = ledger.snapshot()
    expect(snapshot?.readTotal).toBe(180)
    expect(snapshot?.read).toHaveLength(CITATION_READ_MAX_PER_TURN)
    expect(snapshot?.read.filter((citation) => citation.ref.includes(':a'))).toHaveLength(CITATION_READ_MAX_PER_CALL)
    expect(snapshot?.citations.map((citation) => citation.ref)).toEqual(['customers:customer_deal:a45'])
  })

  it('ignores candidates beyond the turn cap and rejects their declaration', () => {
    const ledger = createCitationLedger()
    for (let call = 0; call < 3; call += 1) {
      registerCall(ledger, Array.from({ length: 100 }, (_, index) => deal(`${call}-${index}`)))
    }
    expect(ledger.snapshot()?.readTotal).toBe(CITATION_LEDGER_MAX_PER_TURN)
    expect(ledger.declare(['customers:customer_deal:2-50']).rejected).toEqual(['customers:customer_deal:2-50'])
  })

  it('builds run citations with declared entries first', () => {
    const ledger = createCitationLedger()
    registerCall(ledger, [deal('a'), deal('b')])
    ledger.declare(['customers:customer_deal:b'])
    expect(ledger.runCitations()).toEqual([
      { ...deal('b'), cited: true },
      { ...deal('a'), cited: false },
    ])
  })
})
