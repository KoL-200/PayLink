import crypto, { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import * as money from '../src/common/utils/money';
import { prisma } from '../src/config/prisma';
import { api, createInvoice, setupTenant } from './helpers';

// ---------------------------------------------------------------- helpers

type SignOptions = {
    pretty?: boolean; // pretty-print the JSON: breaks if anything re-serializes the body
    secret?: string; // sign with the wrong secret
    ageSec?: number; // sign with an old timestamp
    unsigned?: boolean; // send no signature headers at all
    tamper?: (body: string) => string; // alter the body AFTER signing
};

// Signs exactly the bytes it sends, the way the provider does.
function webhook(event: object, opts: SignOptions = {}) {
    const body = JSON.stringify(event, null, opts.pretty ? 2 : undefined);
    const ts = Math.floor(Date.now() / 1000) - (opts.ageSec ?? 0);
    const secret = opts.secret ?? process.env.BACHS_WEBHOOK_SECRET!;
    const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');

    const req = api().post('/webhooks/bachs').set('Content-Type', 'application/json');
    if (!opts.unsigned) req.set('x-bachs-signature-v2', `t=${ts},v1=${sig}`);
    return req.send(opts.tamper ? opts.tamper(body) : body);
}

// An invoice that looks like it already has a Bachs checkout open. We skip
// `send` / start-payment so the tests never call the real Bachs API.
async function sentProviderInvoice(amount = 1000) {
    const tenant = await setupTenant();
    const invoice = await createInvoice(tenant.token, tenant.ws, { amount });
    const checkoutId = `chk_${randomUUID()}`;
    await prisma.invoice.update({
        where: { id: invoice.id },
        data: { status: 'SENT', provider: 'BACHS', providerRef: checkoutId },
    });
    return { ...tenant, invoice, checkoutId };
}

// Provider references must be unique per run: the test database keeps its rows.
const uniqueRef = (prefix: string) => `${prefix}_${randomUUID()}`;

type EventOptions = {
    checkoutId?: string;
    invoiceId?: string; // sent as data.reference, like createCheckoutSession does
    amount?: string;
    currency?: string;
    chargeId?: string;
    eventId?: string;
};

const checkoutCompleted = (o: EventOptions) => ({
    id: o.eventId ?? uniqueRef('evt'),
    type: 'checkout.completed',
    data: {
        ...(o.checkoutId ? { checkout_id: o.checkoutId } : {}),
        ...(o.invoiceId ? { reference: o.invoiceId } : {}),
        amount: o.amount ?? '1000',
        currency: o.currency ?? 'NGN',
        ...(o.chargeId ? { charge_id: o.chargeId } : {}),
    },
});

const statusOf = async (id: string) =>
    (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status;

const paymentsOf = (invoiceId: string) =>
    prisma.payment.findMany({ where: { invoiceId } });

const storedEvent = (eventId: string) =>
    prisma.webhookEvent.findFirstOrThrow({ where: { eventId } });

async function expectOutcome(
    eventId: string,
    outcome: string,
    detail: string | RegExp | null
) {
    const stored = await storedEvent(eventId);
    expect(stored.outcome).toBe(outcome);
    if (detail instanceof RegExp) expect(stored.outcomeDetail).toMatch(detail);
    else expect(stored.outcomeDetail).toBe(detail);
}

// ----------------------------------------------------------- authenticity

describe('bachs webhook: authenticity', () => {
    it('rejects a wrong signature and changes nothing', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id });

        const res = await webhook(event, { secret: 'not-the-secret' });

        expect(res.status).toBe(401);
        expect(await statusOf(invoice.id)).toBe('SENT');
        // Unauthenticated requests must not even leave a row behind.
        expect(await prisma.webhookEvent.count({ where: { eventId: event.id } })).toBe(0);
    });

    it('rejects a body that was altered after it was signed', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice(1000);
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id, amount: '1000' });

        const res = await webhook(event, {
            tamper: (body) => body.replace('"amount":"1000"', '"amount":"1"'),
        });

        expect(res.status).toBe(401);
        expect(await statusOf(invoice.id)).toBe('SENT');
    });

    it('rejects a request with no signature headers', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const res = await webhook(checkoutCompleted({ checkoutId, invoiceId: invoice.id }), {
            unsigned: true,
        });
        expect(res.status).toBe(401);
        expect(await statusOf(invoice.id)).toBe('SENT');
    });

    it('rejects a stale timestamp (replay protection)', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const res = await webhook(checkoutCompleted({ checkoutId, invoiceId: invoice.id }), {
            ageSec: 3600,
        });
        expect(res.status).toBe(401);
        expect(await statusOf(invoice.id)).toBe('SENT');
    });

    it('verifies the signature over the exact bytes received', async () => {
        // Pretty-printed JSON only verifies if the raw bytes reach the handler. If
        // express.json() ever runs before the webhook router, this goes red.
        const { invoice, checkoutId } = await sentProviderInvoice();
        const res = await webhook(checkoutCompleted({ checkoutId, invoiceId: invoice.id }), {
            pretty: true,
        });
        expect(res.status).toBe(200);
        expect(await statusOf(invoice.id)).toBe('PAID');
    });
});

