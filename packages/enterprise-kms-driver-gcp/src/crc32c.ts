/**
 * Pure Castagnoli CRC32C implementation (polynomial 0x82F63B78, RFC 3720 / Google Cloud KMS
 * data integrity guideline). Standard vector: crc32c(Buffer.from('123456789')) === 0xe3069283.
 */
const CRC32C_POLYNOMIAL = 0x82f63b78
const TABLE = new Uint32Array(256)

for (let i = 0; i < 256; i += 1) {
  let c = i
  for (let bit = 0; bit < 8; bit += 1) {
    c = (c & 1) !== 0 ? CRC32C_POLYNOMIAL ^ (c >>> 1) : c >>> 1
  }
  TABLE[i] = c >>> 0
}

export function crc32c(input: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < input.length; i += 1) {
    crc = TABLE[(crc ^ input[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}
