import { readFileSync } from 'node:fs'
import { join } from 'node:path'

it('reserves room for each price kind and keeps the input inside its column', () => {
  const page = readFileSync(join(__dirname, '../page.tsx'), 'utf8')
  expect(page).toMatch(/<table[^>]+table-auto/)
  expect(page).toMatch(/<th key=\{kind.id\}[^>]+min-w-48/)
  expect(page).toMatch(/<Input\s+type="number"\s+value=\{variant.prices[\s\S]*?className="min-w-0 flex-1"/)
})
