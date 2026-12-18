import { Router } from "express";
import * as controller from './invoices.controller';

const router = Router();

router.get('/:token', controller.getPublic);

export default router;