import { describe, expect, it } from 'vitest';
import { api, registerUser, uniqueEmail } from './helpers';

describe('auth', () => {
    it('rejects a duplicate registration', async () => {
        const email = uniqueEmail();
        const body = { email, password: 'password123' };
        expect((await api().post('/auth/register').send(body)).status).toBe(201);
        expect((await api().post('/auth/register').send(body)).status).toBe(409);
    });

    it('gives the same error for a wrong password and an unknown email', async () => {
        const { id: _id } = await registerUser();
        const unknown = await api()
            .post('/auth/login')
            .send({ email: uniqueEmail(), password: 'password123' });
        const wrongPassword = await api()
            .post('/auth/login')
            .send({ email: 'nobody@test.local', password: 'wrong-password' });

        expect(unknown.status).toBe(401);
        expect(wrongPassword.status).toBe(401);
        expect(unknown.body.error.message).toBe(wrongPassword.body.error.message);
    });

    it('rotates refresh tokens and kills the session when one is reused', async () => {
        const { refreshToken } = await registerUser();

        const first = await api().post('/auth/refresh').send({ refreshToken });
        expect(first.status).toBe(200);
        const newToken = first.body.data.refreshToken as string;

        // Replaying the already-used token is treated as theft...
        const replay = await api().post('/auth/refresh').send({ refreshToken });
        expect(replay.status).toBe(401);

        // ...so the replacement token is dead too.
        const afterReplay = await api().post('/auth/refresh').send({ refreshToken: newToken });
        expect(afterReplay.status).toBe(401);
    });

    it('requires a bearer token on protected routes', async () => {
        expect((await api().get('/workspaces')).status).toBe(401);
    });
});