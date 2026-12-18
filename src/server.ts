import app from './app';
import { env } from './config/env';
import { prisma } from './config/prisma';
import { startEmailWorker } from './jobs/email.worker';
import { emailQueue } from './jobs/queues';

const server = app.listen(env.PORT, () => {
    console.log(`PayLink API running on port ${env.PORT} (${env.NODE_ENV})`);
});

const emailWorker = startEmailWorker();
let shuttingDown = false;

const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Shutting down (${signal})...`);

    try {
        await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
        });
        if (emailWorker) await emailWorker.close();
        if (emailQueue) await emailQueue.close();
        await prisma.$disconnect();
        process.exit(0);
    } catch (err) {
        console.error('Shutdown error', err);
        process.exit(1);
    }
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));