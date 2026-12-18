import type { AuthConfig } from '../../config/auth.ts';
import type { Identity, Store } from '../../infrastructure/database/identity.ts';
import { ApplicationError } from '../../shared/problems.ts';
import type { Delivery, Purpose } from './mail.ts';
import { secret, type Tokens } from './tokens.ts';
import type { passwordService } from './password.ts';
export type Passwords = ReturnType<typeof passwordService>;

export function accounts(
  c: AuthConfig,
  store: Store,
  tokens: Tokens,
  passwords: Passwords,
  mail: Delivery,
) {
  async function issue(
    repo: Identity,
    id: string,
    email: string,
    purpose: Purpose,
    request: string,
  ) {
    const proof = secret();
    await repo.retire(id, purpose);
    await repo.challenge(
      id,
      purpose,
      tokens.mac(purpose, proof),
      purpose === 'VERIFY' ? c.AUTH_VERIFY_SECONDS : c.AUTH_RESET_SECONDS,
    );
    await repo.audit(
      request,
      purpose === 'VERIFY' ? 'EMAIL_VERIFICATION_REQUESTED' : 'PASSWORD_RESET_REQUESTED',
      id,
    );
    return { email, purpose, proof };
  }
  return {
    async register(email: string, password: string, request: string) {
      const hash = await passwords.encode(password);
      mail.deliver(
        await store.transaction(async (repo) => {
          const user = await repo.register(email, hash);
          if (!user) return;
          await repo.audit(request, 'USER_REGISTERED', user.id);
          return issue(repo, user.id, email, 'VERIFY', request);
        }),
      );
    },
    async resend(email: string, purpose: Purpose, request: string) {
      mail.deliver(
        await store.transaction(async (repo) => {
          const id = await repo.lookup(email);
          if (!id) return;
          const user = await repo.lock(id.id);
          if (!user || user.blocked || user.verified !== (purpose === 'RESET')) return;
          return issue(repo, user.id, email, purpose, request);
        }),
      );
    },
    async redeem(proof: string, request: string, password?: string) {
      const purpose = password === undefined ? 'VERIFY' : 'RESET';
      const digest = tokens.mac(purpose, proof);
      const hash = password === undefined ? undefined : await passwords.encode(password);
      await store.transaction(async (repo) => {
        const owner = await repo.challengeOwner(digest, purpose);
        const user = owner && (await repo.lock(owner.user_id));
        if (
          !user ||
          user.blocked ||
          user.verified !== (purpose === 'RESET') ||
          !(await repo.consume(user.id, digest, purpose))
        )
          throw new ApplicationError(400);
        if (hash) {
          await repo.replace(user.id, hash);
          await repo.revoke(user.id);
        } else await repo.confirm(user.id);
        await repo.retire(user.id, purpose);
        await repo.audit(request, hash ? 'PASSWORD_RESET_COMPLETED' : 'EMAIL_VERIFIED', user.id);
      });
    },
  };
}
