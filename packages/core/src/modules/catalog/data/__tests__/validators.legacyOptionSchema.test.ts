import {
  createFallbackTranslator,
  getZodIssueTranslation,
} from '@open-mercato/shared/lib/i18n/translate'
import english from '../../i18n/en.json'
import polish from '../../i18n/pl.json'
import {
  productBulkCreateRowSchema,
  productCreateSchema,
  productUpdateSchema,
} from '../validators'

const translateEnglish = createFallbackTranslator(english)
const translatePolish = createFallbackTranslator(polish)

function expectLocalizedIssue(
  issues: Array<{ path: ReadonlyArray<PropertyKey>; message: string; params?: Record<string, unknown> }>,
  expectedPath: ReadonlyArray<string | number>,
  expectedKey: keyof typeof english,
) {
  const issue = issues.find(
    (entry) =>
      entry.path.length === expectedPath.length &&
      entry.path.every((segment, index) => segment === expectedPath[index]),
  )
  expect(issue).toBeDefined()
  expect(issue?.message).toBe(english[expectedKey])
  const translation = issue ? getZodIssueTranslation(issue) : null
  expect(translation?.key).toBe(expectedKey)
  expect(translation && translateEnglish(translation.key, translation.fallback)).toBe(
    english[expectedKey],
  )
  expect(translation && translatePolish(translation.key, translation.fallback)).toBe(
    polish[expectedKey],
  )
}

const scope = {
  organizationId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
}

const productId = '11111111-1111-4111-8111-111111111111'

const schemas = [
  ['create', productCreateSchema, { ...scope, title: 'Product' }],
  ['update', productUpdateSchema, { ...scope, id: productId }],
  ['bulkCreateRow', productBulkCreateRowSchema, { title: 'Product' }],
] as const

