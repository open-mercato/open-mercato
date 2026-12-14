import fs from 'node:fs'
import path from 'node:path'

const fieldEditorFiles = [
  'src/modules/workflows/components/fields/ActivityArrayEditor.tsx',
  'src/modules/workflows/components/fields/BusinessRuleConditionsEditor.tsx',
  'src/modules/workflows/components/fields/FormFieldArrayEditor.tsx',
  'src/modules/workflows/components/fields/MappingArrayEditor.tsx',
  'src/modules/workflows/components/fields/StartPreConditionsEditor.tsx',
  'src/modules/workflows/components/fields/WorkflowSelectorField.tsx',
]

const tailwindColorFamilies = [
  'slate',
  'gray',
  'zinc',
  'neutral',
  'stone',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
].join('|')

const hardcodedTailwindColorShadePattern = new RegExp(
  "(?:^|[\\s\"'`])(?:[\\w-]+:)*(?:[\\w-]+-)?(?:" +
    tailwindColorFamilies +
    ')-\\d{2,3}(?:\\b|/)',
)

const forbiddenPatterns: Array<{ label: string; pattern: RegExp }> = [
  { label: 'hardcoded color shade', pattern: hardcodedTailwindColorShadePattern },
  { label: 'theme-blind surface', pattern: /(?:^|[\s"'`])(?:[\w-]+:)*bg-(?:white|black)(?:\b|\/)/ },
]

function findViolations(filePath: string) {
  const source = fs.readFileSync(path.join(process.cwd(), filePath), 'utf8')
  return source.split('\n').flatMap((line, index) =>
    forbiddenPatterns
      .filter(({ pattern }) => pattern.test(line))
      .map(({ label }) => `${filePath}:${index + 1} ${label}: ${line.trim()}`),
  )
}

describe('workflow field editors follow the active theme', () => {
  test.each(fieldEditorFiles)('%s uses semantic DS tokens instead of light-only colours', (filePath) => {
    expect(findViolations(filePath)).toEqual([])
  })
})
