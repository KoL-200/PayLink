import { ErrorRequestHandler, RequestHandler } from "express";
import { AppError, NotFoundError } from "../errors";
import { env } from '../../config/env';
import { Prisma } from "../../src/generated/prisma/client";

const PRISMA_ERRORS: Record<string, { status: number, code: string, message: string }> = {
    P2002: { status: 409, code: 'CONFLICT', message: 'Resource already exists' },
    P2025: { status: 404, code: 'NOT_FOUND', message: 'Resource not found' },
    P2003: { status: 400, code: 'BAD_REQUEST', message: 'Related records does not exist' },
};

export const notFoundHandler: RequestHandler = (req, _res, next) => {
    next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`));
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
    if (err instanceof AppError) {
        res.status(err.statusCode).json(
            {
                success: false,
                error: {
                    code: err.code,
                    message: err.message,
                    details: err.details
                },

            }
        );
        return;
    }

    if (err instanceof Prisma.PrismaClientKnownRequestError) {
        const mapped = PRISMA_ERRORS[err.code];
        if (mapped) {
            res.status(mapped.status).json({
                success: false,
                error: { code: mapped.code, message: mapped.message },
            });
            return;
        }
    }

    // Malformed JSON body (express.json throws this)
    if (err?.type === 'entity.parse.failed') {
        res.status(400).json({
            success: false,
            error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON' },
        });
        return;
    }

    console.error(err);
    res.status(500).json(
        {
            success: false,
            error: {
                code: 'INTERNAL_ERROR',
                message: env.NODE_ENV === 'production' ? 'internal server error' : String(err),
            },
        }
    );
};