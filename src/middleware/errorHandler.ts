import { Request, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { displayName, logger, maskEmail } from '../utils/logger';
import { TicketSaleError } from '../lib/eventTicketCategories';

export function errorHandler(err: Error, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof TicketSaleError) {
    res.status(err.status).json({ success: false, message: err.message });
    return;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' &&
      String(err.meta?.target).includes('evt_cat_event_name_uq')) {
    res.status(409).json({ success: false, message: 'Each ticket category must have a unique name.' });
    return;
  }
  logger.error('unhandled_error', {
    requestId: _req.requestId,
    method: _req.method,
    path: _req.path,
    originalUrl: _req.originalUrl,
    userId: _req.user?.userId,
    userName: _req.user?.userName || displayName(_req.user?.firstName, _req.user?.lastName),
    firstName: _req.user?.firstName,
    lastName: _req.user?.lastName,
    email: maskEmail(_req.user?.email),
    role: _req.user?.role,
    churchId: _req.user?.churchId,
    errorName: err.name,
    errorMessage: err.message,
    errorStack: err.stack,
  });
  res.status(500).json({ success: false, message: 'Internal server error' });
}
