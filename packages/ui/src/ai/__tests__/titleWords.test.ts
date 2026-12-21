import { titleWords } from '../titleWords'

describe('titleWords', () => {
  it.each([
    ['customers - list people', 'Customers - List People'],
    ['find selected company - load deals', 'Find Selected Company - Load Deals'],
    ['pobranie szczegółów firmy i powiązanych rekordów', 'Pobranie Szczegółów Firmy I Powiązanych Rekordów'],
    ['pobranie ostatnich aktywności', 'Pobranie Ostatnich Aktywności'],
    ['überprüfung der größe', 'Überprüfung Der Größe'],
    ['načtení údajů', 'Načtení Údajů'],
    ['l’équipe d’été', 'L’équipe D’été'],
    ["don't stop", "Don't Stop"],
    ['étape suivante', 'Étape Suivante'],
    ['step 2b of 3', 'Step 2b Of 3'],
    ['already Title Case', 'Already Title Case'],
  ])('%p -> %p', (input, expected) => {
    expect(titleWords(input)).toBe(expected)
  })
})
