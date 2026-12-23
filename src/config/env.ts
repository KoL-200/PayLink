import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.string().default('4000'),
    DATABASE_URL: z.string().nonempty('DATABASE_URL is required'),
    TEST_DATABASE_URL: z.string().nonempty('TEST_DATABASE_URL is required').optional(),
    JWT_ACCESS_SECRET: z.string().nonempty('JWT_ACCESS_SECRET is required'),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(7),
    APP_BASE_URL: z.string().url().default('http://localhost:3000'),
    BACHS_API_URL: z.string().url().default('https://sandbox-api.bachs.io'),
    BACHS_SECRET_KEY: z.string().min(1).optional(),
    BACHS_WEBHOOK_SECRET: z.string().min(1).optional(),
    BACHS_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    REDIS_URL: z.string().min(1).optional(),
    RESEND_API_KEY: z.string().optional(),
    EMAIL_FROM: z.string().default('PayLink <onboarding@resend.dev>'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
    console.error('Invalid environment variables:', parsed.error.flatten());
    process.exit(1);
}

export const env = parsed.data;