import request from 'supertest';
import { expect } from 'vitest';
import app from '../src/app';

export const api = () => request(app);
export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

let seq = 0;
export const uniqueEmail = () => `u${Date.now()}-${seq++}@test.local`;

export async function registerUser() {
    const res = await api()
        .post('/auth/register')
        .send({ email: uniqueEmail(), password: 'password123', name: 'Tester' });
    expect(res.status).toBe(201);
    return {
        id: res.body.data.user.id as string,
        token: res.body.data.accessToken as string,
        refreshToken: res.body.data.refreshToken as string,
    };
}

export async function createWorkspace(token: string) {
    const res = await api().post('/workspaces').set(auth(token)).send({ name: 'Test Studio' });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
}

// A fresh user with a workspace of their own.
export async function setupTenant() {
    const user = await registerUser();
    const ws = await createWorkspace(user.token);
    return { ...user, ws };
}

export async function createCustomer(token: string, ws: string, email = uniqueEmail()) {
    const res = await api()
        .post(`/workspaces/${ws}/customers`)
        .set(auth(token))
        .send({ name: 'Customer', email });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
}

export async function createBankAccount(token: string, ws: string) {
    const res = await api()
        .post(`/workspaces/${ws}/bank-accounts`)
        .set(auth(token))
        .send({ bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Test Studio' });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
}

export async function createInvoice(
    token: string,
    ws: string,
    body: Record<string, unknown> = {}
) {
    const res = await api()
        .post(`/workspaces/${ws}/invoices`)
        .set(auth(token))
        .send({ title: 'Test invoice', amount: 1000, ...body });
    expect(res.status).toBe(201);
    return res.body.data as { id: string; number: string; status: string };
}

export const sendInvoice = (token: string, ws: string, id: string) =>
    api().post(`/workspaces/${ws}/invoices/${id}/send`).set(auth(token));

export const markPaid = (token: string, ws: string, id: string) =>
    api()
        .post(`/workspaces/${ws}/invoices/${id}/mark-as-paid`)
        .set(auth(token))
        .send({ note: 'test' });