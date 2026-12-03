import { Request, Response } from 'express';
import { handleBachsWebhook } from './bachs.webhooks';

export async function bachsWebhook(req: Request, res: Response) {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
  const result = await handleBachsWebhook(rawBody, req.headers as Record<string, unknown>);
  res.status(200).json({ success: true, data: result });
}
