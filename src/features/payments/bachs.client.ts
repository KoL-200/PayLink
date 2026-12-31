import { env } from '../../config/env';
import { BadRequestError } from '../../common/errors';

type Json = Record<string, unknown>;

export type BachsCheckoutSession = {
  checkout_id: string;
  checkout_url: string;
  status: string;
  expires_at?: string;
  created_at?: string;
  reference?: string | null;
};

function requireBachsKey() {
  if (!env.BACHS_SECRET_KEY) {
    throw new BadRequestError('Bachs is not configured. Set BACHS_SECRET_KEY.');
  }
  return env.BACHS_SECRET_KEY;
}

async function bachsRequest<T>(path: string, init: RequestInit & { idempotencyKey?: string } = {}): Promise<T> {
  const key = requireBachsKey();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;

  const res = await fetch(`${env.BACHS_API_URL}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(env.BACHS_TIMEOUT_MS),
  });
  const text = await res.text();
  let data: Json | null = null;
  if (text) {
    try {
      data = JSON.parse(text) as Json;
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const detail =
      (data?.detail as string | undefined) ??
      (text && !data ? text.slice(0, 300) : undefined) ??
      `Bachs request failed (${res.status})`;
    throw new BadRequestError(detail, data ?? text ?? undefined);
  }

  if (data === null) {
    throw new BadRequestError(`Invalid JSON response from Bachs (${res.status})`, text || undefined);
  }
  return data as T;
}

export async function createCheckoutSession(input: {
  amount: string;
  currency: string;
  reference: string;
  customer?: { email?: string; name?: string };
  metadata?: Record<string, unknown>;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
}): Promise<BachsCheckoutSession> {
  const body: Json = {
    pricing: { currency: input.currency, amount: input.amount, price_type: 'fixed' },
    reference: input.reference,
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    metadata: input.metadata,
  };

  if (input.customer?.email) {
    body.customer = {
      email: input.customer.email,
      ...(input.customer.name ? { name: input.customer.name } : {}),
    };
  }

  return bachsRequest<BachsCheckoutSession>('/v1/checkout-sessions', {
    method: 'POST',
    body: JSON.stringify(body),
    idempotencyKey: input.idempotencyKey,
  });
}

export async function getCheckoutSession(checkoutId: string): Promise<BachsCheckoutSession> {
  return bachsRequest<BachsCheckoutSession>(`/v1/checkout-sessions/${encodeURIComponent(checkoutId)}`, {
    method: 'GET',
  });
}

export function isTerminalBachsCheckoutStatus(status: string | undefined): boolean {
  const s = (status ?? '').toLowerCase();
  return ['completed', 'expired', 'cancelled', 'canceled', 'failed'].includes(s);
}

export function isPaidBachsCheckoutStatus(status: string | undefined): boolean {
  return (status ?? '').toLowerCase() === 'completed';
}

export function isExpiredBachsCheckoutStatus(status: string | undefined): boolean {
  return (status ?? '').toLowerCase() === 'expired';
}
