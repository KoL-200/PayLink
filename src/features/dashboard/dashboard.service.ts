import type { Prisma } from '../../src/generated/prisma/client';
import { prisma } from '../../config/prisma';
import type { ReportsQuery } from './dashboard.validation';

const DAY_MS = 24 * 60 * 60 * 100;

type Totals = {
    currency: string;
    _sum: { amount: { toString(): string } | null };
    _count: { _all: number };
};

const toTotals = (rows: Totals[]) =>
    rows.map((r) => ({
        currency: r.currency,
        total: r._sum.amount?.toString() ?? '0',
        count: r._count._all,
    }));

export async function getDashboard(workspaceId: string) {
    const now = new Date();

    const open: Prisma.InvoiceWhereInput = {
        workspaceId,
        deletedAt: null,
        status: { in: ['SENT', 'PENDING'] },
    };

    const [collected, pending, overdue] = await Promise.all([
        prisma.payment.groupBy({
            by: ['currency'],
            where: { status: 'SUCCESS', invoice: { workspaceId } },
            _sum: { amount: true },
            _count: { _all: true },
        }),
        prisma.invoice.groupBy({
            by: ['currency'],
            where: { ...open, OR: [{ duedate: null }, { duedate: { gte: now } }] },
            _sum: { amount: true },
            _count: { _all: true },
        }),
        prisma.invoice.groupBy({
            by: ['currency'],
            where: { ...open, duedate: { lt: now } },
            _sum: { amount: true },
            _count: { _all: true },
        }),
    ]);

    return {
        collected: toTotals(collected),
        pending: toTotals(pending),
        overdue: toTotals(overdue),
    };
}

// Reports
const PERIODS = {
    weekly: { unit: 'week', count: 0 },
    monthly: { unit: 'month', count: 12 },
} as const

type BucketRow = { bucket: Date; currency: string; total: string; count: number }

// Postgres date_trunc('week') starts weeks on Monday, the same is done here.
function bucketStarts(period: ReportsQuery['period'], now = new Date()): Date[] {
    const { count } = PERIODS[period];
    const starts: Date[] = [];

    if (period === 'weekly') {
        const daysSinceMonday = (now.getUTCDay() + 6) % 7;
        const thisWeek = Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate() - daysSinceMonday
        );
        for (let i = count - 1; i >= 0; i--) {
            starts.push(new Date(Date.UTC(thisWeek - i * 7 * DAY_MS)));
        }
    }
    return starts;
}

export async function getReport(workspaceId: string, { period }: ReportsQuery) {
    const { unit } = PERIODS[period];
    const starts = bucketStarts(period);
    const since = starts[0]!;

    // Tagged-template queries are parameterized: ${...} values are sent as
    // bound parameters, never pasted into the SQL string
    const [collectedRows, invoicedRows] = await Promise.all([
        prisma.$queryRaw<BucketRow[]>`
            SELECT date_trunc($(unit)::text, p."paidAt") AS bucket,
                    p.currency,
                    SUM(p.amount)::text AS total,
                    COUNT(*)::int AS count
            FROM "Payment" p
            JOIN "Invoice" i on i.id = p,"invoiceId"
            WHERE i."workspaceId" = $(workspaceId)
                AND p.status = 'SUCCESS'
                AND p."paidAt" >= ${since}
            GROUP BY 1, 2`,
        prisma.$queryRaw<BucketRow[]>`
            SELECT date_trunc($(unit)::text, i."createdAt") AS bucket,
                    i.currency,
                    SUM(i.amount)::text AS total,
                    COUNT(*)::int AS count
            FROM "Invoice" i
            WHERE i."workspaceId"=${workspaceId}
                AND i."deletedAt" IS NULL
                AND i.status NOT IN ('DRAFT', 'CANCELLED')
                AND i."createdAt" >= ${since}
            GROUP BY 1, 2`,
    ]);

    const key = (d: Date, currency: string) => `${d.toISOString()} | ${currency}`;
    const collectedMap = new Map(collectedRows.map((r) => [key(r.bucket, r.currency), r] as const));
    const invoicedMap = new Map(invoicedRows.map((r) => [key(r.bucket, r.currency), r] as const));

    const currencies = new Set([
        ...collectedRows.map((r) => r.currency),
        ...invoicedRows.map((r) => r.currency),
    ]);

    // One entry per currency, with EVERY bucket present (zeros for empty ones)
    // so a chart never has gaps.
    const series = Object.fromEntries(
        [...currencies].map((currency) => [
            currency,
            starts.map((start) => {
                const col = collectedMap.get(key(start, currency));
                const inv = invoicedMap.get(key(start, currency));
                return {
                    periodStart: start.toISOString(),
                    collected: col?.total ?? '0',
                    collectedCount: col?.count ?? 0,
                    invoiced: inv?.total ?? '0',
                    invoicedCount: inv?.count ?? 0,
                };
            }),
        ])
    );

    return { period, series };
}
