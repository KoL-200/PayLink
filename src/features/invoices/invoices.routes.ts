import { Router } from 'express';
import { requireAuth } from '../../common/middleware/require-auth';
import * as controller from './invoices.controller';
import { validate } from '../../common/middleware/validate';
import { requireWorkspaceAccess } from '../../common/middleware/require-workspace-access';
import { resendInvoiceLimiter } from '../../common/middleware/rate-limit';
import { createInvoiceSchema, updateInvoiceSchema, listInvoicesQuerySchema, markAsPaidSchema } from './invoices.validation';

const router = Router({ mergeParams: true });
const manage = requireWorkspaceAccess(['OWNER', 'ADMIN'])

router.use(requireAuth);

router.post('/', manage, validate(createInvoiceSchema), controller.createInvoice);
router.get('/', requireWorkspaceAccess(), validate(listInvoicesQuerySchema, 'query'), controller.list);
router.get('/:invoiceId', requireWorkspaceAccess(), controller.get);
router.patch('/:invoiceId', manage, validate(updateInvoiceSchema), controller.update);
router.post('/:invoiceId/send', manage, controller.send);
router.post('/:invoiceId/resend-email', manage, resendInvoiceLimiter, controller.resendEmail);
router.post('/:invoiceId/start-payment', manage, controller.startPayment);
router.post('/:invoiceId/mark-as-paid', manage, validate(markAsPaidSchema), controller.markAsPaid);
router.post('/:invoiceId/cancel', manage, controller.cancel);
router.delete('/:invoiceId', manage, controller.remove);

export default router;
