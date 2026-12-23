import { describe, expect, it } from 'vitest';
import { prisma } from '../src/config/prisma';
import {
    api, auth, createBankAccount, createCustomer, createInvoice,
    registerUser, setupTenant,
} from './helpers';

describe('tenant isolation', () => {
    it("hides one workspace's resources from a non-member", async () => {
        const alice = await setupTenant();
        const invoice = await createInvoice(alice.token, alice.ws);
        await createBankAccount(alice.token, alice.ws);
        const bob = await registerUser();

        const paths = [
            '/customers',
            '/invoices',
            `/invoices/${invoice.id}`,
            '/bank-accounts',
            '/dashboard',
            '/reports',
        ];
        for (const path of paths) {
            const res = await api().get(`/workspaces/${alice.ws}${path}`).set(auth(bob.token));
            expect(res.status, `GET ${path}`).toBe(404);
        }

        const write = await api()
            .post(`/workspaces/${alice.ws}/invoices`)
            .set(auth(bob.token))
            .send({ title: 'sneaky', amount: 1 });
        expect(write.status).toBe(404);
    });

    it("cannot reach another workspace's invoice through your own workspace", async () => {
        const alice = await setupTenant();
        const invoice = await createInvoice(alice.token, alice.ws);
        const bob = await setupTenant();

        const read = await api()
            .get(`/workspaces/${bob.ws}/invoices/${invoice.id}`)
            .set(auth(bob.token));
        expect(read.status).toBe(404);

        const edit = await api()
            .patch(`/workspaces/${bob.ws}/invoices/${invoice.id}`)
            .set(auth(bob.token))
            .send({ title: 'hijacked' });
        expect(edit.status).toBe(404);
    });

    it("cannot attach another workspace's customer or bank account to an invoice", async () => {
        const alice = await setupTenant();
        const aliceCustomer = await createCustomer(alice.token, alice.ws);
        const aliceBank = await createBankAccount(alice.token, alice.ws);
        const bob = await setupTenant();

        const withCustomer = await api()
            .post(`/workspaces/${bob.ws}/invoices`)
            .set(auth(bob.token))
            .send({ title: 'x', amount: 10, customerId: aliceCustomer });
        expect(withCustomer.status).toBe(400);

        const withBank = await api()
            .post(`/workspaces/${bob.ws}/invoices`)
            .set(auth(bob.token))
            .send({ title: 'x', amount: 10, paymentMethod: 'BANK_TRANSFER', bankAccountId: aliceBank });
        expect(withBank.status).toBe(400);
    });

    it('lets a VIEWER read but not write', async () => {
        const owner = await setupTenant();
        const viewer = await registerUser();
        await prisma.workspaceMember.create({
            data: { workspaceId: owner.ws, userId: viewer.id, role: 'VIEWER' },
        });

        const read = await api().get(`/workspaces/${owner.ws}/customers`).set(auth(viewer.token));
        expect(read.status).toBe(200);

        const write = await api()
            .post(`/workspaces/${owner.ws}/customers`)
            .set(auth(viewer.token))
            .send({ name: 'Nope' });
        expect(write.status).toBe(403);
    });
});