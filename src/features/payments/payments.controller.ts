import { Request, Response } from 'express';
import { BadRequestError } from '../../common/errors';
import { handleBachsWebhook } from './bachs.webhooks';

export async function bachsWebhook(req: Request, res: Response) {
  // The signature is computed over the exact bytes Bachs sent. A parsed-then-reserialized
  // body can never be verified reliably, so fail loudly if express.raw did not run.
  if (!Buffer.isBuffer(req.body)) {
    throw new BadRequestError('Webhook body must be raw bytes; check express.raw middleware order');
  }
  const result = await handleBachsWebhook(req.body, req.headers as Record<string, unknown>);
  res.status(200).json({ success: true, data: result });
}
