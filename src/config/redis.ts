import IORedis from 'ioredis';
import { env } from './env';

// Workers sit in blocking Redis commands, so ioredis must not give up
// retrying them: maxRetriesPerRequest has to be null.
// Queue producers should fail fast instead of hanging requests.
export const createRedisConnection = (opts?: { mode?: 'worker' | 'producer' }) => {
    if (!env.REDIS_URL) {
        throw new Error('REDIS_URL is not configured');
    }

    const mode = opts?.mode ?? 'worker';
    return new IORedis(env.REDIS_URL, {
        maxRetriesPerRequest: mode === 'worker' ? null : 3,
        enableOfflineQueue: mode !== 'producer',
    });
};