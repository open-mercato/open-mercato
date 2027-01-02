import { randomInt } from 'node:crypto'
import { compare, hash } from 'bcryptjs'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

const BCRYPT_COST = 10
const TEST_BCRYPT_COST = 4
const OTP_MIN = 0
const OTP_MAX_EXCLUSIVE = 1_000_000

function resolveBcryptCost(): number {
  const allowTestCost =
    process.env.NODE_ENV !== 'production' ||
    parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)
  if (allowTestCost && parseBooleanWithDefault(process.env.OM_TEST_MODE, false)) {
    return TEST_BCRYPT_COST
  }

  return BCRYPT_COST
}

export function generateOtpCode(): string {
  return String(randomInt(OTP_MIN, OTP_MAX_EXCLUSIVE)).padStart(6, '0')
}

export async function hashOtpCode(code: string): Promise<string> {
  return hash(code, resolveBcryptCost())
}

export async function verifyOtpCode(input: string, expectedHash: string): Promise<boolean> {
  return compare(input, expectedHash)
}