// ------------------------------------------------------ applying payments

describe('bachs webhook: applying payments', () => {
    it('marks the invoice paid and records exactly one payment', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice(1000);
        const chargeId = uniqueRef('ch');
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id, chargeId });

        const res = await webhook(event);

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ received: true, duplicate: false, outcome: 'PAID' });

        const updated = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
        expect(updated.status).toBe('PAID');
        expect(updated.provider).toBe('BACHS');
        expect(updated.providerRef).toBe(checkoutId);
        expect(updated.paidAt).not.toBeNull();

        const payments = await paymentsOf(invoice.id);
        expect(payments).toHaveLength(1);
        expect(payments[0]).toMatchObject({
            provider: 'BACHS',
            status: 'SUCCESS',
            currency: 'NGN',
            providerRef: chargeId,
        });
        expect(Number(payments[0]!.amount)).toBe(1000);

        const stored = await storedEvent(event.id);
        expect(stored.processed).toBe(true);
        expect(stored.processedAt).not.toBeNull();
        await expectOutcome(event.id, 'PAID', null);
    });

    it('matches by checkout id alone', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const res = await webhook(checkoutCompleted({ checkoutId }));
        expect(res.status).toBe(200);
        expect(await statusOf(invoice.id)).toBe('PAID');
    });

    it('matches by metadata.invoiceId alone', async () => {
        const { invoice } = await sentProviderInvoice();
        const event = {
            id: uniqueRef('evt'),
            type: 'checkout.completed',
            data: { amount: '1000', currency: 'NGN', metadata: { invoiceId: invoice.id } },
        };
        expect((await webhook(event)).status).toBe(200);
        expect(await statusOf(invoice.id)).toBe('PAID');
    });

    it('accepts an overpayment and records what was actually paid', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice(1000);
        const event = {
            id: uniqueRef('evt'),
            type: 'collection.succeeded',
            data: {
                checkout_id: checkoutId,
                reference: invoice.id,
                charge_id: uniqueRef('ch'),
                amount: '1500',
                currency: 'NGN',
                status: 'OVERPAID',
            },
        };

        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('PAID');
        const [payment] = await paymentsOf(invoice.id);
        expect(Number(payment!.amount)).toBe(1500);
    });

    it('is idempotent: a redelivered event does nothing the second time', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id });

        const first = await webhook(event);
        expect(first.body.data).toMatchObject({ duplicate: false, outcome: 'PAID' });

        const again = await webhook(event);
        expect(again.status).toBe(200);
        expect(again.body.data).toMatchObject({ received: true, duplicate: true });

        // Even a burst of redeliveries changes nothing.
        const burst = await Promise.all([webhook(event), webhook(event), webhook(event)]);
        burst.forEach((r) => expect(r.status).toBe(200));

        expect(await paymentsOf(invoice.id)).toHaveLength(1);
        expect(await prisma.webhookEvent.count({ where: { eventId: event.id } })).toBe(1);
    });

    it('applies a payment once when the FIRST deliveries arrive simultaneously', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id });

        const results = await Promise.all([webhook(event), webhook(event), webhook(event)]);

        // Concurrent first inserts can lose the race on the unique index and answer
        // 409; the provider simply retries those. What must NEVER happen is a 500
        // or a second payment.
        results.forEach((r) => expect([200, 409]).toContain(r.status));
        expect(await paymentsOf(invoice.id)).toHaveLength(1);
        expect(await statusOf(invoice.id)).toBe('PAID');
        expect(await prisma.webhookEvent.count({ where: { eventId: event.id } })).toBe(1);
    });

    it('keeps the ORIGINAL payload when an event id is redelivered with different content', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id, amount: '1000' });
        await webhook(event);

        const rewritten = { ...event, data: { ...event.data, amount: '1' } };
        const res = await webhook(rewritten);

        expect(res.body.data.duplicate).toBe(true);
        const stored = await storedEvent(event.id);
        const payload = stored.payload as unknown as { data: { amount: string } };
        expect(payload.data.amount).toBe('1000');
    });
});

// ----------------------------------- events that must NOT change any money

