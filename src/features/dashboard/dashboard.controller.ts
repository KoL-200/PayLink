import { Request, Response } from 'express';
import * as service from './dashboard.service';
import type { ReportsQuery } from './dashboard.validation';

export async function dashboard(req: Request, res: Response) {
    const data = await service.getDashboard(req.workspace!.id);
    res.json({ success: true, data });
}

export async function reports(req: Request, res: Response) {
    const query = res.locals.query as ReportsQuery;
    const data = await service.getReport(req.workspace!.id, query);
    res.json({ success: true, data });
}