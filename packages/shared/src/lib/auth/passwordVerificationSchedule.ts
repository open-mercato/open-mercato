import { z } from 'zod'

const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
const nativeUint = z.number().int().min(1).max(0xffffffff)
const argon2ProfileSchema = z.object({
  algorithm: z.literal('argon2id'),
  version: z.union([z.literal(16), z.literal(19)]),
  memoryCost: nativeUint.min(8),
  timeCost: nativeUint,
  parallelism: z.number().int().min(1).max(0xffffff),
  saltLength: nativeUint.min(8),
  outputLength: nativeUint.min(4),
}).strict().refine((profile) => profile.memoryCost >= 8 * profile.parallelism)
const bcryptProfileSchema = z.object({
  algorithm: z.literal('bcrypt'),
  cost: z.number().int().min(4).max(31),
}).strict()

export const passwordVerificationScheduleSchema = z.object({
  profiles: z.array(z.union([argon2ProfileSchema, bcryptProfileSchema])).min(1),
  budgets: z.object({
    maxProfileCount: positive,
    maxMemoryKiB: positive,
    maxWorkKiBPasses: positive,
    maxBcryptWork: positive,
    maxSaltLength: positive,
    maxOutputLength: positive,
    maxConcurrentMemoryKiB: positive,
    maxConcurrency: z.number().int().min(1).max(256),
    maxQueue: z.number().int().min(0).max(100_000),
  }).strict(),
}).strict()

export type PasswordVerificationSchedule = z.infer<typeof passwordVerificationScheduleSchema>
export type PasswordVerificationProfile = PasswordVerificationSchedule['profiles'][number]

export function verificationProfileKey(profile: PasswordVerificationProfile | (Omit<Extract<PasswordVerificationProfile, { algorithm: 'argon2id' }>, 'version'> & { version: number })): string {
  return profile.algorithm === 'bcrypt'
    ? `bcrypt:${profile.cost}`
    : `argon2id:${profile.version}:${profile.memoryCost}:${profile.timeCost}:${profile.parallelism}:${profile.saltLength}:${profile.outputLength}`
}

export function validateVerificationSchedule(
  input: PasswordVerificationSchedule,
  creationProfiles: PasswordVerificationProfile[],
): PasswordVerificationSchedule {
  const schedule = passwordVerificationScheduleSchema.parse(input)
  const keys = schedule.profiles.map(verificationProfileKey)
  const argon2Profiles = schedule.profiles.filter((profile) => profile.algorithm === 'argon2id')
  const maxMemory = argon2Profiles.reduce((maximum, profile) => Math.max(maximum, profile.memoryCost), 0)
  const work = argon2Profiles.reduce((sum, profile) => sum + BigInt(profile.memoryCost) * BigInt(profile.timeCost), 0n)
  const bcryptWork = schedule.profiles.reduce((sum, profile) => sum + (profile.algorithm === 'bcrypt' ? 2 ** profile.cost : 0), 0)
  const budgets = schedule.budgets
  if (
    new Set(keys).size !== keys.length
    || creationProfiles.some((profile) => !keys.includes(verificationProfileKey(profile)))
    || keys.length > budgets.maxProfileCount
    || maxMemory > budgets.maxMemoryKiB
    || BigInt(maxMemory) * BigInt(budgets.maxConcurrency) > BigInt(budgets.maxConcurrentMemoryKiB)
    || 3n * work > BigInt(budgets.maxWorkKiBPasses)
    || 3 * bcryptWork > budgets.maxBcryptWork
    || argon2Profiles.some((profile) => profile.saltLength > budgets.maxSaltLength || profile.outputLength > budgets.maxOutputLength)
  ) throw new Error('[internal] Invalid password verification schedule: duplicate/missing creation profile or exceeded operator budget')
  schedule.profiles.sort((left, right) => {
    const leftKey = verificationProfileKey(left)
    const rightKey = verificationProfileKey(right)
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
  })
  return schedule
}
