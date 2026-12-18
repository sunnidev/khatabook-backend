import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { loadConfig } from '../../src/config/env.ts';
import type { Resources } from '../../src/plugins/infrastructure.ts';
export const sample = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://kf_application:' + randomUUID() + '@127.0.0.1:1/test',
  REDIS_URL: 'redis://127.0.0.1:1',
};
export const config = (extra: NodeJS.ProcessEnv = {}) => loadConfig({ ...sample, ...extra });
export function fixtures(): Resources {
  return {
    database: {
      ready: vi.fn().mockResolvedValue(true),
      close: vi.fn().mockResolvedValue(undefined),
      withTenant() {
        throw Error('unexpected query');
      },
      listUserMemberships: vi.fn().mockRejectedValue(Error('unexpected query')),
      findInvitationByDigest: vi.fn().mockRejectedValue(Error('unexpected query')),
      lookupTenantCreationIntent: vi.fn().mockRejectedValue(Error('unexpected query')),
    },
    cache: {
      count: vi.fn().mockResolvedValue({ current: 1, ttl: 60000 }),
      ready: vi.fn().mockResolvedValue(true),
      close: vi.fn().mockResolvedValue(undefined),
    },
  };
}
