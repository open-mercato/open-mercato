/**
 * Pure-JS SipHash-2-4 / SipHash-2-4-128 and 64-byte HyperLogLog (p = 6, m = 64).
 *
 * Hot-path rate-limit ingestion uses 32-bit paired arithmetic for SipHash-2-4
 * (~30 ns/event, zero OpenSSL/HMAC overhead) so every overrun updates the
 * 64-byte HLL unsampled while keeping multi-pod `apm_merge_hll` unbiased.
 */

export const HLL_PRECISION = 6
export const HLL_REGISTERS = 1 << HLL_PRECISION // 64
const HLL_ALPHA_64 = 0.709

const textEncoder = new TextEncoder()

export type SipHash64Result = {
  hi: number
  lo: number
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0)
    | ((bytes[offset + 1] ?? 0) << 8)
    | ((bytes[offset + 2] ?? 0) << 16)
    | ((bytes[offset + 3] ?? 0) << 24)
  ) >>> 0
}

function toHex8(value: number): string {
  return (value >>> 0).toString(16).padStart(8, '0')
}

function runSipHashCore(
  key16: Uint8Array,
  message: Uint8Array,
  output128: boolean,
): { hi0: number; lo0: number; hi1: number; lo1: number } {
  const k0Lo = readU32LE(key16, 0)
  const k0Hi = readU32LE(key16, 4)
  const k1Lo = readU32LE(key16, 8)
  const k1Hi = readU32LE(key16, 12)

  // Initial state constants: "somepseu", "dorandom", "lygenera", "tedbytes"
  let v0Hi = (k0Hi ^ 0x736f6d65) >>> 0
  let v0Lo = (k0Lo ^ 0x70736575) >>> 0
  let v1Hi = (k1Hi ^ 0x646f7261) >>> 0
  let v1Lo = (k1Lo ^ 0x6e646f6d) >>> 0
  let v2Hi = (k0Hi ^ 0x6c796765) >>> 0
  let v2Lo = (k0Lo ^ 0x6e657261) >>> 0
  let v3Hi = (k1Hi ^ 0x74656462) >>> 0
  let v3Lo = (k1Lo ^ 0x79746573) >>> 0

  if (output128) {
    v1Lo = (v1Lo ^ 0xee) >>> 0
  }

  const sipRound = (): void => {
    // v0 += v1; v1 = rotl(v1, 13); v1 ^= v0; v0 = rotl(v0, 32);
    let sumLo = v0Lo + v1Lo
    v0Lo = sumLo >>> 0
    v0Hi = (v0Hi + v1Hi + (sumLo >= 0x100000000 ? 1 : 0)) >>> 0

    let nHi = ((v1Hi << 13) | (v1Lo >>> 19)) >>> 0
    let nLo = ((v1Lo << 13) | (v1Hi >>> 19)) >>> 0
    v1Hi = (nHi ^ v0Hi) >>> 0
    v1Lo = (nLo ^ v0Lo) >>> 0

    const tmp0 = v0Hi
    v0Hi = v0Lo
    v0Lo = tmp0

    // v2 += v3; v3 = rotl(v3, 16); v3 ^= v2;
    sumLo = v2Lo + v3Lo
    v2Lo = sumLo >>> 0
    v2Hi = (v2Hi + v3Hi + (sumLo >= 0x100000000 ? 1 : 0)) >>> 0

    nHi = ((v3Hi << 16) | (v3Lo >>> 16)) >>> 0
    nLo = ((v3Lo << 16) | (v3Hi >>> 16)) >>> 0
    v3Hi = (nHi ^ v2Hi) >>> 0
    v3Lo = (nLo ^ v2Lo) >>> 0

    // v0 += v3; v3 = rotl(v3, 21); v3 ^= v0;
    sumLo = v0Lo + v3Lo
    v0Lo = sumLo >>> 0
    v0Hi = (v0Hi + v3Hi + (sumLo >= 0x100000000 ? 1 : 0)) >>> 0

    nHi = ((v3Hi << 21) | (v3Lo >>> 11)) >>> 0
    nLo = ((v3Lo << 21) | (v3Hi >>> 11)) >>> 0
    v3Hi = (nHi ^ v0Hi) >>> 0
    v3Lo = (nLo ^ v0Lo) >>> 0

    // v2 += v1; v1 = rotl(v1, 17); v1 ^= v2; v2 = rotl(v2, 32);
    sumLo = v2Lo + v1Lo
    v2Lo = sumLo >>> 0
    v2Hi = (v2Hi + v1Hi + (sumLo >= 0x100000000 ? 1 : 0)) >>> 0

    nHi = ((v1Hi << 17) | (v1Lo >>> 15)) >>> 0
    nLo = ((v1Lo << 17) | (v1Hi >>> 15)) >>> 0
    v1Hi = (nHi ^ v2Hi) >>> 0
    v1Lo = (nLo ^ v2Lo) >>> 0

    const tmp2 = v2Hi
    v2Hi = v2Lo
    v2Lo = tmp2
  }

  const len = message.length
  const fullEnd = len - (len & 7)
  for (let offset = 0; offset < fullEnd; offset += 8) {
    const mLo = readU32LE(message, offset)
    const mHi = readU32LE(message, offset + 4)
    v3Lo = (v3Lo ^ mLo) >>> 0
    v3Hi = (v3Hi ^ mHi) >>> 0
    sipRound()
    sipRound()
    v0Lo = (v0Lo ^ mLo) >>> 0
    v0Hi = (v0Hi ^ mHi) >>> 0
  }

  let bHi = ((len & 0xff) << 24) >>> 0
  let bLo = 0
  const rem = len - fullEnd
  switch (rem) {
    case 7:
      bHi = (bHi | ((message[fullEnd + 6] ?? 0) << 16)) >>> 0
    // fallthrough
    case 6:
      bHi = (bHi | ((message[fullEnd + 5] ?? 0) << 8)) >>> 0
    // fallthrough
    case 5:
      bHi = (bHi | (message[fullEnd + 4] ?? 0)) >>> 0
    // fallthrough
    case 4:
      bLo = (bLo | ((message[fullEnd + 3] ?? 0) << 24)) >>> 0
    // fallthrough
    case 3:
      bLo = (bLo | ((message[fullEnd + 2] ?? 0) << 16)) >>> 0
    // fallthrough
    case 2:
      bLo = (bLo | ((message[fullEnd + 1] ?? 0) << 8)) >>> 0
    // fallthrough
    case 1:
      bLo = (bLo | (message[fullEnd] ?? 0)) >>> 0
    // fallthrough
    default:
      break
  }

  v3Lo = (v3Lo ^ bLo) >>> 0
  v3Hi = (v3Hi ^ bHi) >>> 0
  sipRound()
  sipRound()
  v0Lo = (v0Lo ^ bLo) >>> 0
  v0Hi = (v0Hi ^ bHi) >>> 0

  v2Lo = (v2Lo ^ (output128 ? 0xee : 0xff)) >>> 0
  sipRound()
  sipRound()
  sipRound()
  sipRound()

  const hi0 = (v0Hi ^ v1Hi ^ v2Hi ^ v3Hi) >>> 0
  const lo0 = (v0Lo ^ v1Lo ^ v2Lo ^ v3Lo) >>> 0

  if (!output128) {
    return { hi0, lo0, hi1: 0, lo1: 0 }
  }

  v1Lo = (v1Lo ^ 0xdd) >>> 0
  sipRound()
  sipRound()
  sipRound()
  sipRound()

  const hi1 = (v0Hi ^ v1Hi ^ v2Hi ^ v3Hi) >>> 0
  const lo1 = (v0Lo ^ v1Lo ^ v2Lo ^ v3Lo) >>> 0
  return { hi0, lo0, hi1, lo1 }
}

