import { describe, expect, it } from 'vitest';
import { prisma } from '../src/config/prisma';
import {
    api, auth, createBankAccount, createCustomer, createInvoice,
    markPaid, sendInvoice, setupTenant, uniqueEmail,
} from './helpers';

describe('invoice numbering', () => {
    it('gives simultaneous creates unique, sequential numbers', async () => {
        const { token, ws } = await setupTenant();

        const invoices = await Promise.all(
            Array.from({ length: 5 }, () => createInvoice(token, ws))
        );

        const numbers = invoices.map((i) => i.number).sort();
        expect(numbers).toEqual(['INV-0001', 'INV-0002', 'INV-0003', 'INV-0004', 'INV-0005']);
    });
});

describe('bank transfer lifecycle', () => {
    it('walks DRAFT -> SENT -> PAID and records exactly one payment', async () => {
        const { token, ws } = await setupTenant();
        await createBankAccount(token, ws);
        const customerId = await createCustomer(token, ws);
        const draft = await createInvoice(token, ws, { paymentMethod: 'BANK_TRANSFER', customerId });
        expect(draft.status).toBe('DRAFT');

        const sent = await sendInvoice(token, ws, draft.id);
        expect(sent.status).toBe(200);
        expect(sent.body.data.status).toBe('SENT');
        expect(sent.body.data.paymentReference).toMatch(/^PL-[0-9A-F]{8}$/);

        const again = await sendInvoice(token, ws, draft.id);
        expect(again.status).toBe(200);
        expect(again.body.data.paymentReference).toBe(sent.body.data.paymentReference);

        // A sent invoice is frozen and repeat sends are idempotent.
        const edit = await api()
            .patch(`/workspaces/${ws}/invoices/${draft.id}`)
            .set(auth(token))
            .send({ title: 'changed' });
        expect(edit.status).toBe(409);
        expect((await sendInvoice(token, ws, draft.id)).status).toBe(200);

        const paid = await markPaid(token, ws, draft.id);
        expect(paid.status).toBe(200);
        expect(paid.body.data.status).toBe('PAID');

        const payments = await prisma.payment.findMany({ where: { invoiceId: draft.id } });
        expect(payments).toHaveLength(1);
        expect(payments[0]).toMatchObject({
            status: 'SUCCESS',
            provider: 'MANUAL',
            providerRef: sent.body.data.paymentReference,
        });

        // Terminal state: no second payment, no deletion.
        expect((await markPaid(token, ws, draft.id)).status).toBe(409);
        const del = await api()
            .delete(`/workspaces/${ws}/invoices/${draft.id}`)
            .set(auth(token));
        expect(del.status).toBe(409);
    });

    it('records a payment only once when mark-as-paid is submitted twice at once', async () => {
        const { token, ws } = await setupTenant();
        await createBankAccount(token, ws);
        const invoice = await createInvoice(token, ws, { paymentMethod: 'BANK_TRANSFER' });
        await sendInvoice(token, ws, invoice.id);

        const results = await Promise.all([
            markPaid(token, ws, invoice.id),
            markPaid(token, ws, invoice.id),
        ]);

        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await prisma.payment.count({ where: { invoiceId: invoice.id } })).toBe(1);
    });
});

describe('public invoice page', () => {
    it('shows payment details only while payable and never leaks private data', async () => {
        const { token, ws } = await setupTenant();
        await createBankAccount(token, ws);
        const customerEmail = uniqueEmail();
        const customerId = await createCustomer(token, ws, customerEmail);
        const invoice = await createInvoice(token, ws, { paymentMethod: 'BANK_TRANSFER', customerId });
        const sent = await sendInvoice(token, ws, invoice.id);
        const publicToken = sent.body.data.publicToken as string;

        // No Authorization header: this is the open endpoint.
        const open = await api().get(`/public/invoices/${publicToken}`);
        expect(open.status).toBe(200);
        expect(open.body.data.payment.bankAccount.accountNumber).toBe('0123456789');

        const raw = JSON.stringify(open.body);
        expect(raw).not.toContain(customerEmail);
        expect(raw).not.toContain(ws);

        await markPaid(token, ws, invoice.id);
        const after = await api().get(`/public/invoices/${publicToken}`);
        expect(after.body.data.status).toBe('PAID');
        expect(after.body.data.payment).toBeNull();
    });
});

describe('dashboard', () => {
    it('splits collected, pending and overdue correctly', async () => {
        const { token, ws } = await setupTenant();
        await createBankAccount(token, ws);
        const bank = { paymentMethod: 'BANK_TRANSFER' };

        const paid = await createInvoice(token, ws, { ...bank, amount: 1000 });
        await sendInvoice(token, ws, paid.id);
        await markPaid(token, ws, paid.id);

        const pending = await createInvoice(token, ws, { ...bank, amount: 500, dueDate: '2099-01-01' });
        await sendInvoice(token, ws, pending.id);

        const overdue = await createInvoice(token, ws, { ...bank, amount: 250, dueDate: '2020-01-01' });
        await sendInvoice(token, ws, overdue.id);

        await createInvoice(token, ws, { amount: 9999 }); // a draft: counted nowhere

        const res = await api().get(`/workspaces/${ws}/dashboard`).set(auth(token));
        expect(res.status).toBe(200);

        const { collected, pending: p, overdue: o } = res.body.data;
        expect(collected).toHaveLength(1);
        expect(Number(collected[0].total)).toBe(1000);
        expect(Number(p[0].total)).toBe(500);
        expect(Number(o[0].total)).toBe(250);
    });
});