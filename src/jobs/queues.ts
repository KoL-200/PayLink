import { Queue } from 'bullmq';
import { env } from '../config/env';
import { createRedisConnection } from '../config/redis';

export type InvoiceEmailJob = { invoiceId: string };
export type ReconcilePaymentsJob = { reason?: 'schedule' | 'manual' };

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

export const reconcileQueue = env.REDIS_URL
    ? new Queue<ReconcilePaymentsJob>('reconcile-payments', {
        connection: createRedisConnection({ mode: 'producer' }),
        defaultJobOptions: {
            attempts: 3,
            backoff: { type: 'exponential', delay: 30_000 },
            removeOnComplete: { age: 24 * 3600, count: 200 },
            removeOnFail: { age: 7 * 24 * 3600 },
        },
    })
    : null;

reconcileQueue?.on('error', (err) => console.error('[reconcile queue]', err.message));

export async function schedulePaymentReconciliation() {
    if (!reconcileQueue) return;
    // Idempotent upsert of the repeatable job (BullMQ v6 scheduler API).
    await reconcileQueue.upsertJobScheduler(
        'reconcile-payments',
        { every: 5 * 60 * 1000 },
        { name: 'reconcile-payments', data: { reason: 'schedule' } }
    );
}
