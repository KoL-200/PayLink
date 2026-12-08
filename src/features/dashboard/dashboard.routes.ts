import { Router } from 'express';
import { requireAuth } from '../../common/middleware/require-auth';
import { requireWorkspaceAccess } from '../../common/middleware/require-workspace-access';
import { validate } from '../../common/middleware/validate';
import * as controller from './dashboard.controller';
import { reportsQuerySchema } from './dashboard.validation';

const router = Router({ mergeParams: true });

// Auth is applied per route, not with router.use(), because this router is
// mounted at /workspaces/:id and a router-wide guard would also catch
// requests meant for other routers.
router.get('/dashboard', requireAuth, requireWorkspaceAccess(), controller.dashboard);
router.get('/reports', requireAuth, requireWorkspaceAccess(), validate(reportsQuerySchema, 'query'));

export default router;