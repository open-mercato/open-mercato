import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DateTimePicker } from '../../src/backend/inputs/DateTimePicker'
import { TimeInput } from '../../src/backend/inputs/TimeInput'

function Harness() {
  const [time, setTime] = React.useState('00:00')
  const [date, setDate] = React.useState<Date | null>(new Date(2026, 11, 16, 0, 0))
  return (
    <I18nProvider locale="pl" dict={{}}>
      <TimeInput value={time} onChange={setTime} hourLabel="Hour" minuteLabel="Minute" />
      <output data-testid="time">{time}</output>
      <TimeInput value={time} onChange={setTime} minuteStep={5} hourLabel="Step hour" minuteLabel="Step minute" />
      <DateTimePicker value={date} onChange={setDate} aria-label="Date" />
      <output data-testid="date">{date ? `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${date.getHours()}:${date.getMinutes()}` : ''}</output>
    </I18nProvider>
  )
}

createRoot(document.getElementById('app')!).render(<Harness />)
