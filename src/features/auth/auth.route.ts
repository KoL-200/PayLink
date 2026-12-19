import { Router } from "express";
import { validate } from '../../common/middleware/validate';
import * as controller from './auth.controller';
import { registerSchema, loginSchema, refreshSchema } from "./auth.validation";
import { registerLimiter, loginLimiter, refreshLimiter } from "../../common/middleware/rate-limit";

const router = Router();

router.post('/register', registerLimiter, validate(registerSchema), controller.register);
router.post('/login', loginLimiter, validate(loginSchema), controller.login);
router.post('/refresh', refreshLimiter, validate(refreshSchema), controller.refresh);
router.post('/logout', validate(refreshSchema), controller.logout);

export default router;