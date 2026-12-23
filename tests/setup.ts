import fs from 'fs';
import { config, parse } from 'dotenv';
import { afterAll, vi } from 'vitest';

// Remember the dev database URL before we override anything...
const devEnv = fs.existsSync('.env') ? parse(fs.readFileSync('.env')) : {};

config({ path: '.env.test', override: true });
process.env.NODE_ENV = 'test';

// ...and refuse to run if tests would touch it.
if (
    !process.env.TEST_DATABASE_URL ||
    process.env.TEST_DATABASE_URL === devEnv.DATABASE_URL
) {
    throw new Error(
        'Refusing to run tests: .env.test must define a TEST_DATABASE_URL different from your dev DATABASE_URL.'
    );
}

// No Redis in tests: the email queue becomes a stub that records calls.
vi.mock('../src/jobs/queues', () => ({
    emailQueue: {
        add: vi.fn().mockResolvedValue(undefined),
        getJob: vi.fn().mockResolvedValue(null),
        close: vi.fn(),
    },
}));

afterAll(async () => {
    const { prisma } = await import('../src/config/prisma');
    await prisma.$disconnect();
});