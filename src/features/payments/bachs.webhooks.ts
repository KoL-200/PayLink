import crypto from 'crypto';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { BadRequestError, UnauthorizedError } from '../../common/errors';
import { amountsEqual } from '../../common/utils/money';

type BachsEvent = {
  id: string;
  type: string;
  created_at?: string;
  organization_id?: string;
  account?: string;
  data?: Record<string, unknown>;
};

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
    update: { eventType: event.type, payload: event as unknown as object },
    create: {
      provider: 'BACHS',
      eventId: event.id,
      eventType: event.type,
      payload: event as unknown as object,
      processed: false,
    },
  });
  if (record.processed) return { received: true, duplicate: true };

  // Claim event for processing; concurrent deliveries will no-op if already claimed/processed.
  const claim = await prisma.webhookEvent.updateMany({
    where: { id: record.id, processed: false },
    data: { processed: true },
  });
  if (claim.count === 0) return { received: true, duplicate: true };

  try {
    if (event.type === 'collection.succeeded' || event.type === 'checkout.completed') {
      await handlePaymentSuccess(event);
    }
  } catch (err) {
    // Allow retry for failed processing; handler logic should remain idempotent.
    await prisma.webhookEvent.update({
      where: { id: record.id },
      data: { processed: false },
    }).catch(() => undefined);
    throw err;
  }

  return { received: true };
}

async function handlePaymentSuccess(event: BachsEvent) {
  const data = event.data ?? {};
  const checkoutId = typeof data.checkout_id === 'string' ? data.checkout_id : undefined;
  const reference = typeof data.reference === 'string' ? data.reference : undefined;
  const amount = typeof data.amount === 'string' ? data.amount : undefined;
  const currency = typeof data.currency === 'string' ? data.currency : undefined;
  const status = typeof data.status === 'string' ? data.status : undefined;

  // collection.succeeded can be SUCCEEDED/ACCEPTED/OVERPAID; checkout.completed is completion.
  if (event.type === 'collection.succeeded' && status && !['SUCCEEDED', 'ACCEPTED', 'OVERPAID'].includes(status)) {
    return;
  }

  const invoice = await prisma.invoice.findFirst({
    where: {
      deletedAt: null,
      OR: [
        ...(checkoutId ? [{ provider: 'BACHS' as const, providerRef: checkoutId }] : []),
        ...(reference ? [{ number: reference }] : []),
      ],
    },
  });
  if (!invoice) return;

  if (invoice.status === 'PAID' || invoice.status === 'CANCELLED') return;
  if (amount && !amountsEqual(String(invoice.amount), amount)) return;
  if (currency && invoice.currency !== currency) return;

  const paidAt = new Date();
  const providerRef = (typeof data.charge_id === 'string' && data.charge_id) || checkoutId || reference || event.id;

  await prisma.$transaction(async (tx) => {
    const { count } = await tx.invoice.updateMany({
      where: { id: invoice.id, deletedAt: null, status: { in: ['DRAFT', 'SENT', 'PENDING', 'FAILED'] } },
      data: { status: 'PAID', paidAt, provider: 'BACHS', providerRef: checkoutId ?? invoice.providerRef },
    });
    if (count === 0) return;

    await tx.payment.upsert({
      where: { provider_providerRef: { provider: 'BACHS', providerRef } },
      update: {
        invoiceId: invoice.id,
        amount: invoice.amount,
        currency: invoice.currency,
        status: 'SUCCESS',
        paidAt,
        rawPayload: event as unknown as object,
      },
      create: {
        invoiceId: invoice.id,
        amount: invoice.amount,
        currency: invoice.currency,
        status: 'SUCCESS',
        provider: 'BACHS',
        providerRef,
        paidAt,
        rawPayload: event as unknown as object,
      },
    });
  });
}
