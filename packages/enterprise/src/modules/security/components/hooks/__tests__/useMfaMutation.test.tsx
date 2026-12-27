/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useOptionalSudoChallenge } from '../useSudoChallenge'
import { useMfaMutation } from '../useMfaMutation'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn(), readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({ raiseCrudError: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({ useGuardedMutation: jest.fn() }))
jest.mock('../useSudoChallenge', () => ({ useOptionalSudoChallenge: jest.fn() }))
const requireSudo = jest.fn()
const runMutation = jest.fn(({ operation }: { operation: () => Promise<unknown> }) => operation())
const retryLastMutation = jest.fn()

describe('MFA client sudo retry', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(useGuardedMutation).mockReturnValue({ runMutation, retryLastMutation } as never)
    jest.mocked(useOptionalSudoChallenge).mockReturnValue({ requireSudo, isSudoActive: false })
    jest.mocked(raiseCrudError).mockRejectedValue(new Error('[internal] original rejection'))
  })

  test('compelled first enrollment succeeds without opening a sudo challenge', async () => {
    jest.mocked(apiCall).mockResolvedValue({ ok: true, status: 200, result: { ok: true } } as never)
    const { result } = renderHook(() => useMfaMutation())
    await act(async () => { await expect(result.current('/api/security/mfa/provider/totp', { method: 'PUT' })).resolves.toEqual({ ok: true }) })
    expect(requireSudo).not.toHaveBeenCalled()
    expect(readApiResultOrThrow).not.toHaveBeenCalled()
  })

  test('retries only sudo_required with the self-management token and original body', async () => {
    jest.mocked(apiCall).mockResolvedValue({ ok: false, status: 403, result: { error: 'sudo_required' } } as never)
    requireSudo.mockResolvedValue('sudo-token')
    jest.mocked(readApiResultOrThrow).mockResolvedValue({ ok: true })
    const { result } = renderHook(() => useMfaMutation())
    await act(async () => { await result.current('/api/security/mfa/provider/totp', { method: 'PUT', body: '{"setupId":"pending"}' }) })
    const [, initial] = jest.mocked(apiCall).mock.calls[0]
    expect(new Headers(initial?.headers).get('x-om-forbidden-redirect')).toBe('0')
    expect(requireSudo).toHaveBeenCalledWith('security.mfa.self.manage')
    const [, retry] = jest.mocked(readApiResultOrThrow).mock.calls[0]
    expect(retry?.method).toBe('PUT')
    expect(retry?.body).toBe('{"setupId":"pending"}')
    expect((retry?.headers as Headers).get('x-sudo-token')).toBe('sudo-token')
  })

  test.each(['sudo_required', 'Forbidden'])('cancellation or unrelated %s rejection never retries a mutation', async (error) => {
    jest.mocked(apiCall).mockResolvedValue({ ok: false, status: 403, result: { error }, response: {} } as never)
    requireSudo.mockResolvedValue(null)
    const { result } = renderHook(() => useMfaMutation())
    await act(async () => {
      await expect(result.current('/api/security/mfa/recovery-codes/regenerate', { method: 'POST' })).rejects.toThrow(
        error === 'sudo_required' ? 'security.admin.sudo.flash.cancelled' : 'original rejection',
      )
    })
    expect(readApiResultOrThrow).not.toHaveBeenCalled()
    expect(requireSudo).toHaveBeenCalledTimes(error === 'sudo_required' ? 1 : 0)
  })

  test('runs method removal through one guard with the original provider context', async () => {
    jest.mocked(apiCall).mockResolvedValue({ ok: true, status: 200, result: { ok: true } } as never)
    const { result } = renderHook(() => useMfaMutation('security-mfa-provider:totp'))
    const payload = { providerType: 'totp', methodId: 'totp-1' }
    await act(async () => { await result.current('/api/security/mfa/methods/totp-1', { method: 'DELETE' }, payload) })
    expect(useGuardedMutation).toHaveBeenCalledWith(expect.objectContaining({ contextId: 'security-mfa-provider:totp' }))
    expect(runMutation).toHaveBeenCalledTimes(1)
    expect(runMutation).toHaveBeenCalledWith(expect.objectContaining({
      context: { ...payload, retryLastMutation },
      mutationPayload: payload,
    }))
  })

  test('works without SudoProvider in portal MFA flows', async () => {
    jest.mocked(useGuardedMutation).mockReturnValue({ runMutation, retryLastMutation } as never)
    jest.mocked(useOptionalSudoChallenge).mockReturnValue(null)
    jest.mocked(readApiResultOrThrow).mockResolvedValue({ ok: true })
    const { result } = renderHook(() => useMfaMutation())
    await act(async () => { await expect(result.current('/api/security/portal/mfa/provider/totp', { method: 'PUT' })).resolves.toEqual({ ok: true }) })
    expect(requireSudo).not.toHaveBeenCalled()
    expect(readApiResultOrThrow).toHaveBeenCalledWith('/api/security/portal/mfa/provider/totp', { method: 'PUT' })
  })
})
