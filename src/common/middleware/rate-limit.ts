import { Request, Response, NextFunction } from "express";
import { rateLimit } from 'express-rate-limit';
import { TooManyRequestsError } from "../errors";
import { env } from "../../config/env";

// Shared settings. The handler forwards to ourt error handler, so 429s use
// the same JSON format as every other error.
const base = {
    standardHeaders: 'draft-7' as const,
    legacyHeaders: false,
    skip: () => env.NODE_ENV === 'test',
    handler: (_req: Request, _res: Response, next: NextFunction) =>
        next(new TooManyRequestsError()),
};

// Safety not for the whole API. Webhooks are excluded payment providers
// can burst, and we authenticate them by signature instead.
export const globalLimiter = rateLimit({
    ...base,
    windowMs: 60_000,
    limit: 300,
    skip: (req) => env.NODE_ENV === 'test' || req.path.startsWith('/webhooks'),
});

export const registerLimiter = rateLimit({ ...base, windowMs: 60 * 60_000, limit: 10 });

// Only FAILED logins count, so legitimate users are never punished
// but password guessing is capped
export const loginLimiter = rateLimit({
    ...base,
    windowMs: 15 * 60_000,
    limit: 10,
    skipSuccessfulRequests: true,
});

export const refreshLimiter = rateLimit({ ...base, windowMs: 15 * 60_000, limit: 60 });

export const publicInvoiceLimiter = rateLimit({ ...base, windowMs: 60_000, limit: 30 });

export const resendInvoiceLimiter = rateLimit({ ...base, windowMs: 60 * 60_000, limit: 5 });