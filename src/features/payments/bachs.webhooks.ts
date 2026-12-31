import crypto from 'crypto';
import { Prisma } from '../../src/generated/prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { BadRequestError, UnauthorizedError } from '../../common/errors';
import { readBachsEventFields, settleProviderPayment, ignored, type SettlementResult } from './payments.settlement';

type BachsEvent = {
  id: string;
  type: string;
  created_at?: string;
  organization_id?: string;
  account?: string;
  data?: Record<string, unknown>;
};

type PaymentOutcome = 'PAID' | 'IGNORED' | 'CONFLICT';
type HandledResult = {
  duplicate: boolean;
  outcome: PaymentOutcome | 'DUPLICATE';
  detail: string | null;
};

function readString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function errorDetail(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `PROCESSING_ERROR:${message}`.slice(0, 1000);
}

function timingSafeEqualHex(a: string, b: string) {
  const aBuf = Buffer.from(a, 'hex');
  const bBuf = Buffer.from(b, 'hex');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export function verifyBachsSignature(rawBody: Buffer, headers: Record<string, unknown>) {
  const secret = env.BACHS_WEBHOOK_SECRET;
  if (!secret) throw new BadRequestError('BACHS_WEBHOOK_SECRET is not configured');

  const v2 = String(headers['x-bachs-signature-v2'] ?? '');
  const v1 = String(headers['x-bachs-signature'] ?? '');
  const tsHeader = String(headers['x-bachs-timestamp'] ?? '');

  const parts = new Map<string, string[]>();
  for (const part of v2.split(',')) {
    const [k, ...rest] = part.split('=');
    if (!k || rest.length === 0) continue;
    const key = k.trim();
    const value = rest.join('=').trim();
    const arr = parts.get(key) ?? [];
    arr.push(value);
    parts.set(key, arr);
  }

  const timestamp = Number(parts.get('t')?.[0] ?? tsHeader);
  if (!Number.isFinite(timestamp)) throw new UnauthorizedError('Invalid webhook signature');

  const toleranceSec = 300;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > toleranceSec) throw new UnauthorizedError('Stale webhook signature');

  const signed = `${timestamp}.${rawBody.toString('utf8')}`;
  const expected = crypto.createHmac('sha256', secret).update(signed).digest('hex');
  const candidates = [...(parts.get('v1') ?? []), ...(v1 ? [v1] : [])].filter(Boolean);
  if (candidates.length === 0) throw new UnauthorizedError('Missing webhook signature');

  const ok = candidates.some((sig) => timingSafeEqualHex(expected, sig));
  if (!ok) throw new UnauthorizedError('Invalid webhook signature');
}

export async function handleBachsWebhook(rawBody: Buffer, headers: Record<string, unknown>) {
  verifyBachsSignature(rawBody, headers);

  const event = JSON.parse(rawBody.toString('utf8')) as BachsEvent;
  if (!event?.id || !event?.type) throw new BadRequestError('Invalid webhook payload');

  const record = await prisma.webhookEvent.upsert({
    where: { provider_eventId: { provider: 'BACHS', eventId: event.id } },
    update: {},
    create: {
      provider: 'BACHS',
      eventId: event.id,
      eventType: event.type,
      payload: event as unknown as object,
      processed: false,
    },
  });
  if (record.processed) return { received: true, duplicate: true };

  const storedEvent = record.payload as unknown as BachsEvent;
  let result: HandledResult;
  try {
    result = await prisma.$transaction(async (tx): Promise<HandledResult> => {
      const claim = await tx.webhookEvent.updateMany({
        where: { id: record.id, processed: false },
        data: { processed: true },
      });
      if (claim.count === 0) {
        return { duplicate: true, outcome: 'DUPLICATE', detail: null };
      }

      const processing = await processBachsEvent(tx, storedEvent);

      await tx.webhookEvent.update({
        where: { id: record.id },
        data: {
          processed: true,
          outcome: processing.outcome,
          outcomeDetail: processing.detail,
          processedAt: new Date(),
        },
      });

      return { duplicate: false, outcome: processing.outcome, detail: processing.detail };
    });
  } catch (err) {
    await prisma.webhookEvent.update({
      where: { id: record.id },
      data: { processed: false, outcome: 'FAILED', outcomeDetail: errorDetail(err) },
    }).catch(() => undefined);
    throw err;
  }

  return {
    received: true,
    duplicate: result.duplicate,
    outcome: result.outcome,
    ...(result.detail ? { detail: result.detail } : {}),
  };
}

async function processBachsEvent(tx: Prisma.TransactionClient, event: BachsEvent): Promise<SettlementResult> {
  if (event.type === 'collection.succeeded' || event.type === 'checkout.completed') {
    return settleProviderPayment(tx, {
      provider: 'BACHS',
      eventType: event.type,
      eventId: event.id,
      ...readBachsEventFields(event),
      rawPayload: event as unknown as object,
    });
  }

  if (event.type === 'checkout.expired') {
    return handleCheckoutExpired(tx, event);
  }

  if (event.type === 'collection.failed' || event.type === 'collection.underpaid') {
    return handleCollectionIssue(tx, event);
  }

  return ignored(`UNSUPPORTED_EVENT_TYPE:${event.type}`);
}

