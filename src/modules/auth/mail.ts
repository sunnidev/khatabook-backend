import type { AuthConfig } from '../../config/auth.ts';
export type Purpose = 'VERIFY' | 'RESET' | 'INVITE';
export interface Notice {
  email: string;
  purpose: Purpose;
  proof: string;
}
export type Transport = (notice: Notice) => Promise<void>;

// Development catcher only. No provider, redirects, storage or automatic retries.
export function localMail(c: AuthConfig): Transport {
  return async (notice) => {
    const r = await fetch('http://127.0.0.1:' + c.AUTH_LOCAL_MAIL_PORT + '/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(notice),
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    await r.body?.cancel();
    if (!r.ok) throw Error('Delivery failed');
  };
}
export function dispatcher(send: Transport, onFailure: () => void) {
  const pending = new Set<Promise<void>>();
  return {
    deliver(notice: Notice | undefined) {
      if (!notice) return;
      if (pending.size >= 16) {
        onFailure();
        return;
      }
      const work = Promise.resolve()
        .then(() => send(notice))
        .catch(onFailure)
        .finally(() => pending.delete(work));
      pending.add(work);
    },
    close: async () => {
      await Promise.allSettled(pending);
    },
  };
}
export type Delivery = ReturnType<typeof dispatcher>;