export function sipHash24Parts(key16: Uint8Array, message: Uint8Array | string): SipHash64Result {
  const bytes = typeof message === 'string' ? textEncoder.encode(message) : message
  const { hi0, lo0 } = runSipHashCore(key16, bytes, false)
  return { hi: hi0, lo: lo0 }
}

export function sipHash24(key16: Uint8Array, message: Uint8Array | string): bigint {
  const { hi, lo } = sipHash24Parts(key16, message)
  return (BigInt(hi) << 32n) | BigInt(lo)
}

export function sipHash24_128Hex(key16: Uint8Array, message: Uint8Array | string): string {
  const bytes = typeof message === 'string' ? textEncoder.encode(message) : message
  const { hi0, lo0, hi1, lo1 } = runSipHashCore(key16, bytes, true)
  return `${toHex8(hi0)}${toHex8(lo0)}${toHex8(hi1)}${toHex8(lo1)}`
}

export function createEmptyHll(): Uint8Array {
  return new Uint8Array(HLL_REGISTERS)
}

export function addHashPartsToHll(registers: Uint8Array, hi: number, lo: number): void {
  const idx = (hi >>> 26) & (HLL_REGISTERS - 1)
  const remHi = hi & 0x03ffffff
  let rho: number
  if (remHi !== 0) {
    rho = Math.clz32(remHi) - 6 + 1
  } else if (lo !== 0) {
    rho = 26 + Math.clz32(lo) + 1
  } else {
    rho = 59
  }
  if (rho > (registers[idx] ?? 0)) {
    registers[idx] = rho
  }
}

