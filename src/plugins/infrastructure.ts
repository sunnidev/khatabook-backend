import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { createDatabase, type Database } from '../infrastructure/database/database.ts';
import { createCache, type Cache } from '../infrastructure/cache/redis.ts';
import type { Config } from '../config/env.ts';
export interface Resources {
  database: Database;
  cache: Cache;
}
declare module 'fastify' {
  interface FastifyInstance {
    database: Database;
    cache: Cache;
  }
}
interface Options {
  config: Config;
  resources: Partial<Resources>;
}
function failure(app: FastifyInstance, dependency: string) {
  return () => app.log.warn({ dependency }, 'Infrastructure connection error');
}
export const databasePlugin = fp<Options>(
  function databasePlugin(app, { config, resources }, done) {
    const db = resources.database ?? createDatabase(config, failure(app, 'database'));
    app.decorate('database', db);
    app.addHook('onClose', () => db.close());
    done();
  },
  { name: 'database', fastify: '5.x' },
);
export const redisPlugin = fp<Options>(
  function redisPlugin(app, { config, resources }, done) {
    const cache = resources.cache ?? createCache(config, failure(app, 'redis'));
    app.decorate('cache', cache);
    app.addHook('onClose', () => cache.close());
    done();
  },
  { name: 'redis', fastify: '5.x' },
);
