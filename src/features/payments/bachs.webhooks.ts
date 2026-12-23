import crypto from 'crypto';
import { Prisma } from '../../src/generated/prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { BadRequestError, UnauthorizedError } from '../../common/errors';
import { amountAtLeast, amountsEqual } from '../../common/utils/money';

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
type ProcessingResult = { outcome: PaymentOutcome; detail: string | null };

function ignored(detail: string): ProcessingResult {
  return { outcome: 'IGNORED', detail };
}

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
    // Claiming the event and applying the payment share one transaction. A crash
    // rolls both back, leaving the event available for Bachs to retry.
    result = await prisma.$transaction(async (tx): Promise<HandledResult> => {
      const claim = await tx.webhookEvent.updateMany({
        where: { id: record.id, processed: false },
        data: { processed: true },
      },);
      if (claim.count === 0) {
        return { duplicate: true, outcome: 'DUPLICATE', detail: null };
      }

      const processing: ProcessingResult =
        storedEvent.type === 'collection.succeeded' || storedEvent.type === 'checkout.completed'
          ? await applyProviderPayment(tx, storedEvent)
          : ignored(`UNSUPPORTED_EVENT_TYPE:${storedEvent.type}`);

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
    // The transaction already rolled back the claim. Record why this attempt failed
    // for the audit trail, but keep processed=false so the next delivery can retry.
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

async function applyProviderPayment(tx: Prisma.TransactionClient, event: BachsEvent): Promise<ProcessingResult> {
  const data = event.data ?? {};
  const checkoutId = readString(data.checkout_id);
  const reference = readString(data.reference);
  const chargeId = readString(data.charge_id);
  const amount = readString(data.amount);
  const currency = readString(data.currency);
  const status = readString(data.status);

  // A terminal success event must carry the money facts. Without them the service
  // would mark an invoice paid using amounts copied from its own database.
  if (!amount) return ignored('MISSING_AMOUNT');
  if (!currency) return ignored('MISSING_CURRENCY');

  if (event.type === 'collection.succeeded' && status &&
    !['SUCCEEDED', 'ACCEPTED', 'OVERPAID'].includes(status.toUpperCase())) {
    return ignored(`UNSUPPORTED_STATUS:${status}`);
  }

  const metadata = typeof data.metadata === 'object' && data.metadata !== null && !Array.isArray(data.metadata)
    ? data.metadata as Record<string, unknown>
    : {};
  const metadataInvoiceId = readString(metadata.invoiceId);

  // Only globally unique identifiers are safe here. Invoice numbers are unique per
  // workspace, so they must never be used to match a webhook to an invoice.
  const matchers: { id?: string; provider?: 'BACHS'; providerRef?: string }[] = [];
  if (checkoutId) matchers.push({ provider: 'BACHS', providerRef: checkoutId });
  if (reference) matchers.push({ id: reference });
  if (metadataInvoiceId) matchers.push({ id: metadataInvoiceId });
  if (matchers.length === 0) return ignored('NO_INVOICE_IDENTIFIER');

  const invoice = await tx.invoice.findFirst({
    where: { deletedAt: null, OR: matchers },
  });
  if (!invoice) return ignored('UNKNOWN_INVOICE');
  if (invoice.status === 'PAID' || invoice.status === 'CANCELLED') return ignored(`INVOICE_${invoice.status}`);

  const paidCurrency = currency.toUpperCase();
  if (invoice.currency.toUpperCase() !== paidCurrency) return ignored(`CURRENCY_MISMATCH:${currency}`);

  const invoiceAmount = String(invoice.amount);
  const amountOk = status?.toUpperCase() === 'OVERPAID'
    ? amountAtLeast(amount, invoiceAmount)
    : amountsEqual(amount, invoiceAmount);
  if (!amountOk) return ignored(`AMOUNT_MISMATCH:${amount}`);

  // Only provider-issued identifiers are safe as a payment key. data.reference is
  // a human-readable invoice number on legacy checkouts and must not be used here.
  const providerRef = chargeId || checkoutId || event.id;
  const existing = await tx.payment.findUnique({
    where: { provider_providerRef: { provider: 'BACHS', providerRef } },
  });
  if (existing && existing.invoiceId !== invoice.id) {
    return { outcome: 'CONFLICT', detail: `PAYMENT_REF_OWNED_BY:${existing.invoiceId}` };
  }

  const paidAt = new Date();
  const { count } = await tx.invoice.updateMany({
    where: { id: invoice.id, deletedAt: null, status: { in: ['DRAFT', 'SENT', 'PENDING', 'FAILED'] } },
    data: { status: 'PAID', paidAt, provider: 'BACHS', providerRef: checkoutId ?? invoice.providerRef },
  });
  if (count === 0) return ignored('INVOICE_STATUS_CHANGED');

  // Create-only: an existing payment is never rewritten, least of all its invoiceId.
  if (!existing) {
    await tx.payment.create({
      data: {
        invoiceId: invoice.id,
        amount,
        currency: paidCurrency,
        status: 'SUCCESS',
        provider: 'BACHS',
        providerRef,
        paidAt,
        rawPayload: event as unknown as object,
      },
    });
  }

  return { outcome: 'PAID', detail: null };
}
