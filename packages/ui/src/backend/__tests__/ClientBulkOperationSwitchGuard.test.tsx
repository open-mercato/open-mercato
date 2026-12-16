/** @jest-environment jsdom */

const confirmDialogMock = jest.fn()

jest.mock('../confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: confirmDialogMock,
    ConfirmDialogElement: null,
  }),
}))

import * as React from 'react'
import { act, render } from '@testing-library/react'
import { confirmOrganizationSwitch, registerOrganizationSwitchGuard } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { ClientBulkOperationSwitchGuard } from '../ClientBulkOperationSwitchGuard'
import { runClientBulkOperation } from '../utils/clientBulkOperation'

function renderGuard() {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <ClientBulkOperationSwitchGuard />
    </I18nProvider>,
  )
}

async function switchWhileFirstRowRuns(kind: 'delete' | 'update') {
  let switchAllowed: boolean | undefined
  const processed: string[] = []
  const outcome = await runClientBulkOperation(
    [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    async (row) => {
      processed.push(row.id)
      if (row.id === 'a') {
        await act(async () => {
          switchAllowed = await confirmOrganizationSwitch()
        })
      }
    },
    { kind, progress: { jobType: 'test.bulk', name: 'Bulk run' } },
  )
  return { switchAllowed, processed, outcome }
}

describe('<ClientBulkOperationSwitchGuard>', () => {
  beforeEach(() => {
    confirmDialogMock.mockReset()
  })

  it('does not ask when no bulk operation is running', async () => {
    const { unmount } = renderGuard()
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
    expect(confirmDialogMock).not.toHaveBeenCalled()
    unmount()
  })

  it('stops a running delete before its next row when the user chooses Stop and switch', async () => {
    confirmDialogMock.mockResolvedValue(true)
    const { unmount } = renderGuard()

    const { switchAllowed, processed, outcome } = await switchWhileFirstRowRuns('delete')

    expect(confirmDialogMock).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Stop deleting and switch organization?',
      confirmText: 'Stop and switch',
      cancelText: 'Keep deleting',
      variant: 'warning',
    }))
    expect(switchAllowed).toBe(true)
    expect(processed).toEqual(['a'])
    expect(outcome.stopped).toBe(true)
    unmount()
  })

  it('keeps the run going and cancels the switch when the user keeps it running', async () => {
    confirmDialogMock.mockResolvedValue(false)
    const { unmount } = renderGuard()

    const { switchAllowed, processed, outcome } = await switchWhileFirstRowRuns('update')

    expect(confirmDialogMock).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Stop the running operation and switch organization?',
      cancelText: 'Keep running',
    }))
    expect(switchAllowed).toBe(false)
    expect(processed).toEqual(['a', 'b', 'c'])
    expect(outcome.stopped).toBe(false)
    unmount()
  })

  it('keeps the run going when a later guard cancels the switch after Stop and switch', async () => {
    confirmDialogMock.mockResolvedValue(true)
    const { unmount } = renderGuard()
    const unregisterForm = registerOrganizationSwitchGuard(() => false, { priority: 10 })

    const { switchAllowed, processed, outcome } = await switchWhileFirstRowRuns('delete')

    expect(switchAllowed).toBe(false)
    expect(processed).toEqual(['a', 'b', 'c'])
    expect(outcome.stopped).toBe(false)
    unregisterForm()
    unmount()
  })

  it('allows the switch when the run finished while the user was choosing to keep it running', async () => {
    let finishRun: () => void = () => {}
    const runFinished = new Promise<void>((resolve) => { finishRun = resolve })
    confirmDialogMock.mockImplementation(async () => {
      await runFinished
      return false
    })
    const { unmount } = renderGuard()
    const run = runClientBulkOperation([{ id: 'a' }], async () => {}, { kind: 'delete' })
    let switchAllowed: boolean | undefined
    await act(async () => {
      const decision = confirmOrganizationSwitch()
      await run
      finishRun()
      switchAllowed = await decision
    })
    expect(confirmDialogMock).toHaveBeenCalled()
    expect(switchAllowed).toBe(true)
    unmount()
  })
})
