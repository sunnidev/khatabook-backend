import { beforeEach, expect, it, vi } from 'vitest';
import { createCache } from '../../src/infrastructure/cache/redis.ts';
import { config } from '../helpers/fixture.ts';

// Exercise the actual cache boundary while controlling transport events and RESP values.
const transport = vi.hoisted(() => ({
  status: 'wait',
  connect: vi.fn<() => Promise<void>>(),
  disconnect: vi.fn(),
  ping: vi.fn(() => Promise.resolve('PONG')),
  eval: vi.fn<() => Promise<unknown>>(),
  on: vi.fn(),
  retry: null as null | ((attempt: number) => number | null),
}));
vi.mock('ioredis', () => ({
  Redis: class {
    constructor(_url: string, options: { retryStrategy: (attempt: number) => number | null }) {
      transport.retry = options.retryStrategy;
      return transport;
    }
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
});
it('coalesces cold demand and reopens after bounded reconnects end', async () => {
  transport.status = 'wait';
  const connecting = Promise.withResolvers<void>();
  transport.connect.mockReturnValueOnce(connecting.promise);
  transport.eval.mockResolvedValue([1, 1000]);
  const cache = createCache(config(), vi.fn());
  const pending = Promise.all([cache.ready(), cache.count('test', 1000)]);
  expect(transport.connect).toHaveBeenCalledTimes(1);
  transport.status = 'ready';
  connecting.resolve();
  expect(await pending).toEqual([true, { current: 1, ttl: 1000 }]);
  expect([1, 2, 3, 4].map(transport.retry!)).toEqual([150, 300, null, null]);
  transport.status = 'reconnecting';
  await expect(cache.count('test', 1000)).rejects.toThrow('Unavailable cache');
  transport.status = 'end';
  transport.connect.mockImplementationOnce(() => {
    transport.status = 'ready';
    return Promise.resolve();
  });
  expect(await cache.ready()).toBe(true);
  expect(transport.connect).toHaveBeenCalledTimes(2);
  await cache.close();
  expect(transport.disconnect).toHaveBeenCalledOnce();
});
it('rejects corrupt or expired counter replies and recovers after a command failure', async () => {
  transport.status = 'ready';
  const cache = createCache(config(), vi.fn());
  try {
    for (const result of [
      undefined,
      [],
      ['1', 1000],
      [1, -1],
      [0, 1000],
      [1, 0.5],
      [Number.MAX_SAFE_INTEGER + 1, 500],
    ]) {
      transport.eval.mockResolvedValueOnce(result);
      await expect(cache.count('test', 1000)).rejects.toThrow('Unexpected counter result');
    }
    transport.eval.mockRejectedValueOnce(Error('command timeout')).mockResolvedValueOnce([4, 0]);
    await expect(cache.count('test', 1000)).rejects.toThrow('command timeout');
    expect(await cache.count('test', 1000)).toEqual({ current: 4, ttl: 0 });
  } finally {
    await cache.close();
  }
});
it('releases a failed connect promise and disallows further calls after close', async () => {
  transport.status = 'wait';
  transport.connect.mockRejectedValueOnce(Error('connect timeout'));
  const cache = createCache(config(), vi.fn());
  await expect(cache.ready()).rejects.toThrow('connect timeout');
  transport.status = 'end';
  transport.connect.mockImplementationOnce(() => {
    transport.status = 'ready';
    return Promise.resolve();
  });
  expect(await cache.ready()).toBe(true);
  await cache.close();
  expect(await cache.ready()).toBe(false);
  await expect(cache.count('test', 1000)).rejects.toThrow('Closed cache');
});
