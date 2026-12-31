import { Worker } from 'bullmq';
import { prisma } from '../config/prisma';
import { env } from '../config/env';
import { createRedisConnection } from '../config/redis';
import { getCheckoutSession, isExpiredBachsCheckoutStatus, isPaidBachsCheckoutStatus } from '../features/payments/bachs.client';
import { settleProviderPayment } from '../features/payments/payments.settlement';
import type { ReconcilePaymentsJob } from './queues';

const STALE_MS = 2 * 60 * 1000; // don't hit brand-new checkouts immediately
const BATCH = 50;

function isFailedBachsCheckoutStatus(status: string | undefined): boolean {
    const s = (status ?? '').toLowerCase();
    return ['failed', 'cancelled', 'canceled'].includes(s);
}

export function startReconcileWorker() {
    if (!env.REDIS_URL) {
        console.warn('[reconcile worker] REDIS_URL not configured; reconciliation disabled');
        return null;
    }

    const worker = new Worker<ReconcilePaymentsJob>(
        'reconcile-payments',
        async () => {
            const cutoff = new Date(Date.now() - STALE_MS);
            const invoices = await prisma.invoice.findMany({
                where: {
                    deletedAt: null,
                    paymentMethod: 'PROVIDER',
                    provider: 'BACHS',
                    status: { in: ['SENT', 'PENDING'] },
                    providerRef: { not: null },
                    updatedAt: { lt: cutoff },
                },
                orderBy: { updatedAt: 'asc' },
                take: BATCH,
                select: { id: true, workspaceId: true, providerRef: true, status: true, amount: true, currency: true },
            });

            let settled = 0;
            let expired = 0;
            let failed = 0;
            let ignored = 0;
            let errors = 0;

            for (const inv of invoices) {
                if (!inv.providerRef) continue;
                try {
                    const session = await getCheckoutSession(inv.providerRef);
                    const status = (session.status ?? '').toLowerCase();

                    if (isPaidBachsCheckoutStatus(status)) {
                        const result = await prisma.$transaction((tx) =>
                            settleProviderPayment(tx, {
                                provider: 'BACHS',
                                eventType: 'reconcile.checkout',
                                eventId: `reconcile:${inv.id}:${inv.providerRef}:${status}`,
                                checkoutId: inv.providerRef ?? undefined,
                                reference: inv.id,
                                amount: String(inv.amount),
                                currency: inv.currency,
                                status: 'SUCCEEDED',
                                rawPayload: session as unknown as object,
                            })
                        );
                        if (result.outcome === 'PAID') settled++;
                        else ignored++;
                        continue;
                    }

                    if (isExpiredBachsCheckoutStatus(status) || isFailedBachsCheckoutStatus(status)) {
                        const nextStatus = isExpiredBachsCheckoutStatus(status) ? 'EXPIRED' : 'FAILED';
                        const action = nextStatus === 'EXPIRED' ? 'invoice.expired' : 'invoice.payment_failed';
                        const r = await prisma.$transaction(async (tx) => {
                            const { count } = await tx.invoice.updateMany({
                                where: { id: inv.id, deletedAt: null, status: { in: ['SENT', 'PENDING', 'FAILED'] }, providerRef: inv.providerRef! },
                                data: { status: nextStatus as any },
                            });
                            if (count === 0) return 0;
                            await tx.auditLog.create({
                                data: {
                                    workspaceId: inv.workspaceId,
                                    actorId: null,
                                    action,
                                    entityType: 'Invoice',
                                    entityId: inv.id,
                                    metadata: {
                                        source: 'reconcile',
                                        provider: 'BACHS',
                                        checkoutId: inv.providerRef,
                                        previousStatus: inv.status,
                                        nextStatus,
                                        bachsStatus: session.status,
                                    } as any,
                                },
                            });
                            return count;
                        });
                        if (r > 0) {
                            if (nextStatus === 'EXPIRED') expired++; else failed++;
                        } else {
                            ignored++;
                        }
                        continue;
                    }

                    // pending/open/unknown - leave for next sweep
                    ignored++;
                } catch (err) {
                    errors++;
                    console.error(`[reconcile] invoice ${inv.id} failed:`, err instanceof Error ? err.message : err);
                }
            }

            if (settled || expired || failed || errors) {
                console.log(`[reconcile] scanned=${invoices.length} settled=${settled} expired=${expired} failed=${failed} ignored=${ignored} errors=${errors}`);
            }
            return { scanned: invoices.length, settled, expired, failed, ignored, errors };
        },
        { connection: createRedisConnection({ mode: 'worker' }), concurrency: 1 }
    );

    worker.on('failed', (job, err) =>
        console.error(`[reconcile] job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message)
    );
    worker.on('error', (err) => console.error('[reconcile worker]', err.message));

    return worker;
}
