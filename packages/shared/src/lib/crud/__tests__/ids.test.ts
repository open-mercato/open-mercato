import { z } from 'zod'
import {
  MAX_IDS_PER_REQUEST,
  mergeIdFilter,
  parseIdsParam,
  isGuidShape,
  isIdsParamProvided,
  isUuid,
  isUuidListParam,
  splitIdListParam,
} from '@open-mercato/shared/lib/crud/ids'

describe('crud ids helpers', () => {
  const idA = '550e8400-e29b-41d4-a716-446655440001'
  const idB = '550e8400-e29b-41d4-a716-446655440002'
  const idC = '550e8400-e29b-41d4-a716-446655440003'

  it('parseIdsParam returns deduped valid UUIDs', () => {
    expect(
      parseIdsParam(`${idA}, ${idB},invalid,${idA}`),
    ).toEqual([idA, idB])
  })

  it('parseIdsParam truncates to provided limit', () => {
    expect(parseIdsParam(`${idA},${idB},${idC}`, 2)).toEqual([idA, idB])
  })

  it('parseIdsParam ignores empty values', () => {
    expect(parseIdsParam('')).toEqual([])
    expect(parseIdsParam('invalid')).toEqual([])
    expect(parseIdsParam(null)).toEqual([])
  })

  it('parseIdsParam uses default max limit', () => {
    const ids = Array.from({ length: MAX_IDS_PER_REQUEST + 5 }, (_, idx) =>
      `550e8400-e29b-41d4-a716-44665544${String(idx).padStart(4, '0')}`,
    )
    expect(parseIdsParam(ids.join(','))).toHaveLength(MAX_IDS_PER_REQUEST)
  })

  it('parseIdsParam accepts RFC 9562 UUID v6, v7, v8', () => {
    const v6 = '1ec9414c-232a-6b00-b3c8-9e6bdeced846'
    const v7 = '017f22e2-79b0-7cc3-98c4-dc0c0c07398f'
    const v8 = '320c3d4d-cc00-875b-8ec9-32363a3c8c4f'
    expect(parseIdsParam(`${v6},${v7},${v8}`)).toEqual([v6, v7, v8])
  })

  it('mergeIdFilter adds id filter when none exists', () => {
    expect(mergeIdFilter({}, [idA, idB])).toEqual({
      id: { $in: [idA, idB] },
    })
  })

  it('mergeIdFilter intersects existing direct id value', () => {
    expect(mergeIdFilter({ id: idA }, [idA, idB])).toEqual({
      id: { $in: [idA] },
    })
    expect(mergeIdFilter({ id: idC }, [idA, idB])).toEqual({
      id: { $in: [] },
    })
  })

  it('mergeIdFilter intersects existing $eq and $in filters', () => {
    expect(mergeIdFilter({ id: { $eq: idB } }, [idA, idB])).toEqual({
      id: { $in: [idB] },
    })
    expect(mergeIdFilter({ id: { $in: [idA, idC] } }, [idA, idB])).toEqual({
      id: { $in: [idA] },
    })
  })

  it('mergeIdFilter intersects existing plain-array narrowing', () => {
    expect(mergeIdFilter({ id: [idA, idC] as any }, [idA, idB])).toEqual({
      id: { $in: [idA] },
    })
    expect(mergeIdFilter({ id: [idC] as any }, [idA, idB])).toEqual({
      id: { $in: [] },
    })
  })

  it('mergeIdFilter intersects existing $eq with UUID v6/v7/v8', () => {
    const v6 = '1ec9414c-232a-6b00-b3c8-9e6bdeced846'
    const v7 = '017f22e2-79b0-7cc3-98c4-dc0c0c07398f'
    const v8 = '320c3d4d-cc00-875b-8ec9-32363a3c8c4f'
    expect(mergeIdFilter({ id: { $eq: v6 } as any }, [v6, idA])).toEqual({
      id: { $in: [v6] },
    })
    expect(mergeIdFilter({ id: { $eq: v7 } as any }, [idA])).toEqual({
      id: { $in: [] },
    })
    expect(mergeIdFilter({ id: { $in: [v7, v8] } as any }, [v7, idB])).toEqual({
      id: { $in: [v7] },
    })
  })

  it('mergeIdFilter AND-combines an unknown filter shape with parsedIds (fail closed, never dropped)', () => {
    // Regression for #7641: an earlier fix made the unrecognised shape fail
    // closed by discarding `parsedIds` and keeping only the existing filter —
    // but `parsedIds` can itself be server-supplied narrowing (an
    // interceptor's `before` hook setting `query.ids`), so dropping it
    // silently disabled that narrowing. Both constraints must survive via
    // `$and` — this neither widens (still an AND) nor drops either side.
    expect(
      mergeIdFilter({ id: { $ne: idA } as any }, [idA, idB]),
    ).toEqual({ $and: [{ id: { $ne: idA } }, { id: { $in: [idA, idB] } }] })
  })

  it('mergeIdFilter AND-combines an unsupported $eq value with parsedIds (fail closed, never dropped)', () => {
    // An `$eq` with a non-UUID payload is also an unrecognised narrowing — it
    // must survive alongside `parsedIds`, not be replaced or dropped.
    expect(
      mergeIdFilter({ id: { $eq: 'not-a-uuid' } as any }, [idA]),
    ).toEqual({ $and: [{ id: { $eq: 'not-a-uuid' } }, { id: { $in: [idA] } }] })
  })

  it('mergeIdFilter treats undefined/null id as no existing narrowing', () => {
    expect(mergeIdFilter({ id: undefined } as any, [idA])).toEqual({
      id: { $in: [idA] },
    })
    expect(mergeIdFilter({ id: null } as any, [idA])).toEqual({
      id: { $in: [idA] },
    })
  })

  // #4143 Finding 3: `?ids=<garbage>` parsed to [] and silently dropped the
  // filter, returning the full list — a record-count side channel. A supplied
  // but fully-invalid ids param must match nothing, like a valid-unknown UUID.
  it('isIdsParamProvided distinguishes a supplied param from an absent one', () => {
    expect(isIdsParamProvided('not-a-uuid')).toBe(true)
    expect(isIdsParamProvided(`${idA}`)).toBe(true)
    expect(isIdsParamProvided('')).toBe(false)
    expect(isIdsParamProvided('   ')).toBe(false)
    expect(isIdsParamProvided(undefined)).toBe(false)
    expect(isIdsParamProvided(null)).toBe(false)
  })

  // #5548: once the factory groups repeated params, `?ids=a&ids=b` reaches these
  // helpers as an array. Treating that as "not supplied" would silently drop the
  // filter and return the full list — the same side channel #4143 closed.
  it('parseIdsParam accepts the repeated-parameter form', () => {
    expect(parseIdsParam([idA, idB])).toEqual([idA, idB])
    expect(parseIdsParam([`${idA},${idB}`, idC])).toEqual([idA, idB, idC])
    expect(parseIdsParam([idA, idA])).toEqual([idA])
    expect(parseIdsParam([idA, idB, idC], 2)).toEqual([idA, idB])
    expect(parseIdsParam([])).toEqual([])
    expect(parseIdsParam(['invalid', 'also-invalid'])).toEqual([])
  })

  it('isIdsParamProvided recognizes the repeated-parameter form', () => {
    expect(isIdsParamProvided([idA, idB])).toBe(true)
    expect(isIdsParamProvided(['not-a-uuid'])).toBe(true)
    expect(isIdsParamProvided([])).toBe(false)
    expect(isIdsParamProvided(['', '  '])).toBe(false)
  })

  // "Supplied" is about the raw occurrence, not about what survives parsing:
  // `?ids=,,,` carries no usable value but was still requested, so it must match
  // nothing rather than fall back to the unfiltered list.
  it('isIdsParamProvided treats a value that parses to nothing as still supplied', () => {
    expect(isIdsParamProvided(',,,')).toBe(true)
    expect(parseIdsParam(',,,')).toEqual([])
    expect(isIdsParamProvided([',', ','])).toBe(true)
    expect(parseIdsParam([',', ','])).toEqual([])
  })

  it('mergeIdFilter matches nothing when ids param was provided but all invalid', () => {
    // Malformed input: parseIdsParam yields [], but the param WAS provided.
    expect(mergeIdFilter({}, parseIdsParam('not-a-uuid'), { idsParamProvided: true })).toEqual({
      id: { $in: [] },
    })
    // Preserves any existing filters alongside the match-nothing id clause.
    expect(
      mergeIdFilter({ tenantId: 't1' } as any, [], { idsParamProvided: true }),
    ).toEqual({ tenantId: 't1', id: { $in: [] } })
  })

  it('mergeIdFilter still no-ops on empty ids when the param was absent (BC)', () => {
    expect(mergeIdFilter({ tenantId: 't1' } as any, [])).toEqual({ tenantId: 't1' })
    expect(mergeIdFilter({ tenantId: 't1' } as any, [], { idsParamProvided: false })).toEqual({
      tenantId: 't1',
    })
  })

  it('splitIdListParam trims entries and drops empty ones', () => {
    expect(splitIdListParam(` ${idA} ,, ${idB} ,`)).toEqual([idA, idB])
    expect(splitIdListParam(undefined)).toEqual([])
    expect(splitIdListParam(['not', 'a', 'string'])).toEqual([])
  })

  it('isUuidListParam accepts absent, empty, and all-UUID lists', () => {
    expect(isUuidListParam(undefined)).toBe(true)
    expect(isUuidListParam('')).toBe(true)
    expect(isUuidListParam(` ${idA}, ${idB.toUpperCase()} `)).toBe(true)
    expect(isUuidListParam('00000000-0000-0000-0000-000000000000')).toBe(true)
  })

  it('isUuidListParam rejects malformed and mixed lists', () => {
    expect(isUuidListParam('not-a-uuid')).toBe(false)
    expect(isUuidListParam(`${idA},not-a-uuid`)).toBe(false)
    expect(isUuidListParam(`${idA}0`)).toBe(false)
    expect(isUuidListParam(`{${idA}}`)).toBe(false)
  })

  it('isUuidListParam fails closed on non-string values', () => {
    expect(isUuidListParam(['not-a-uuid'])).toBe(false)
    expect(isUuidListParam([idA])).toBe(false)
    expect(isUuidListParam(null)).toBe(false)
  })

  describe('case-insensitive UUID canonicalization (CRUD-04 / #11849)', () => {
    const lowerA = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const upperA = lowerA.toUpperCase()
    const mixedA = 'AaAaAaAa-BbBb-4cCc-8dDd-EeEeEeEeEeEe'
    const lowerB = 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff'

    it('canonicalizes UUID case and deduplicates before applying the input cap', () => {
      expect(parseIdsParam([`${upperA},${lowerB}`, lowerA, mixedA])).toEqual([lowerA, lowerB])

      // 200 unique IDs interleaved with uppercase duplicates of the first 50:
      // case-insensitive deduplication MUST run before the 200-ID cap.
      const unique200 = Array.from({ length: MAX_IDS_PER_REQUEST }, (_, idx) =>
        `550e8400-e29b-41d4-a716-44665544${String(idx).padStart(4, '0')}`,
      )
      const interleaved: string[] = []
      for (let i = 0; i < unique200.length; i += 1) {
        interleaved.push(unique200[i])
        if (i < 50) interleaved.push(unique200[i].toUpperCase())
      }
      const parsed = parseIdsParam(interleaved.join(','))
      expect(parsed).toHaveLength(MAX_IDS_PER_REQUEST)
      expect(parsed).toEqual(unique200)
    })

    it('produces identical intersections for lower, upper, and mixed UUIDs against scalar, $eq, and $in', () => {
      for (const variant of [lowerA, upperA, mixedA]) {
        const parsed = parseIdsParam(variant)
        expect(mergeIdFilter({ id: lowerA }, parsed)).toEqual({ id: { $in: [lowerA] } })
        expect(mergeIdFilter({ id: upperA }, parsed)).toEqual({ id: { $in: [lowerA] } })
        expect(mergeIdFilter({ id: { $eq: lowerA } }, parsed)).toEqual({ id: { $in: [lowerA] } })
        expect(mergeIdFilter({ id: { $eq: upperA } }, parsed)).toEqual({ id: { $in: [lowerA] } })
        expect(mergeIdFilter({ id: { $in: [lowerA, lowerB] } }, parsed)).toEqual({ id: { $in: [lowerA] } })
        expect(mergeIdFilter({ id: { $in: [upperA, lowerB] } }, [variant])).toEqual({ id: { $in: [lowerA] } })
      }
      // Empty intersection still yields empty $in
      expect(mergeIdFilter({ id: { $in: [lowerB] } }, parseIdsParam(upperA))).toEqual({ id: { $in: [] } })
    })
  })

  describe('isUuid and isGuidShape parity with Zod 4', () => {
    const samples: unknown[] = [
      '00000000-0000-0000-0000-000000000000', // nil UUID
      'ffffffff-ffff-ffff-ffff-ffffffffffff', // max UUID (lowercase)
      'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', // max UUID (uppercase — rejected by z.uuid(), accepted by z.guid())
      '123e4567-e89b-12d3-a456-426614174000', // v1
      '123e4567-e89b-22d3-a456-426614174000', // v2
      '123e4567-e89b-32d3-a456-426614174000', // v3
      '123e4567-e89b-42d3-a456-426614174000', // v4
      '123e4567-e89b-52d3-a456-426614174000', // v5
      '1ec9414c-232a-6b00-b3c8-9e6bdeced846', // v6
      '017f22e2-79b0-7cc3-98c4-dc0c0c07398f', // v7
      '320c3d4d-cc00-875b-8ec9-32363a3c8c4f', // v8
      '123E4567-E89B-42D3-A456-426614174000', // uppercase v4
      '123e4567-e89b-02d3-a456-426614174000', // invalid version 0
      '123e4567-e89b-92d3-a456-426614174000', // invalid version 9
      '123e4567-e89b-42d3-0456-426614174000', // invalid variant 0
      '123e4567-e89b-42d3-7456-426614174000', // invalid variant 7
      '123e4567-e89b-42d3-c456-426614174000', // invalid variant c
      '123e4567-e89b-42d3-f456-426614174000', // invalid variant f
      'a1b2c3d4-e5f6-0789-0123-456789abcdef', // raw SHA-256 hex shape
      ' 123e4567-e89b-42d3-a456-426614174000 ', // surrounding whitespace
      '{123e4567-e89b-42d3-a456-426614174000}', // braces
      '123e4567-e89b-42d3-a456-42661417400g', // non-hex
      '123e4567-e89b-42d3-a456-42661417400', // too short
      '',
      'not-a-uuid',
      null,
      undefined,
      123,
      {},
    ]

    it('isUuid matches z.uuid() exactly across versions, variants, nil/max, casing, and non-strings', () => {
      const schema = z.uuid()
      for (const sample of samples) {
        expect({ sample, actual: isUuid(sample) }).toEqual({
          sample,
          actual: schema.safeParse(sample).success,
        })
      }
    })

    it('isGuidShape matches z.guid() exactly across versions, variants, nil/max, casing, and non-strings', () => {
      const schema = z.guid()
      for (const sample of samples) {
        expect({ sample, actual: isGuidShape(sample) }).toEqual({
          sample,
          actual: schema.safeParse(sample).success,
        })
      }
    })

    it('parseIdsParam and mergeIdFilter accept nil and lowercase max UUIDs matching z.uuid()', () => {
      const nilId = '00000000-0000-0000-0000-000000000000'
      const maxId = 'ffffffff-ffff-ffff-ffff-ffffffffffff'
      expect(parseIdsParam(`${nilId},${maxId}`)).toEqual([nilId, maxId])
      expect(mergeIdFilter({ id: { $eq: nilId } }, [nilId, maxId])).toEqual({
        id: { $in: [nilId] },
      })
    })
  })
})
