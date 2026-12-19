import {
  createHmac,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
} from 'node:crypto';

export function matches(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function totp(seed: Buffer, counter: number) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', seed).update(buf).digest();
  const n = h.readUInt32BE(h.readUInt8(h.length - 1) & 15) & 0x7fffffff;
  return String(n % 1000000).padStart(6, '0');
}

export function acceptedStep(seed: Buffer, code: string, at = Date.now()) {
  const tick = Math.floor(at / 30000);
  return [tick, tick - 1, tick + 1].find((i) => matches(totp(seed, i), code));
}

export function seal(key: Buffer, id: string, seed: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(id));
  const content = Buffer.concat([cipher.update(seed), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), content]).toString('base64url');
}

export function openFactor(key: Buffer, id: string, value: string) {
  const data = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
}
