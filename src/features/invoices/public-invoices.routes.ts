import { Router } from "express";
import * as controller from './invoices.controller';
import { publicInvoiceLimiter } from "../../common/middleware/rate-limit";

const router = Router();

router.get('/:token', publicInvoiceLimiter, controller.getPublic);

export default router;