async function handleCheckoutExpired(tx: Prisma.TransactionClient, event: BachsEvent): Promise<SettlementResult> {
  const data = event.data ?? {};
  const checkoutId = readString(data.checkout_id);
  if (!checkoutId) return ignored('MISSING_CHECKOUT_ID');

  const invoice = await tx.invoice.findFirst({
    where: { deletedAt: null, provider: 'BACHS', providerRef: checkoutId },
  });
  if (!invoice) return ignored('UNKNOWN_INVOICE');
  if (invoice.status === 'PAID' || invoice.status === 'CANCELLED') return ignored(`INVOICE_${invoice.status}`);
  if (!['SENT', 'PENDING', 'FAILED'].includes(invoice.status)) return ignored(`INVOICE_STATUS_${invoice.status}`);

  const { count } = await tx.invoice.updateMany({
    where: { id: invoice.id, deletedAt: null, status: { in: ['SENT', 'PENDING', 'FAILED'] } },
    data: { status: 'EXPIRED' },
  });
  if (count === 0) return ignored('INVOICE_STATUS_CHANGED');

  await tx.auditLog.create({
    data: {
      workspaceId: invoice.workspaceId,
      actorId: null,
      action: 'invoice.expired',
      entityType: 'Invoice',
      entityId: invoice.id,
      metadata: {
        source: 'webhook',
        provider: 'BACHS',
        eventType: event.type,
        eventId: event.id,
        checkoutId,
        previousStatus: invoice.status,
        nextStatus: 'EXPIRED',
      } as Prisma.InputJsonValue,
    },
  });

  return { outcome: 'IGNORED', detail: 'CHECKOUT_EXPIRED' };
}

async function handleCollectionIssue(tx: Prisma.TransactionClient, event: BachsEvent): Promise<SettlementResult> {
  const data = event.data ?? {};
  const checkoutId = readString(data.checkout_id);
  const reference = readString(data.reference);
  const metadata = typeof data.metadata === 'object' && data.metadata !== null && !Array.isArray(data.metadata)
    ? (data.metadata as Record<string, unknown>)
    : {};
  const metadataInvoiceId = readString(metadata.invoiceId);

  const matchers: Array<{ id?: string; provider?: 'BACHS'; providerRef?: string }> = [];
  if (checkoutId) matchers.push({ provider: 'BACHS', providerRef: checkoutId });
  if (reference) matchers.push({ id: reference });
  if (metadataInvoiceId) matchers.push({ id: metadataInvoiceId });
  if (matchers.length === 0) return ignored('NO_INVOICE_IDENTIFIER');

  const invoice = await tx.invoice.findFirst({ where: { deletedAt: null, OR: matchers } });
  if (!invoice) return ignored('UNKNOWN_INVOICE');
  if (invoice.status === 'PAID' || invoice.status === 'CANCELLED') return ignored(`INVOICE_${invoice.status}`);

  // Do not auto-fail/mark underpaid as paid. Record for operator visibility.
  if (event.type === 'collection.failed' && ['SENT', 'PENDING'].includes(invoice.status)) {
    await tx.invoice.updateMany({
      where: { id: invoice.id, deletedAt: null, status: { in: ['SENT', 'PENDING'] } },
      data: { status: 'FAILED' },
    });
    await tx.auditLog.create({
      data: {
        workspaceId: invoice.workspaceId,
        actorId: null,
        action: 'invoice.payment_failed',
        entityType: 'Invoice',
        entityId: invoice.id,
        metadata: {
          source: 'webhook', provider: 'BACHS', eventType: event.type, eventId: event.id,
          checkoutId: checkoutId ?? null, previousStatus: invoice.status, nextStatus: 'FAILED',
          amount: readString(data.amount) ?? null, currency: readString(data.currency) ?? null,
        } as Prisma.InputJsonValue,
      },
    });
    return { outcome: 'IGNORED', detail: 'COLLECTION_FAILED' };
  }

  await tx.auditLog.create({
    data: {
      workspaceId: invoice.workspaceId,
      actorId: null,
      action: 'invoice.payment_issue',
      entityType: 'Invoice',
      entityId: invoice.id,
      metadata: {
        source: 'webhook', provider: 'BACHS', eventType: event.type, eventId: event.id,
        checkoutId: checkoutId ?? null, invoiceStatus: invoice.status,
        amount: readString(data.amount) ?? null, currency: readString(data.currency) ?? null,
        status: readString(data.status) ?? null,
      } as Prisma.InputJsonValue,
    },
  });

  return { outcome: 'IGNORED', detail: event.type === 'collection.underpaid' ? 'COLLECTION_UNDERPAID' : 'COLLECTION_ISSUE' };
}
