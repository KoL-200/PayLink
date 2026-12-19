import { Prisma } from "../../src/generated/prisma/client";

export const isPrismaError = (
    err: unknown,
    code: string
): err is Prisma.PrismaClientKnownRequestError =>
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === code;