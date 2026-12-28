import type { Prisma, InvoiceStatus, PaymentProvider } from '../../src/generated/prisma/client';
import { amountAtLeast, amountsEqual } from '../../common/utils/money';

export type ProviderPaymentInput = {
  provider: PaymentProvider;
  eventType: string;
  eventId: string;
  checkoutId?: string | undefined;
  reference?: string | undefined;
  metadataInvoiceId?: string | undefined;
  chargeId?: string | undefined;
  amount?: string | undefined;
  currency?: string | undefined;
  status?: string | undefined;
  rawPayload?: unknown;
  allowInvoiceStatuses?: InvoiceStatus[];
};

export type SettlementResult = {
  outcome: 'PAID' | 'IGNORED' | 'CONFLICT';
  detail: string | null;
  invoiceId?: string;
};

const ACTIVE_PROVIDER_STATUSES: InvoiceStatus[] = ['DRAFT', 'SENT', 'PENDING', 'FAILED', 'EXPIRED'];

function readString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

export function readBachsEventFields(event: {
  id: string;
  type: string;
  data?: Record<string, unknown>;
}) {
  const data = event.data ?? {};
  const metadata = typeof data.metadata === 'object' && data.metadata !== null && !Array.isArray(data.metadata)
    ? (data.metadata as Record<string, unknown>)
    : {};
  return {
    checkoutId: readString(data.checkout_id),
    reference: readString(data.reference),
    metadataInvoiceId: readString(metadata.invoiceId),
    chargeId: readString(data.charge_id),
    amount: readString(data.amount),
    currency: readString(data.currency),
    status: readString(data.status),
  };
}

export function ignored(detail: string): SettlementResult {
  return { outcome: 'IGNORED', detail };
}

export async function settleProviderPayment(
  tx: Prisma.TransactionClient,
  input: ProviderPaymentInput
): Promise<SettlementResult> {
  if (!input.amount) return ignored('MISSING_AMOUNT');
  if (!input.currency) return ignored('MISSING_CURRENCY');

  if (input.eventType === 'collection.succeeded' && input.status &&
    !['SUCCEEDED', 'ACCEPTED', 'OVERPAID'].includes(input.status.toUpperCase())) {
    return ignored(`UNSUPPORTED_STATUS:${input.status}`);
  }

  const matchers: Array<{ id?: string; provider?: PaymentProvider; providerRef?: string }> = [];
  if (input.checkoutId) matchers.push({ provider: input.provider, providerRef: input.checkoutId });
  if (input.reference) matchers.push({ id: input.reference });
  if (input.metadataInvoiceId) matchers.push({ id: input.metadataInvoiceId });
  if (matchers.length === 0) return ignored('NO_INVOICE_IDENTIFIER');

  const invoice = await tx.invoice.findFirst({
    where: { deletedAt: null, OR: matchers },
  });
  if (!invoice) return ignored('UNKNOWN_INVOICE');
  if (invoice.status === 'PAID' || invoice.status === 'CANCELLED') return ignored(`INVOICE_${invoice.status}`);

  const paidCurrency = input.currency.toUpperCase();
  if (invoice.currency.toUpperCase() !== paidCurrency) return ignored(`CURRENCY_MISMATCH:${input.currency}`);

  const invoiceAmount = String(invoice.amount);
  const amountOk = input.status?.toUpperCase() === 'OVERPAID'
    ? amountAtLeast(input.amount, invoiceAmount)
    : amountsEqual(input.amount, invoiceAmount);
  if (!amountOk) return ignored(`AMOUNT_MISMATCH:${input.amount}`);

  const providerRef = input.chargeId || input.checkoutId || input.eventId;
  const existing = await tx.payment.findUnique({
    where: { provider_providerRef: { provider: input.provider, providerRef } },
  });
  if (existing && existing.invoiceId !== invoice.id) {
    return { outcome: 'CONFLICT', detail: `PAYMENT_REF_OWNED_BY:${existing.invoiceId}`, invoiceId: invoice.id };
  }

  const allowed = input.allowInvoiceStatuses ?? ACTIVE_PROVIDER_STATUSES;
  if (!allowed.includes(invoice.status)) return ignored(`INVOICE_STATUS_${invoice.status}`);

  // Safety: if we know the event checkout id, only settle when it matches the current checkout ref
  // (or the invoice has no ref yet). This prevents stale checkout events from settling after recreation.
  if (input.checkoutId && invoice.providerRef && invoice.providerRef !== input.checkoutId) {
    return ignored('STALE_CHECKOUT_REFERENCE');
  }

  const paidAt = new Date();
  const { count } = await tx.invoice.updateMany({
    where: { id: invoice.id, deletedAt: null, status: { in: allowed } },
    data: {
      status: 'PAID',
      paidAt,
      provider: input.provider,
      providerRef: input.checkoutId ?? invoice.providerRef,
    },
  });
  if (count === 0) return ignored('INVOICE_STATUS_CHANGED');

  if (!existing) {
    await tx.payment.create({
      data: {
        invoiceId: invoice.id,
        amount: input.amount,
        currency: paidCurrency,
        status: 'SUCCESS',
        provider: input.provider,
        providerRef,
        paidAt,
        rawPayload: (input.rawPayload ?? null) as Prisma.InputJsonValue,
      },
    });
  }

  await tx.auditLog.create({
    data: {
      workspaceId: invoice.workspaceId,
      actorId: null,
      action: 'invoice.payment_settled',
      entityType: 'Invoice',
      entityId: invoice.id,
      metadata: {
        source: 'provider',
        provider: input.provider,
        eventType: input.eventType,
        eventId: input.eventId,
        checkoutId: input.checkoutId ?? null,
        providerRef,
        amount: input.amount,
        currency: paidCurrency,
        previousStatus: invoice.status,
        nextStatus: 'PAID',
      } as Prisma.InputJsonValue,
    },
  });

  return { outcome: 'PAID', detail: null, invoiceId: invoice.id };
}
