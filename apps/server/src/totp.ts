/**
 * RFC 6238 TOTP + RFC 4226 HOTP.
 *
 * Hand-rolled on node:crypto rather than pulled from a dependency: it is ~40 lines, it is verified
 * against the RFC's own published test vectors in test/totp.test.ts, and an auth primitive with a
 * supply chain is a worse trade than an auth primitive you can read in one sitting.
 *
 * Remember what this protects. TOTP guards the *account* — console login, device enrolment,
 * fetching wrapped key blobs. It does not and cannot gate vault decryption; see docs/AUTH.md
 * §2.3 for why treating a 6-digit time-derived code as a key factor is a mistake.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export interface TotpOptions {
  digits?: number;
  /** Time step in seconds. */
  period?: number;
  algorithm?: "sha1" | "sha256" | "sha512";
}

export function generateSecret(bytes = 20): Buffer {
  return randomBytes(bytes);
}

export function toBase32(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function fromBase32(encoded: string): Buffer {
  const cleaned = encoded.toUpperCase().replace(/[\s=]/g, "");
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of cleaned) {
    const index = BASE32_ALPHABET.indexOf(ch);
    if (index < 0) throw new Error(`invalid base32 character: ${ch}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** RFC 4226 HOTP. */
export function hotp(secret: Buffer, counter: number, options: TotpOptions = {}): string {
  const digits = options.digits ?? 6;
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const digest = createHmac(options.algorithm ?? "sha1", secret).update(counterBuffer).digest();
  const offset = (digest[digest.length - 1] as number) & 0x0f;
  const binary =
    (((digest[offset] as number) & 0x7f) << 24) |
    (((digest[offset + 1] as number) & 0xff) << 16) |
    (((digest[offset + 2] as number) & 0xff) << 8) |
    ((digest[offset + 3] as number) & 0xff);

  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

export function counterFor(atMs: number, period: number): number {
  return Math.floor(atMs / 1000 / period);
}

export function totp(secret: Buffer, atMs = Date.now(), options: TotpOptions = {}): string {
  return hotp(secret, counterFor(atMs, options.period ?? 30), options);
}

export interface VerifyResult {
  valid: boolean;
  /** The step the code matched. Persist it — see the replay note below. */
  counter?: number;
}

/**
 * Verify a code, allowing ±`window` steps of clock drift.
 *
 * **Replay protection is the caller's job**: persist the returned `counter` per user and reject any
 * later code whose counter is not strictly greater. Without that, a code shoulder-surfed inside its
 * 30-second window is replayable, which defeats most of the point.
 */
export function verifyTotp(
  secret: Buffer,
  code: string,
  options: TotpOptions & { window?: number; atMs?: number; lastUsedCounter?: number } = {},
): VerifyResult {
  const period = options.period ?? 30;
  const window = options.window ?? 1;
  const current = counterFor(options.atMs ?? Date.now(), period);

  for (let offset = -window; offset <= window; offset++) {
    const counter = current + offset;
    if (options.lastUsedCounter !== undefined && counter <= options.lastUsedCounter) continue;

    const expected = Buffer.from(hotp(secret, counter, options));
    const supplied = Buffer.from(code.trim());
    if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) {
      return { valid: true, counter };
    }
  }
  return { valid: false };
}

/** `otpauth://` URI for provisioning via QR code. */
export function provisioningUri(
  secret: Buffer,
  accountName: string,
  issuer = "Obscura",
  options: TotpOptions = {},
): string {
  const params = new URLSearchParams({
    secret: toBase32(secret),
    issuer,
    algorithm: (options.algorithm ?? "sha1").toUpperCase(),
    digits: String(options.digits ?? 6),
    period: String(options.period ?? 30),
  });
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}?${params}`;
}
