import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DateTimePicker } from '../../src/backend/inputs/DateTimePicker'
import { Button } from '../../src/primitives/button'
import { TimeInput } from '../../src/backend/inputs/TimeInput'

function Harness() {
  const [time, setTime] = React.useState('00:00')
  const [calls, setCalls] = React.useState<string[]>([])
  const changeTime = (next: string) => {
    setCalls((previous) => [...previous, next])
    setTime(next)
  }
  const [date, setDate] = React.useState<Date | null>(new Date(2026, 11, 16, 0, 0))
  return (
    <I18nProvider locale="pl" dict={{}}>
      <TimeInput value={time} onChange={changeTime} hourLabel="Hour" minuteLabel="Minute" />
      <output data-testid="time">{time}</output>
      <output data-testid="calls">{JSON.stringify(calls)}</output>
      <Button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => setTime('18:47')}>Set external time</Button>
      <TimeInput value={time} onChange={changeTime} minuteStep={5} hourLabel="Step hour" minuteLabel="Step minute" />
      <DateTimePicker value={date} onChange={setDate} aria-label="Date" />
      <output data-testid="date">{date ? `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${date.getHours()}:${date.getMinutes()}` : ''}</output>
    </I18nProvider>
  )
}

createRoot(document.getElementById('app')!).render(<Harness />)
