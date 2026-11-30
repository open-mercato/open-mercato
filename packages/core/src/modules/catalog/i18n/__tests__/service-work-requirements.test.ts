import de from '../de.json'
import en from '../en.json'
import es from '../es.json'
import ko from '../ko.json'
import pl from '../pl.json'

const descriptionKey = 'catalog.services.work.description'

describe('Catalog Services work requirements helper text', () => {
  it.each([
    ['de', de, 'Fügen Sie die Teams, Rollen, Personen oder Ressourcen hinzu, die Sie für diese Dienstleistung benötigen. Geben Sie für jeden Eintrag einen Anteil oder eine feste Stundenzahl an.'],
    ['en', en, 'Add the teams, roles, people, or resources needed to deliver this service. For each, specify a share of the work or a fixed number of hours.'],
    ['es', es, 'Añade los equipos, roles, personas o recursos necesarios para prestar este servicio. Para cada uno, indica su parte del trabajo o un número fijo de horas.'],
    ['ko', ko, '이 서비스를 제공하는 데 필요한 팀, 역할, 담당자 또는 리소스를 추가하세요. 각 항목에 작업 비율이나 고정 시간 수를 지정하세요.'],
    ['pl', pl, 'Dodaj zespoły, role, osoby lub zasoby potrzebne do realizacji usługi. Dla każdej pozycji określ udział w pracy lub stałą liczbę godzin.'],
  ] as const)('explains what to add and how to allocate the work in %s', (_locale, messages, expectedDescription) => {
    expect(messages[descriptionKey]).toBe(expectedDescription)
  })
})
