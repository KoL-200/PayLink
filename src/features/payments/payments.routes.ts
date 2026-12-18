import { Router } from 'express';
import express from 'express';
import * as controller from './payments.controller';

export const bachsWebhookRouter = Router();
bachsWebhookRouter.post(
  '/bachs',
  express.raw({ type: 'application/json' }),
  controller.bachsWebhook
);
