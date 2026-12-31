import type { Prisma, InvoiceStatus } from '../../src/generated/prisma/client';
import { prisma } from '../../config/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../common/errors';
import type {
    CreateInvoiceInput,
    UpdateInvoiceInput,
    ListInvoicesQuery,
    MarkAsPaidInput
} from './invoices.validation';

import crypto from 'crypto';
import { env } from '../../config/env';
import { createCheckoutSession, isExpiredBachsCheckoutStatus, isPaidBachsCheckoutStatus } from '../payments/bachs.client';
import { emailQueue } from '../../jobs/queues';

async function queueInvoiceSentEmail(invoiceId: string) {
    if (!emailQueue) return;

    const jobId = `invoice-sent-${invoiceId}`;
    let timer: NodeJS.Timeout | undefined;
    try {
        const existing = await emailQueue.getJob(jobId);
        if (existing) {
            const state = await existing.getState().catch(() => null);
            if (state && ['completed', 'failed'].includes(state)) {
                await existing.remove().catch(() => undefined);
            } else {
                return; // already queued/active/delayed/waiting
            }
        }

        await Promise.race([
            emailQueue.add('invoice-sent', { invoiceId }, { jobId }),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Timed out queueing invoice email')), 3000);
            }),
        ]);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('Job is already waiting') || message.includes('already exists')) return;
        // The invoice state is already committed. Don't fail the request over email queue issues.
        console.error('Could not queue invoice email', err);
    } finally {
        if (timer) clearTimeout(timer);
    }
}


const TRANSITIONS: Record<InvoiceStatus, InvoiceStatus[]> = {
    DRAFT: ['SENT', 'CANCELLED'],
    SENT: ['PENDING', 'PAID', 'FAILED', 'EXPIRED', 'CANCELLED'],
    PENDING: ['PAID', 'FAILED', 'EXPIRED', 'CANCELLED'],
    FAILED: ['SENT', 'CANCELLED'],
    EXPIRED: ['SENT', 'CANCELLED'],
    PAID: [],
    CANCELLED: [],
};

function assertCanTransition(from: InvoiceStatus, to: InvoiceStatus) {
    if (!TRANSITIONS[from].includes(to)) {
        throw new ConflictError(`Cannot move an invoice from ${from} to ${to}`);
    }
}