describe('bachs webhook: events that must not mark an invoice paid', () => {
    it('records but does not apply a payment with the wrong amount', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice(1000);
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id, amount: '999' });

        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('SENT');
        expect(await paymentsOf(invoice.id)).toHaveLength(0);
        await expectOutcome(event.id, 'IGNORED', /^AMOUNT_MISMATCH/);
    });

    it('refuses a success event that carries no amount', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = {
            id: uniqueRef('evt'),
            type: 'checkout.completed',
            data: { checkout_id: checkoutId, reference: invoice.id, currency: 'NGN' },
        };

        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('SENT');
        await expectOutcome(event.id, 'IGNORED', 'MISSING_AMOUNT');
    });

    it('refuses a success event that carries no currency', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = {
            id: uniqueRef('evt'),
            type: 'checkout.completed',
            data: { checkout_id: checkoutId, reference: invoice.id, amount: '1000' },
        };

        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('SENT');
        await expectOutcome(event.id, 'IGNORED', 'MISSING_CURRENCY');
    });

    it('refuses a payment in the wrong currency', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice(1000);
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id, currency: 'USD' });

        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('SENT');
        await expectOutcome(event.id, 'IGNORED', /^CURRENCY_MISMATCH/);
    });

    it('does not resurrect a cancelled invoice', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        await prisma.invoice.update({ where: { id: invoice.id }, data: { status: 'CANCELLED' } });
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id });

        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('CANCELLED');
        expect(await paymentsOf(invoice.id)).toHaveLength(0);
        await expectOutcome(event.id, 'IGNORED', /^INVOICE_CANCELLED/);
    });

    it('ignores a second payment event for an invoice that is already paid', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        await webhook(checkoutCompleted({ checkoutId, invoiceId: invoice.id }));

        // A DIFFERENT event id (not a redelivery) for the same invoice.
        const second = checkoutCompleted({
            checkoutId,
            invoiceId: invoice.id,
            chargeId: uniqueRef('ch'),
        });
        expect((await webhook(second)).status).toBe(200);

        expect(await paymentsOf(invoice.id)).toHaveLength(1);
        await expectOutcome(second.id, 'IGNORED', /^INVOICE_PAID/);
    });

    it('records an event for an invoice that does not exist', async () => {
        const event = checkoutCompleted({
            checkoutId: uniqueRef('chk_unknown'),
            invoiceId: uniqueRef('inv_does_not_exist'),
        });
        expect((await webhook(event)).status).toBe(200);
        await expectOutcome(event.id, 'IGNORED', 'UNKNOWN_INVOICE');
    });

    it('records an event that identifies no invoice at all', async () => {
        const event = checkoutCompleted({}); // no checkout id, no reference
        expect((await webhook(event)).status).toBe(200);
        await expectOutcome(event.id, 'IGNORED', 'NO_INVOICE_IDENTIFIER');
    });

    it('records but ignores event types it does not handle', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = { ...checkoutCompleted({ checkoutId, invoiceId: invoice.id }), type: 'refund.created' };

        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('SENT');
        await expectOutcome(event.id, 'IGNORED', 'UNSUPPORTED_EVENT_TYPE:refund.created');
    });

    it('ignores a collection that has not reached a success status', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = {
            id: uniqueRef('evt'),
            type: 'collection.succeeded',
            data: {
                checkout_id: checkoutId,
                reference: invoice.id,
                amount: '1000',
                currency: 'NGN',
                status: 'PENDING',
            },
        };

        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('SENT');
        await expectOutcome(event.id, 'IGNORED', /^UNSUPPORTED_STATUS/);
    });
});

// ------------------------------------------------------------ tenant safety

describe('bachs webhook: tenant safety', () => {
    it('pays only the matching invoice when two workspaces share an invoice number', async () => {
        const a = await sentProviderInvoice(1000);
        const b = await sentProviderInvoice(1000);
        expect(a.invoice.number).toBe(b.invoice.number); // both INV-0001

        // B's checkout, but with the ambiguous human-readable number as reference.
        const event = {
            id: uniqueRef('evt'),
            type: 'checkout.completed',
            data: {
                checkout_id: b.checkoutId,
                reference: b.invoice.number,
                amount: '1000',
                currency: 'NGN',
            },
        };
        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(b.invoice.id)).toBe('PAID');
        expect(await statusOf(a.invoice.id)).toBe('SENT'); // untouched
        expect(await paymentsOf(a.invoice.id)).toHaveLength(0);
    });

    it('never matches an invoice by number alone', async () => {
        const a = await sentProviderInvoice(1000);
        const b = await sentProviderInvoice(1000);

        const event = {
            id: uniqueRef('evt'),
            type: 'checkout.completed',
            data: { reference: a.invoice.number, amount: '1000', currency: 'NGN' },
        };
        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(a.invoice.id)).toBe('SENT');
        expect(await statusOf(b.invoice.id)).toBe('SENT');
        await expectOutcome(event.id, 'IGNORED', 'UNKNOWN_INVOICE');
    });
});

// --------------------------------------------------------- failure handling

