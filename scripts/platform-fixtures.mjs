import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { enroll } from './operator.mjs';
import { totp } from '../src/modules/platform/factors.ts';

export async function operators(connectionString, key) {
  if (
    !['/khataflow_phase04_test', '/khataflow_phase10_e2e'].includes(
      new URL(connectionString).pathname,
    )
  )
    throw Error('Disposable fixtures only');
  const result = [];
  for (const role of ['Super Admin', 'Observer', 'Editor', 'Publisher', 'Super Admin']) {
    const email = randomUUID() + '@example.test',
      password = randomBytes(24).toString('hex');
    let factor;
    const options = {
      connectionString,
      key,
      email,
      password,
      role,
      confirm: async ({ enrollment }) => {
        const bits = [...enrollment]
          .map((s) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(s).toString(2).padStart(5, '0'))
          .join('');
        factor = Buffer.from(bits.match(/.{8}/g).map((s) => parseInt(s, 2)));
        return totp(factor, Math.floor(Date.now() / 30000) - 1);
      },
    };
    const { id, codes } = await enroll(options);
    if (role === 'Observer') {
      const recovery = { ...options, recoveryCode: codes[0] };
      await enroll(recovery);
      await assert.rejects(enroll(recovery), /Invalid proof/);
    }
    result.push({ email, password, id, seed: factor.toString('hex') });
  }
  return result;
}
