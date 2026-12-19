import { readFileSync } from 'node:fs'
import { join } from 'node:path'

it('closes the current create or edit form locally without returning to the same URL', () => {
  const page = readFileSync(join(__dirname, '../backend/processes/definitions/page.tsx'), 'utf8')
  expect(page).toContain('type="button" variant="outline" onClick={closeForm}')
  expect(page).toContain('setForm((current) => current === form ? null : current)')
  expect(page).not.toContain('cancelHref="/backend/processes/definitions"')
})
