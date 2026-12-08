import { z } from 'zod';

export const reportsQuerySchema = z.object({
    period: z.enum(['weekly', 'monthly']).default('weekly'),
});

export type ReportsQuery = z.infer<typeof reportsQuerySchema>;