describe.each(schemas)(
  'legacy metadata optionSchema bounds on %s (issue #13925)',
  (_operation, schema, baseInput) => {
    it.each(['optionSchema', 'option_schema'] as const)(
      'rejects 32,000 dashes in metadata.%s option title quickly',
      (key) => {
        const start = performance.now()
        const result = schema.safeParse({
          ...baseInput,
          metadata: {
            [key]: [{ title: `a${'-'.repeat(32_000)}a`, values: [] }],
          },
        })
        const elapsedMs = performance.now() - start

        expect(result.success).toBe(false)
        expect(elapsedMs).toBeLessThan(100)
        if (!result.success) {
          expectLocalizedIssue(
            result.error.issues,
            ['metadata', key, 0, 'title'],
            'catalog.products.validation.legacyOptionSchema.titleTooLong',
          )
        }
      },
    )

    it.each(['optionSchema', 'option_schema'] as const)(
      'rejects 32,000 dashes in metadata.%s choice label quickly',
      (key) => {
        const start = performance.now()
        const result = schema.safeParse({
          ...baseInput,
          metadata: {
            [key]: [
              {
                title: 'Color',
                values: [{ label: `a${'-'.repeat(32_000)}a` }],
              },
            ],
          },
        })
        const elapsedMs = performance.now() - start

        expect(result.success).toBe(false)
        expect(elapsedMs).toBeLessThan(100)
        if (!result.success) {
          expectLocalizedIssue(
            result.error.issues,
            ['metadata', key, 0, 'values', 0, 'label'],
            'catalog.products.validation.legacyOptionSchema.valueLabelTooLong',
          )
        }
      },
    )

    it('rejects legacy metadata fallback even when optionSchema is empty or metadata.optionSchema is null', () => {
      const emptyNormal = schema.safeParse({
        ...baseInput,
        optionSchema: { options: [] },
        metadata: {
          optionSchema: [{ title: `a${'-'.repeat(32_000)}a`, values: [] }],
        },
      })
      expect(emptyNormal.success).toBe(false)

      const nullCamel = schema.safeParse({
        ...baseInput,
        metadata: {
          optionSchema: null,
          option_schema: [{ title: `a${'-'.repeat(32_000)}a`, values: [] }],
        },
      })
      expect(nullCamel.success).toBe(false)
      if (!nullCamel.success) {
        expect(nullCamel.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ['metadata', 'option_schema', 0, 'title'] }),
          ]),
        )
      }
    })

    it('enforces option count (max 64) and value count (max 200) limits', () => {
      const validOptions = Array.from({ length: 64 }, (_, i) => ({
        title: `Option ${i}`,
        values: [],
      }))
      expect(
        schema.safeParse({ ...baseInput, metadata: { optionSchema: validOptions } }).success,
      ).toBe(true)

      const tooManyOptions = [...validOptions, { title: 'Option 64', values: [] }]
      const optRes = schema.safeParse({ ...baseInput, metadata: { optionSchema: tooManyOptions } })
      expect(optRes.success).toBe(false)
      if (!optRes.success) {
        expectLocalizedIssue(
          optRes.error.issues,
          ['metadata', 'optionSchema'],
          'catalog.products.validation.legacyOptionSchema.maxOptions',
        )
      }

      const validValues = Array.from({ length: 200 }, (_, i) => ({ label: `Val ${i}` }))
      expect(
        schema.safeParse({
          ...baseInput,
          metadata: { optionSchema: [{ title: 'Size', values: validValues }] },
        }).success,
      ).toBe(true)

      const tooManyValues = [...validValues, { label: 'Val 200' }]
      const valRes = schema.safeParse({
        ...baseInput,
        metadata: { optionSchema: [{ title: 'Size', values: tooManyValues }] },
      })
      expect(valRes.success).toBe(false)
      if (!valRes.success) {
        expectLocalizedIssue(
          valRes.error.issues,
          ['metadata', 'optionSchema', 0, 'values'],
          'catalog.products.validation.legacyOptionSchema.maxValues',
        )
      }
    })

    it('enforces title/label max 255 and derived code max 150 limits', () => {
      expect(
        schema.safeParse({
          ...baseInput,
          metadata: {
            optionSchema: [
              { title: 'a'.repeat(150), values: [{ label: 'b'.repeat(150) }] },
            ],
          },
        }).success,
      ).toBe(true)

      const codeTooLong = schema.safeParse({
        ...baseInput,
        metadata: {
          optionSchema: [{ title: 'a'.repeat(151), values: [] }],
        },
      })
      expect(codeTooLong.success).toBe(false)
      if (!codeTooLong.success) {
        expectLocalizedIssue(
          codeTooLong.error.issues,
          ['metadata', 'optionSchema', 0, 'title'],
          'catalog.products.validation.legacyOptionSchema.codeTooLong',
        )
      }

      const choiceCodeTooLong = schema.safeParse({
        ...baseInput,
        metadata: {
          optionSchema: [{ title: 'Color', values: [{ label: 'b'.repeat(151) }] }],
        },
      })
      expect(choiceCodeTooLong.success).toBe(false)
      if (!choiceCodeTooLong.success) {
        expectLocalizedIssue(
          choiceCodeTooLong.error.issues,
          ['metadata', 'optionSchema', 0, 'values', 0, 'label'],
          'catalog.products.validation.legacyOptionSchema.valueCodeTooLong',
        )
      }

      const titleTooLong = schema.safeParse({
        ...baseInput,
        metadata: {
          optionSchema: [{ title: 'x'.repeat(256), values: [] }],
        },
      })
      expect(titleTooLong.success).toBe(false)
      if (!titleTooLong.success) {
        expectLocalizedIssue(
          titleTooLong.error.issues,
          ['metadata', 'optionSchema', 0, 'title'],
          'catalog.products.validation.legacyOptionSchema.titleTooLong',
        )
      }

      // 200 dashes trim to an empty code (fallback code generated downstream), within label max 255.
      expect(
        schema.safeParse({
          ...baseInput,
          metadata: {
            optionSchema: [{ title: '-'.repeat(200), values: [] }],
          },
        }).success,
      ).toBe(true)

      // 256 dashes exceed label max 255.
      expect(
        schema.safeParse({
          ...baseInput,
          metadata: {
            optionSchema: [{ title: '-'.repeat(256), values: [] }],
          },
        }).success,
      ).toBe(false)
    })

    it('keeps valid legacy metadata, non-array metadata.optionSchema, and normal optionSchema unchanged', () => {
      expect(
        schema.safeParse({
          ...baseInput,
          metadata: {
            optionSchema: [
              { title: 'Color', values: [{ label: 'Dark Blue' }, { label: 'a---b' }] },
            ],
          },
        }).success,
      ).toBe(true)

      expect(
        schema.safeParse({
          ...baseInput,
          metadata: { optionSchema: 'not-an-array', customNote: 'x'.repeat(500) },
        }).success,
      ).toBe(true)

      expect(
        schema.safeParse({
          ...baseInput,
          optionSchema: {
            options: [
              {
                code: 'color',
                label: 'Color',
                inputType: 'select',
                choices: [{ code: 'dark-blue', label: 'Dark Blue' }],
              },
            ],
          },
        }).success,
      ).toBe(true)

      expect(
        schema.safeParse({
          ...baseInput,
          optionSchema: {
            options: Array.from({ length: 65 }, (_, i) => ({
              code: `opt-${i}`,
              label: `Option ${i}`,
              inputType: 'select',
            })),
          },
        }).success,
      ).toBe(false)
    })
  },
)
