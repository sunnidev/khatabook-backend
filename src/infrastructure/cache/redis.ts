import { Redis } from 'ioredis';
import type { Config } from '../../config/env.ts';
// One atomic fixed window. Never prolong the TTL on a rejected request.
const increment = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('PTTL', KEYS[1])}
`;
export interface Cache {
  count(this: void, key: string, windowMs: number): Promise<{ current: number; ttl: number }>;
  ready(this: void): Promise<boolean>;
  close(this: void): Promise<void>;
}
export function createCache(c: Config, onFailure: () => void): Cache {
  const redis = new Redis(c.REDIS_URL, {
    lazyConnect: true,
    connectTimeout: c.CONNECT_TIMEOUT_MS,
    commandTimeout: c.PROBE_TIMEOUT_MS,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => (attempt <= 2 ? attempt * 150 : null),
  });
  redis.on('error', onFailure);
  let closing = false;
  let connecting: Promise<void> | undefined;
  async function connect() {
    if (closing) throw Error('Closed cache');
    if (redis.status === 'wait' || redis.status === 'end') {
      connecting ??= redis.connect().finally(() => {
        connecting = undefined;
      });
    }
    await connecting;
    if (redis.status !== 'ready') throw Error('Unavailable cache');
  }
  return {
    async count(key, windowMs) {
      await connect();
      const result = await redis.eval(increment, 1, key, windowMs);
      if (
        !Array.isArray(result) ||
        !Number.isSafeInteger(result[0]) ||
        !Number.isSafeInteger(result[1]) ||
        Number(result[0]) < 1 ||
        Number(result[1]) < 0
      )
        throw Error('Unexpected counter result');
      return { current: Number(result[0]), ttl: Number(result[1]) };
    },
    async ready() {
      if (closing) return false;
      await connect();
      return (await redis.ping()) === 'PONG';
    },
    close() {
      closing = true;
      redis.disconnect();
      return Promise.resolve();
    },
  };
}
