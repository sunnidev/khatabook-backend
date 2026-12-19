// Offline only. No import from the HTTP application or migration at runtime.
import pg from 'pg';
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { createInterface } from 'node:readline';
import { email as mailbox, newPassword } from '../src/modules/auth/password.ts';
import { acceptedStep, seal } from '../src/modules/platform/factors.ts';

function base32(bytes) {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits
    .match(/.{5}/g)
    .map((s) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(s, 2)])
    .join('');
}
export async function enroll({
  connectionString,
  key,
  email,
  password,
  role,
  recoveryCode,
  confirm,
}) {
  if (
    process.env.NODE_ENV === 'production' ||
    !/^postgres(?:ql)?:\/\/kf_migrator:[^@]+@127\.0\.0\.1:\d+\/[\w-]+$/.test(connectionString) ||
    !/^[a-f0-9]{64}$/.test(key)
  )
    throw Error('Isolated provisioning only');
  email = mailbox.parse(email);
  password = newPassword.parse(password);
  if (
    !email.endsWith('.test') ||
    !['Super Admin', 'Observer', 'Editor', 'Publisher'].includes(role)
  )
    throw Error('Synthetic identity required');
  const db = new pg.Client({ connectionString });
  const material = Buffer.from(key, 'hex');
  const digest = (id, code) =>
    createHmac('sha256', material)
      .update('recovery:' + id + ':' + code)
      .digest('hex');
  const req = randomUUID();
  await db.connect();
  try {
    await db.query('BEGIN');
    const previous = (
      await db.query(
        'SELECT id,password_hash FROM users WHERE email=$1 AND disabled_at IS NULL AND verified_at IS NOT NULL AND EXISTS(SELECT 1 FROM platform_assignments WHERE user_id=users.id) FOR UPDATE',
        [email],
      )
    ).rows[0];
    const id = previous?.id ?? randomUUID();
    const record = (action, outcome) =>
      db.query(
        "INSERT INTO platform_audit(actor_id,action,resource,resource_id,request_id,outcome) VALUES($1,$2,'operator',$3,$4,$5)",
        [previous?.id ?? null, action, id, req, outcome],
      );
    if (recoveryCode !== undefined) {
      if (
        !previous ||
        !(await verify(previous.password_hash, password)) ||
        !(
          await db.query(
            'UPDATE operator_recovery_codes SET consumed_at=clock_timestamp() WHERE user_id=$1 AND digest=$2 AND consumed_at IS NULL',
            [id, digest(id, recoveryCode)],
          )
        ).rowCount
      ) {
        await record('RECOVERY', 'DENIED');
        await db.query('COMMIT');
        throw Error('Invalid proof');
      }
    } else if (previous) {
      throw Error('Already enrolled');
    }
    const seed = randomBytes(20);
    const proof = await confirm({ enrollment: base32(seed) });
    const counter = acceptedStep(seed, proof);
    if (counter === undefined) {
      await db.query('ROLLBACK');
      await record('ENROLL_MFA', 'DENIED');
      throw Error('Invalid proof');
    }
    if (!previous) {
      const verifier = await hash(password, {
        algorithm: 2,
        memoryCost: 32768,
        timeCost: 3,
        parallelism: 1,
        outputLen: 32,
        salt: randomBytes(16),
      });
      await db.query(
        'INSERT INTO users(id,email,password_hash,verified_at) VALUES($1,$2,$3,clock_timestamp())',
        [id, email, verifier],
      );
      const assigned = await db.query(
        'INSERT INTO platform_roles(name) VALUES($1) ON CONFLICT(name) DO NOTHING RETURNING id',
        [role],
      );
      const roleId =
        assigned.rows[0]?.id ??
        (await db.query('SELECT id FROM platform_roles WHERE name=$1', [role])).rows[0].id;
      if (assigned.rowCount || role === 'Super Admin') {
        const codes =
          {
            Observer: ['platform.analytics.read'],
            Editor: ['platform.announcements.read', 'platform.announcements.create'],
            Publisher: ['platform.announcements.read', 'platform.announcements.approve'],
          }[role] ?? null;
        await db.query(
          "INSERT INTO platform_grants(role_id,permission_id) SELECT $1,id FROM permissions WHERE scope='PLATFORM' AND code NOT LIKE 'platform.support.%' AND ($2::text[] IS NULL OR code=ANY($2)) ON CONFLICT(role_id,permission_id) DO NOTHING",
          [roleId, codes],
        );
      }
      await db.query('INSERT INTO platform_assignments(user_id,role_id) VALUES ($1,$2)', [
        id,
        roleId,
      ]);
      await record('PROVISION', 'ALLOWED');
    } else {
      await db.query(
        'UPDATE platform_sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL',
        [id],
      );
      await db.query(
        'UPDATE operator_recovery_codes SET consumed_at=clock_timestamp() WHERE user_id=$1 AND consumed_at IS NULL',
        [id],
      );
      await record('RECOVERY', 'ALLOWED');
    }
    await db.query(
      'INSERT INTO operator_mfa_factors(user_id,encrypted_secret,confirmed_at,last_counter) VALUES($1,$2,clock_timestamp(),$3) ON CONFLICT(user_id) DO UPDATE SET encrypted_secret=EXCLUDED.encrypted_secret, confirmed_at=EXCLUDED.confirmed_at,last_counter=EXCLUDED.last_counter',
      [id, seal(material, id, seed), counter],
    );
    const codes = Array.from({ length: 8 }, () => randomBytes(20).toString('base64url'));
    for (const code of codes)
      await db.query('INSERT INTO operator_recovery_codes(user_id,digest) VALUES($1,$2)', [
        id,
        digest(id, code),
      ]);
    await record('ENROLL_MFA', 'ALLOWED');
    await db.query('COMMIT');
    return { id, codes };
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    if (process.stdin.isTTY) throw Error('Use a protected input pipe');
    const input = rl[Symbol.asyncIterator]();
    const fields = JSON.parse((await input.next()).value);
    const result = await enroll({
      ...fields,
      connectionString: process.env.OPERATOR_PROVISION_DATABASE_URL,
      key: process.env.PLATFORM_FACTOR_KEY,
      confirm: async ({ enrollment }) => {
        process.stdout.write(JSON.stringify({ enrollment }) + '\n');
        return (await input.next()).value;
      },
    });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    console.error('Operator enrollment denied');
    process.exitCode = 1;
  } finally {
    rl.close();
  }
}
