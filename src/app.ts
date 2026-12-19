import express, { Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { notFoundHandler, errorHandler } from './common/middleware/error-handler';
import { globalLimiter } from './common/middleware/rate-limit';
import { prisma } from './config/prisma';

// auth
import { authRoutes } from './features/auth';

// workspaces
import { workspaceRoutes } from './features/workspaces';

// customers
import { customerRoutes } from './features/customers';

// bank-accounts
import { bankAccountRoutes } from './features/bank-accounts';

// invoices
import { invoiceRoutes, publicInvoiceRoutes } from './features/invoices';

// payments/webhooks
import { bachsWebhookRouter } from './features/payments/payments.routes';

// dashboard
import { dashboardRoutes } from './features/dashboard';

const app: Express = express();

app.use(helmet());
app.use(cors());
app.set('trust proxy', 1);
app.use(globalLimiter);
app.use('/webhooks', bachsWebhookRouter);
app.use(express.json({ limit: '100kb' }));

app.get('/health', (_req, res) => {
    res.json({ success: true, status: 'ok', uptime: process.uptime() });
});

// DB health check
app.get('/health/db', async (_req, res) => {
    await prisma.$queryRaw` SELECT 1`;
    res.json({ success: true, db: 'connected' })
})

// other routes will be mounted
app.use('/auth', authRoutes);
app.use('/workspaces', workspaceRoutes);
app.use('/workspaces/:id/customers', customerRoutes);
app.use('/workspaces/:id/bank-accounts', bankAccountRoutes);
app.use('/workspaces/:id/invoices', invoiceRoutes);
app.use('/public/invoices', publicInvoiceRoutes);
app.use('/workspaces/:id', dashboardRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;