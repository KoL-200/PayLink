import { Queue } from 'bullmq';
import { env } from '../config/env';
import { createRedisConnection } from '../config/redis';

export type InvoiceEmailJob = { invoiceId: string };

export const emailQueue = env.REDIS_URL
    ? new Queue<InvoiceEmailJob>('email', {
        connection: createRedisConnection({ mode: 'producer' }),
        defaultJobOptions: {
            attempts: 5,
            backoff: { type: 'exponential', delay: 10_000 },
            removeOnComplete: { age: 24 * 3600, count: 1000 },
            removeOnFail: { age: 7 * 24 * 3600 },
        },
    })
    : null;

emailQueue?.on('error', (err) => console.error('[email queue]', err.message));