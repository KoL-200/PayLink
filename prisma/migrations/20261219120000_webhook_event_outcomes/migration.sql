-- CreateEnum
CREATE TYPE "WebhookEventOutcome" AS ENUM ('PAID', 'DUPLICATE', 'IGNORED', 'CONFLICT', 'FAILED');

-- AlterTable
ALTER TABLE "WebhookEvent"
    ADD COLUMN "outcome" "WebhookEventOutcome",
    ADD COLUMN "outcomeDetail" TEXT,
    ADD COLUMN "processedAt" TIMESTAMP(3);
