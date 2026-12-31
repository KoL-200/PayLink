import { Request, Response } from 'express';
import { getParam } from '../../common/utils/params';
import * as service from './invoices.service';
import type { ListInvoicesQuery } from './invoices.validation';

export async function createInvoice(req: Request, res: Response) {
    const data = await service.createInvoice(req.workspace!.id, req.body);
    res.status(201).json({ success: true, data });
}

export async function list(req: Request, res: Response) {
    const query = res.locals.query as ListInvoicesQuery;
    const { items, meta } = await service.listInvoices(req.workspace!.id, query);
    res.json({ success: true, data: items, meta });
}

export async function get(req: Request, res: Response) {
    const data = await service.findInvoice(req.workspace!.id, getParam(req, 'invoiceId'));
    res.json({ success: true, data });
}

export async function update(req: Request, res: Response) {
    const data = await service.updateInvoice(req.workspace!.id, getParam(req, 'invoiceId'), req.body);
    res.json({ success: true, data });
}

export async function send(req: Request, res: Response) {
    const data = await service.sendInvoice(req.workspace!.id, getParam(req, 'invoiceId'));
    res.json({ success: true, data });
}

export async function resendEmail(req: Request, res: Response) {
    const data = await service.resendInvoiceEmail(req.workspace!.id, getParam(req, 'invoiceId'));
    res.json({ success: true, data });
}

export async function startPayment(req: Request, res: Response) {
    const data = await service.startProviderPayment(req.workspace!.id, getParam(req, 'invoiceId'), req.user?.id);
    res.json({ success: true, data });
}

export async function markAsPaid(req: Request, res: Response) {
    const data = await service.markAsPaid(req.workspace!.id, getParam(req, 'invoiceId'), req.body, req.user?.id);
    res.json({ success: true, data });
}

export async function cancel(req: Request, res: Response) {
    const data = await service.cancelInvoice(req.workspace!.id, getParam(req, 'invoiceId'), req.user?.id);
    res.json({ success: true, data });
}

export async function remove(req: Request, res: Response) {
    const data = await service.deleteInvoice(req.workspace!.id, getParam(req, 'invoiceId'));
    res.json({ success: true, data });
}

export async function getPublic(req: Request, res: Response) {
    const data = await service.getPublicInvoice(getParam(req, 'token'));
    res
        .set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' })
        .json({ success: true, data });
}