export function addStringToHll(registers: Uint8Array, key16: Uint8Array, value: string): void {
  const { hi, lo } = sipHash24Parts(key16, value)
  addHashPartsToHll(registers, hi, lo)
}

export function mergeHllInPlace(target: Uint8Array, source: Uint8Array | null | undefined): void {
  if (!source || source.length !== HLL_REGISTERS) return
  for (let i = 0; i < HLL_REGISTERS; i += 1) {
    const val = source[i] ?? 0
    if (val > (target[i] ?? 0)) {
      target[i] = val
    }
  }
}

export function mergeHll(
  a: Uint8Array | null | undefined,
  b: Uint8Array | null | undefined,
): Uint8Array {
  const out = createEmptyHll()
  mergeHllInPlace(out, a)
  mergeHllInPlace(out, b)
  return out
}

export function decodeHllBytea(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    if (raw.length === HLL_REGISTERS) {
      return new Uint8Array(raw)
    }
    return createEmptyHll()
  }
  if (typeof raw === 'string') {
    const cleaned = raw.startsWith('\\x') || raw.startsWith('0x') ? raw.slice(2) : raw
    if (cleaned.length === HLL_REGISTERS * 2 && /^[0-9a-f]+$/i.test(cleaned)) {
      const buf = Buffer.from(cleaned, 'hex')
      if (buf.length === HLL_REGISTERS) {
        return new Uint8Array(buf)
      }
    }
  }
  return createEmptyHll()
}

export function estimateHllCardinality(registers: Uint8Array | null | undefined): number {
  if (!registers || registers.length !== HLL_REGISTERS) return 0
  let sum = 0
  let zeros = 0
  for (let i = 0; i < HLL_REGISTERS; i += 1) {
    const r = registers[i] ?? 0
    if (r === 0) zeros += 1
    sum += 2 ** (-r)
  }
  if (zeros === HLL_REGISTERS) return 0
  const rawEstimate = (HLL_ALPHA_64 * HLL_REGISTERS * HLL_REGISTERS) / sum
  if (rawEstimate <= 2.5 * HLL_REGISTERS && zeros > 0) {
    return Math.round(HLL_REGISTERS * Math.log(HLL_REGISTERS / zeros))
  }
  return Math.round(rawEstimate)
}

export class Hll64 {
  readonly registers: Uint8Array

  constructor(initial?: Uint8Array | null) {
    this.registers = initial && initial.length === HLL_REGISTERS ? new Uint8Array(initial) : createEmptyHll()
  }

  addKeyed(key16: Uint8Array, value: string): void {
    addStringToHll(this.registers, key16, value)
  }

  merge(other: Hll64 | Uint8Array | null | undefined): void {
    mergeHllInPlace(this.registers, other instanceof Hll64 ? other.registers : other)
  }

  estimate(): number {
    return estimateHllCardinality(this.registers)
  }

  toBuffer(): Uint8Array {
    return new Uint8Array(this.registers)
  }
}