const generateRefrence = () =>
    `PL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

// Applies the update only if the status is still what we read
// If another request chnaged it first, count is 0 and we refuse
async function guardedUpdate(
    invoiceId: string,
    fromStatus: InvoiceStatus,
    data: Prisma.InvoiceUpdateManyMutationInput
) {
    const { count } = await prisma.invoice.updateMany({
        where: { id: invoiceId, status: fromStatus, deletedAt: null },
        data,
    });
    if (count === 0) {
        throw new ConflictError('Invoice was changed by another request. Please retry.');
    }
}

type PaymentMethod = CreateInvoiceInput['paymentMethod'];

const invoiceInclude = {
    customer: { select: { id: true, name: true, email: true } },
    bankAccount: {
        select: { id: true, bankName: true, accountNumber: true, accountName: true },
    },
} satisfies Prisma.InvoiceInclude;

const formatNumber = (n: number) => `INV-${String(n).padStart(4, '0')}`;

export const buildInvoiceUrl = (token: string | null) =>
    token ? `${env.APP_BASE_URL}/i/${token}` : null;

function withInvoiceUrl<T extends { publicToken: string | null }>(invoice: T) {
    return { ...invoice, invoiceUrl: buildInvoiceUrl(invoice.publicToken) };
}

export async function findInvoice(workspaceId: string, invoiceId: string) {
    const invoice = await prisma.invoice.findFirst({
        where: { id: invoiceId, workspaceId, deletedAt: null },
        include: invoiceInclude,
    });
    if (!invoice) throw new NotFoundError('Invoice not found');
    return withInvoiceUrl(invoice);
}

async function assertCustomerInWorkspace(workspaceId: string, customerId: string) {
    const customer = await prisma.customer.findFirst({
        where: { id: customerId, workspaceId },
        select: { id: true },
    });
    if (!customer) throw new BadRequestError('Customer not found in this workspace');
}

async function resolveBankAccountId(
    workspaceId: string,
    method: PaymentMethod,
    bankAccountId?: string
): Promise<string | null> {
    if (method !== 'BANK_TRANSFER') return null;

    const account = await prisma.bankAccount.findFirst({
        where: bankAccountId
            ? { id: bankAccountId, workspaceId, deletedAt: null }
            : { workspaceId, isDefault: true, deletedAt: null },
        select: { id: true },
    });

    if (!account) {
        throw new BadRequestError(
            bankAccountId
                ? 'Bank account not found in this workspace'
                : 'Add a bank account first, or pass bankAccountId'
        );
    }
    return account.id;
}

export async function createInvoice(workspaceId: string, input: CreateInvoiceInput) {
    if (input.customerId) await assertCustomerInWorkspace(workspaceId, input.customerId);
    const bankAccountId = await resolveBankAccountId(
        workspaceId,
        input.paymentMethod,
        input.bankAccountId
    );

    const invoice = await prisma.$transaction(async (tx) => {
        // The increment locks the workspace row, so two simultaneous creates
        // can never receive the same number.
        const { invoiceCounter } = await tx.workspace.update({
            where: { id: workspaceId },
            data: { invoiceCounter: { increment: 1 } },
            select: { invoiceCounter: true },
        });

        return tx.invoice.create({
            data: {
                ...(input.customerId !== undefined ? { customerId: input.customerId } : {}),
                ...(input.title !== undefined ? { title: input.title } : {}),
                ...(input.description !== undefined ? { description: input.description } : {}),
                amount: input.amount,
                currency: input.currency,
                ...(input.dueDate !== undefined ? { duedate: input.dueDate } : {}),
                paymentMethod: input.paymentMethod,
                workspaceId,
                bankAccountId,
                number: formatNumber(invoiceCounter),
            },
            include: invoiceInclude,
        });
    }, { timeout: 15_000 });
    return withInvoiceUrl(invoice);
}

export async function listInvoices(workspaceId: string, q: ListInvoicesQuery) {
    const where: Prisma.InvoiceWhereInput = {
        workspaceId,
        deletedAt: null,
        ...(q.status ? { status: q.status } : {}),
        ...(q.customerId ? { customerId: q.customerId } : {}),
        ...(q.search
            ? {
                OR: [
                    { number: { contains: q.search, mode: 'insensitive' } },
                    { title: { contains: q.search, mode: 'insensitive' } },
                ],
            }
            : {}),
    };

    const [items, total] = await Promise.all([
        prisma.invoice.findMany({
            where,
            include: { customer: { select: { id: true, name: true } } },
            orderBy: { createdAt: 'desc' },
            skip: (q.page - 1) * q.limit,
            take: q.limit,
        }),
        prisma.invoice.count({ where }),
    ]);

    return {
        items: items.map(withInvoiceUrl),
        meta: { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) },
    };
}

export async function updateInvoice(
    workspaceId: string,
    invoiceId: string,
    input: UpdateInvoiceInput
) {
    const invoice = await findInvoice(workspaceId, invoiceId);
    if (invoice.status !== 'DRAFT') {
        throw new ConflictError('Only draft invoices can be edited');
    }

    if (input.customerId) await assertCustomerInWorkspace(workspaceId, input.customerId);

    const method = input.paymentMethod ?? invoice.paymentMethod;
    const methodChanged = method !== invoice.paymentMethod;

    // undefined leave the stored value alone
    let bankAccountId: string | null | undefined;
    if (method === 'PROVIDER') {
        bankAccountId = null;
    } else if (input.bankAccountId || methodChanged) {
        bankAccountId = await resolveBankAccountId(workspaceId, method, input.bankAccountId);
    }

    const updatedInvoice = await prisma.invoice.update({
        where: { id: invoiceId },
        data: {
            ...(input.customerId !== undefined ? { customerId: input.customerId } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.amount !== undefined ? { amount: input.amount } : {}),
            ...(input.currency !== undefined ? { currency: input.currency } : {}),
            ...(input.dueDate !== undefined ? { duedate: input.dueDate } : {}),
            ...(input.paymentMethod !== undefined ? { paymentMethod: input.paymentMethod } : {}),
            ...(bankAccountId !== undefined ? { bankAccountId } : {}),
        },
        include: invoiceInclude,
    });
    return withInvoiceUrl(updatedInvoice);
}

export async function sendInvoice(workspaceId: string, invoiceId: string) {
    const invoice = await findInvoice(workspaceId, invoiceId);

    if (invoice.status !== 'DRAFT') {
        // Idempotent no-op: sending an already-sent/open invoice does not re-email.
        // Use the explicit resend action when a customer needs another copy.
        if (['SENT', 'PENDING'].includes(invoice.status)) {
            return invoice;
        }
        throw new ConflictError('Only draft invoices can be sent');
    }

    let paymentReference: string | undefined;

    if (invoice.paymentMethod === 'BANK_TRANSFER') {
        // Guard: `id: undefined` in a prisma filter would match ANY account
        if (!invoice.bankAccountId) {
            throw new BadRequestError('Bank transfer has no bank account');
        }

        // Account may have been deleted since draft was created
        const account = await prisma.bankAccount.findFirst({
            where: { id: invoice.bankAccountId, workspaceId, deletedAt: null },
            select: { id: true }
        });
        if (!account) {
            throw new BadRequestError('The selected bank no longer exists. Pick another bank.');
        }
        paymentReference = generateRefrence();
    }
    // PROVIDER invoices get their checkout link via the separate start-payment action.

    await guardedUpdate(invoice.id, 'DRAFT', {
        status: 'SENT',
        publicToken: invoice.publicToken ?? crypto.randomBytes(16).toString('base64url'),
        ...(paymentReference ? { paymentReference } : {}),
    });

    const sent = await findInvoice(workspaceId, invoiceId);

    // Bank transfer is ready to notify now. Provider invoices are emailed once a payment link exists.
    if (sent.customer?.email && sent.paymentMethod === 'BANK_TRANSFER') {
        await queueInvoiceSentEmail(invoice.id);
    }

    return sent;
}

export async function resendInvoiceEmail(workspaceId: string, invoiceId: string) {
    const invoice = await findInvoice(workspaceId, invoiceId);

    if (invoice.status !== 'SENT' && invoice.status !== 'PENDING') {
        throw new ConflictError('Only open invoices can be emailed');
    }
    if (!invoice.customer?.email) {
        throw new BadRequestError('This invoice has no customer email');
    }
    if (invoice.paymentMethod === 'PROVIDER' && !invoice.paymentLink) {
        throw new ConflictError('Start the payment first so the email has a pay link');
    }

    await queueInvoiceSentEmail(invoice.id);
    return { queued: true };
}

export async function startProviderPayment(workspaceId: string, invoiceId: string, actorId?: string) {
    const invoice = await findInvoice(workspaceId, invoiceId);

    if (invoice.paymentMethod !== 'PROVIDER') {
        throw new BadRequestError('Only provider invoices can start a Bachs payment');
    }
    if (invoice.status === 'PAID' || invoice.status === 'CANCELLED') {
        throw new ConflictError(`Cannot start payment for a ${invoice.status} invoice`);
    }

    // Reuse existing checkout link when one was already created for this invoice.
    if (invoice.provider === 'BACHS' && invoice.providerRef && invoice.paymentLink) {
        if (invoice.status === 'DRAFT') {
            await guardedUpdate(invoice.id, 'DRAFT', {
                status: 'SENT',
                publicToken: invoice.publicToken ?? crypto.randomBytes(16).toString('base64url'),
            });
            return findInvoice(workspaceId, invoiceId);
        }

        // Already open with a link: no-op. Use the explicit resend action to re-email.
        if (['SENT', 'PENDING'].includes(invoice.status)) return invoice;

        // EXPIRED/FAILED: fall through to create a fresh checkout below.
    }

    const publicToken = invoice.publicToken ?? crypto.randomBytes(16).toString('base64url');
    const invoiceUrl = buildInvoiceUrl(publicToken);

    const attempt = Date.now();
    const session = await createCheckoutSession({
        amount: String(invoice.amount),
        currency: invoice.currency,
        reference: invoice.id,
        ...(invoice.customer?.email
            ? { customer: { email: invoice.customer.email, ...(invoice.customer.name ? { name: invoice.customer.name } : {}) } }
            : {}),
        metadata: {
            invoiceId: invoice.id,
            workspaceId,
            invoiceNumber: invoice.number,
        },
        successUrl: `${invoiceUrl}?payment=success`,
        cancelUrl: `${invoiceUrl}?payment=cancelled`,
        idempotencyKey: `invoice-${invoice.id}-checkout-${attempt}`,
    });

    const { count } = await prisma.invoice.updateMany({
        where: {
            id: invoice.id,
            workspaceId,
            deletedAt: null,
            status: { in: ['DRAFT', 'SENT', 'PENDING', 'FAILED', 'EXPIRED'] },
        },
        data: {
            provider: 'BACHS',
            providerRef: session.checkout_id,
            paymentLink: session.checkout_url,
            publicToken,
            status: 'SENT',
        },
    });

    if (count === 0) {
        throw new ConflictError('Invoice was changed by another request. Please retry.');
    }

    const updated = await findInvoice(workspaceId, invoiceId);
    if (updated.customer?.email) {
        await queueInvoiceSentEmail(updated.id);
    }
    return updated;
}

export async function markAsPaid(workspaceId: string, invoiceId: string, input: MarkAsPaidInput, actorId?: string) {
    const invoice = await findInvoice(workspaceId, invoiceId);

    if (invoice.paymentMethod !== 'BANK_TRANSFER') {
        throw new BadRequestError('Provider invoices are marked as paid automatically');
    }
    assertCanTransition(invoice.status, 'PAID');

    const paidAt = input.paidAt ?? new Date();

    await prisma.$transaction(async (tx) => {
        const { count } = await tx.invoice.updateMany({
            where: { id: invoice.id, status: invoice.status, deletedAt: null },
            data: { status: 'PAID', paidAt, ...(input.note !== undefined ? { paidNote: input.note } : {}) },
        });
        if (count === 0) {
            throw new ConflictError('Invoice was chnaged by another request. Please retry.')
        }

        await tx.payment.create({
            data: {
                invoiceId: invoice.id,
                amount: invoice.amount,
                currency: invoice.currency,
                status: 'SUCCESS',
                provider: 'MANUAL',
                providerRef: invoice.paymentReference ?? `MANUAL-${invoice.id}`,
                paidAt
            },
        });

        await tx.auditLog.create({
            data: {
                workspaceId,
                actorId: actorId ?? null,
                action: 'invoice.marked_paid',
                entityType: 'Invoice',
                entityId: invoice.id,
                metadata: { source: 'manual', previousStatus: invoice.status, nextStatus: 'PAID', note: input.note ?? null } as Prisma.InputJsonValue,
            },
        });
    });

    return findInvoice(workspaceId, invoiceId);
}

export async function cancelInvoice(workspaceId: string, invoiceId: string, actorId?: string) {
    const invoice = await findInvoice(workspaceId, invoiceId);
    assertCanTransition(invoice.status, 'CANCELLED');

    await prisma.$transaction(async (tx) => {
        const { count } = await tx.invoice.updateMany({
            where: { id: invoice.id, status: invoice.status, deletedAt: null },
            data: { status: 'CANCELLED' },
        });
        if (count === 0) throw new ConflictError('Invoice was changed by another request. Please retry.');

        await tx.auditLog.create({
            data: {
                workspaceId,
                actorId: actorId ?? null,
                action: 'invoice.cancelled',
                entityType: 'Invoice',
                entityId: invoice.id,
                metadata: { previousStatus: invoice.status, nextStatus: 'CANCELLED' } as Prisma.InputJsonValue,
            },
        });
    });
    return findInvoice(workspaceId, invoiceId);
}

export async function deleteInvoice(workspaceId: string, invoiceId: string) {
    const invoice = await findInvoice(workspaceId, invoiceId);

    if (invoice.status !== 'DRAFT' && invoice.status !== 'CANCELLED') {
        throw new ConflictError('Only draft or cancelled invoices can be deleted');
    }

    await guardedUpdate(invoice.id, invoice.status, { deletedAt: new Date() });
}

export async function getPublicInvoice(token: string) {
    const invoice = await prisma.invoice.findFirst({
        where: { publicToken: token, deletedAt: null },
        select: {
            number: true,
            title: true,
            description: true,
            amount: true,
            currency: true,
            duedate: true,
            status: true,
            paidAt: true,
            paymentMethod: true,
            paymentReference: true,
            paymentLink: true,
            workspace: { select: { name: true } },
            customer: { select: { name: true } },
            bankAccount: {
                select: { bankName: true, accountName: true, accountNumber: true },
            },
        },
    });

    if (!invoice) throw new NotFoundError('Invoice not found');

    const payable = invoice.status === 'SENT' || invoice.status === 'PENDING';
    const isOverdue = payable && invoice.duedate !== null && invoice.duedate < new Date();

    const payment = !payable
        ? null
        : invoice.paymentMethod === 'BANK_TRANSFER'
            ? {
                method: 'BANK_TRANSFER' as const,
                bankAccount: invoice.bankAccount,
                reference: invoice.paymentReference
            }
            : { method: 'PROVIDER' as const, checkoutUrl: invoice.paymentLink };
    return {
        number: invoice.number,
        title: invoice.title,
        description: invoice.description,
        amount: invoice.amount,
        currency: invoice.currency,
        dueDate: invoice.duedate,
        status: invoice.status,
        paidAt: invoice.paidAt,
        isOverdue,
        issuer: invoice.workspace.name,
        billedTo: invoice.customer?.name ?? null,
        payment,
    };
}
