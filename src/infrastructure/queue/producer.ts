import { Queue } from 'bullmq';
import type { Config } from '../../config/env.ts';
export interface EventReference {
  tenantId: string;
  eventId: string;
  actorId: string;
  correlationId: string;
  version: number;
  expiresAt: string;
}
// A separate producer lifecycle. No producer or worker is started by HTTP bootstrap.
export function createProducer(config: Config, onError: () => void) {
  const queue = new Queue<EventReference>('documents', {
    prefix: 'khataflow-' + config.NODE_ENV,
    connection: {
      url: config.REDIS_URL,
      connectTimeout: config.CONNECT_TIMEOUT_MS,
      commandTimeout: config.CONNECT_TIMEOUT_MS,
      maxRetriesPerRequest: 1,
      retryStrategy: (n) => (n <= 2 ? n * 150 : null),
    },
    defaultJobOptions: { attempts: 5, backoff: { type: 'exponential', delay: 2000, jitter: 0.3 } },
  });
  queue.on('error', onError);
  return queue;
}
