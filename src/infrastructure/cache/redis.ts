import { Redis } from 'ioredis';
import type { Config } from '../../config/env.ts';
export interface Cache {
  ready(this: void): Promise<boolean>;
  close(this: void): Promise<void>;
}
export function createCache(c: Config, onFailure: () => void): Cache {
  const redis = new Redis(c.REDIS_URL, {
    lazyConnect: true,
    connectTimeout: c.CONNECT_TIMEOUT_MS,
    commandTimeout: c.PROBE_TIMEOUT_MS,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => (attempt <= 2 ? attempt * 150 : null),
  });
  redis.on('error', onFailure);
  let closing = false;
  return {
    async ready() {
      if (closing) return false;
      if (redis.status === 'wait' || redis.status === 'end') await redis.connect();
      return redis.status === 'ready' && (await redis.ping()) === 'PONG';
    },
    close() {
      closing = true;
      redis.disconnect();
      return Promise.resolve();
    },
  };
}
