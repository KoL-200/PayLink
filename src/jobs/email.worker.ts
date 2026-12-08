import { Worker } from 'bullmq';
import { env } from '../config/env';
import { prisma } from '../config/prisma';
import { createRedisConnection } from '../config/redis';
import { buildInvoiceUrl } from '../features/invoices/invoices.service';
import { sendEmail } from '../common/email/mailer';
import { invoiceSentEmail } from './email.templates';
import type { InvoiceEmailJob } from './queues';

export function startEmailWorker() {
    if (!env.REDIS_URL) {
        console.warn('[email worker] REDIS_URL not configured; email worker disabled');
        return null;
    }

    const worker = new Worker<InvoiceEmailJob>(
        'email',
        async (job) => {
            const invoice = await prisma.invoice.findFirst({
                where: { id: job.data.invoiceId, deletedAt: null },
                include: { customer: true, workspace: true },
            });

            // Anything below means "nothing to send": finish the job quietly.
            if (!invoice) return;
            if (invoice.status !== 'SENT' && invoice.status !== 'PENDING') return;
            if (!invoice.customer?.email || !invoice.publicToken) return;

            const url = buildInvoiceUrl(invoice.publicToken);
            if (!url) return;

            const { subject, text, html } = invoiceSentEmail({
                issuer: invoice.workspace.name,
                customerName: invoice.customer.name,
                number: invoice.number,
                amount: invoice.amount.toString(),
                currency: invoice.currency,
                dueDate: invoice.duedate,
                url,
            });

            await sendEmail({ to: invoice.customer.email, subject, text, html });
        },
        { connection: createRedisConnection({ mode: 'worker' }), concurrency: 2 }
    );

    worker.on('failed', (job, err) =>
        console.error(`[email] job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message)
    );
    worker.on('error', (err) => console.error('[email worker]', err.message));

    return worker;
}