describe('bachs webhook: conflicts and crashes', () => {
    it('flags a payment reference that already belongs to another invoice', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const other = await sentProviderInvoice();
        const chargeId = uniqueRef('ch');
        await prisma.payment.create({
            data: {
                invoiceId: other.invoice.id,
                amount: 1,
                currency: 'NGN',
                status: 'SUCCESS',
                provider: 'BACHS',
                providerRef: chargeId,
            },
        });

        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id, chargeId });
        expect((await webhook(event)).status).toBe(200);

        expect(await statusOf(invoice.id)).toBe('SENT');
        expect(await paymentsOf(invoice.id)).toHaveLength(0);
        await expectOutcome(event.id, 'CONFLICT', `PAYMENT_REF_OWNED_BY:${other.invoice.id}`);

        // The other invoice's payment was not rewritten.
        const [theirs] = await paymentsOf(other.invoice.id);
        expect(theirs!.invoiceId).toBe(other.invoice.id);
        expect(Number(theirs!.amount)).toBe(1);
    });

    it('rolls back the claim when processing crashes, so the retry succeeds', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = checkoutCompleted({ checkoutId, invoiceId: invoice.id });

        // Blow up inside the transaction, AFTER the event has been claimed.
        const spy = vi.spyOn(money, 'amountsEqual').mockImplementationOnce(() => {
            throw new Error('boom');
        });

        const failed = await webhook(event);
        spy.mockRestore();

        expect(failed.status).toBeGreaterThanOrEqual(500); // the provider will retry
        expect(await statusOf(invoice.id)).toBe('SENT');
        expect(await paymentsOf(invoice.id)).toHaveLength(0);

        const stored = await storedEvent(event.id);
        expect(stored.processed).toBe(false); // still claimable
        expect(stored.outcome).toBe('FAILED');
        expect(stored.outcomeDetail).toMatch(/boom/);

        // The same event, redelivered: now it goes through.
        const retry = await webhook(event);
        expect(retry.status).toBe(200);
        expect(await statusOf(invoice.id)).toBe('PAID');
        expect(await paymentsOf(invoice.id)).toHaveLength(1);
        await expectOutcome(event.id, 'PAID', null);
    });
});
describe('bachs webhook: expiry and failure events', () => {
    it('marks a sent provider invoice expired on checkout.expired for the current checkout', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = {
            id: uniqueRef('evt'),
            type: 'checkout.expired',
            data: { checkout_id: checkoutId, reference: invoice.id, amount: '1000', currency: 'NGN' },
        };

        const res = await webhook(event);
        expect(res.status).toBe(200);
        expect(await statusOf(invoice.id)).toBe('EXPIRED');
        await expectOutcome(event.id, 'IGNORED', 'CHECKOUT_EXPIRED');
    });

    it('marks a sent provider invoice failed on collection.failed', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice();
        const event = {
            id: uniqueRef('evt'),
            type: 'collection.failed',
            data: { checkout_id: checkoutId, reference: invoice.id, amount: '1000', currency: 'NGN', status: 'FAILED' },
        };

        const res = await webhook(event);
        expect(res.status).toBe(200);
        expect(await statusOf(invoice.id)).toBe('FAILED');
        await expectOutcome(event.id, 'IGNORED', 'COLLECTION_FAILED');
    });
});

    it('records collection.underpaid as an issue without marking paid', async () => {
        const { invoice, checkoutId } = await sentProviderInvoice(1000);
        const event = {
            id: uniqueRef('evt'),
            type: 'collection.underpaid',
            data: { checkout_id: checkoutId, reference: invoice.id, amount: '500', currency: 'NGN', status: 'UNDERPAID' },
        };

        const res = await webhook(event);
        expect(res.status).toBe(200);
        expect(await statusOf(invoice.id)).toBe('SENT');
        expect(await paymentsOf(invoice.id)).toHaveLength(0);
        await expectOutcome(event.id, 'IGNORED', 'COLLECTION_UNDERPAID');
    });

    it('ignores stale checkout events after checkout ref changes (recreated checkout)', async () => {
        const { invoice } = await sentProviderInvoice();
        const oldCheckout = 'chk_old_' + randomUUID();
        const newCheckout = 'chk_new_' + randomUUID();
        await prisma.invoice.update({
            where: { id: invoice.id },
            data: { providerRef: newCheckout, status: 'SENT' },
        });

        const stale = checkoutCompleted({ checkoutId: oldCheckout, invoiceId: invoice.id, amount: '1000', currency: 'NGN' });
        const res = await webhook(stale);
        expect(res.status).toBe(200);
        expect(await statusOf(invoice.id)).toBe('SENT');
        await expectOutcome(stale.id, 'IGNORED', 'STALE_CHECKOUT_REFERENCE');
    });
});
