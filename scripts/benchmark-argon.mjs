import { hash, verify } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';

const value = randomBytes(48).toString('hex');
for (const [memoryCost, timeCost, parallelism] of [
  [19456, 2, 1],
  [32768, 3, 1],
  [32768, 3, 2],
  [65536, 3, 1],
]) {
  const encode = () =>
    hash(value, { memoryCost, timeCost, parallelism, algorithm: 2, salt: randomBytes(16) });
  const encoded = await encode();
  for (const count of [1, 2]) {
    const before = process.memoryUsage.rss();
    let peak = before;
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage.rss());
    }, 2);
    const latencies = [];
    try {
      for (const work of [
        encode,
        async () => {
          if (!(await verify(encoded, value))) throw Error('verify failed');
        },
      ]) {
        const samples = [];
        for (let i = 0; i < 3; i++) {
          const start = performance.now();
          await Promise.all(Array.from({ length: count }, work));
          samples.push(Math.round(performance.now() - start));
        }
        latencies.push(samples.sort((a, b) => a - b)[1]);
      }
    } finally {
      clearInterval(timer);
    }
    console.log(
      [
        memoryCost,
        timeCost,
        parallelism,
        count,
        ...latencies,
        Math.round(peak / 1048576),
        Math.round((peak - before) / 1048576),
      ].join(' '),
    );
  }
}
