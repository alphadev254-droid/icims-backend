import { Router } from 'express';
import multer from 'multer';
import { simpleRateLimit } from '../middleware/simpleRateLimit';
import { downloadLinkedCertificate, downloadOwnCertificate, downloadStaffCertificate, getCertificateConfig, getOwnCertificate, listEventAttendanceDays, listIssuedCertificates, saveCertificateConfig, saveEventAttendanceDay } from '../controllers/eventCertificateController';
import { getEvents, getEvent, getEventSelect, createEvent, updateEvent, deleteEvent, bookTicket, getMyTickets, getEventTickets, createManualTicket, getManualTicketAffiliations, getUnallocatedTransactions, getTicketTransaction, markAttendance, downloadTicket, cancelTicket, getPublicEvent } from '../controllers/eventController';
import { authenticate, authorizeAnyPermission, authorizePermission } from '../middleware/auth';
import { requireFeature } from '../middleware/packageCheck';
import { asyncRoute } from '../middleware/asyncRoute';
import { getEventTicketCurrency } from '../controllers/eventController';
import { getProgram, saveProgram, deleteProgram, downloadProgram, searchProgramPeople, sendProgramAssignment } from '../controllers/programController';

const router = Router();

// Public route (no auth required)
router.get('/:id/public', getPublicEvent);
router.get('/certificates/claim/:token', simpleRateLimit({ keyPrefix: 'event_certificate_claim', windowMs: 60_000, max: 30 }), asyncRoute(downloadLinkedCertificate));

router.use(authenticate);
const certificateTemplateUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4_000_000, files: 1, fields: 1, fieldSize: 2048 } });
router.get('/:id/certificate-config', authorizePermission('event_certificates:manage'), asyncRoute(getCertificateConfig));
router.put('/:id/certificate-config', authorizePermission('event_certificates:manage'), certificateTemplateUpload.single('template'), asyncRoute(saveCertificateConfig));
router.get('/:id/attendance-days', authorizePermission('attendance:read'), asyncRoute(listEventAttendanceDays));
router.put('/:id/attendance-days', authorizePermission('attendance:update'), asyncRoute(saveEventAttendanceDay));
router.get('/:id/my-certificate', asyncRoute(getOwnCertificate));
router.get('/:id/my-certificate/:certificateId', asyncRoute(downloadOwnCertificate));
router.get('/:id/certificates', authorizePermission('attendance:read'), authorizePermission('event_certificates:download_any'), asyncRoute(listIssuedCertificates));
router.get('/:id/certificates/:certificateId', authorizePermission('attendance:read'), authorizePermission('event_certificates:download_any'), asyncRoute(downloadStaffCertificate));
router.get('/ticket-currency', authorizeAnyPermission(['events:create', 'events:update']), asyncRoute(getEventTicketCurrency));

// Specific routes first (before /:id)
router.get('/my-tickets', requireFeature('event_member_booking'), authorizePermission('tickets:read'), getMyTickets);
router.post('/book-ticket', requireFeature('event_member_booking'), asyncRoute(bookTicket));
router.get('/tickets/:ticketId/transaction', requireFeature('event_ticketing'), authorizePermission('tickets:read'), getTicketTransaction);
router.get('/tickets/:ticketId/download', requireFeature('event_ticketing'), authorizePermission('tickets:read'), asyncRoute(downloadTicket));
router.delete('/tickets/:ticketId', requireFeature('event_ticketing'), authorizePermission('tickets:create'), cancelTicket);
router.get('/select', authorizeAnyPermission([
  'events:read',
  'events:create',
  'events:update',
  'attendance:read',
  'attendance:create',
  'attendance:update',
  'tickets:read',
  'tickets:create',
  'transactions:read',
  'reports:read',
]), getEventSelect);

router.get('/:id/program', requireFeature('events_management'), authorizePermission('events:read'), authorizePermission('programs:read'), getProgram);
router.get('/:id/program/download', requireFeature('events_management'), authorizePermission('events:read'), authorizePermission('programs:read'), downloadProgram);
router.put('/:id/program', requireFeature('events_management'), authorizePermission('events:read'), authorizePermission('programs:manage'), saveProgram);
router.delete('/:id/program', requireFeature('events_management'), authorizePermission('events:read'), authorizePermission('programs:manage'), deleteProgram);
router.get('/:id/program/people', requireFeature('events_management'), authorizePermission('events:read'), authorizePermission('programs:read'), searchProgramPeople);
router.post('/:id/program/items/:itemId/email', requireFeature('events_management'), authorizePermission('events:read'), authorizePermission('programs:read'), authorizePermission('programs:send'), sendProgramAssignment);

// General CRUD routes
router.get('/',       requireFeature('events_management'), authorizePermission('events:read'),   getEvents);
router.get('/:id',    requireFeature('events_management'), authorizePermission('events:read'),   asyncRoute(getEvent));
router.post('/',      requireFeature('events_management'), authorizePermission('events:create'), asyncRoute(createEvent));
router.put('/:id',    requireFeature('events_management'), authorizePermission('events:update'), asyncRoute(updateEvent));
router.delete('/:id', requireFeature('events_management'), authorizePermission('events:delete'), deleteEvent);

// Event-specific ticket routes
router.post('/:id/manual-ticket', requireFeature('event_manual_payments'), authorizePermission('tickets:create'), asyncRoute(createManualTicket));
router.get('/:id/manual-ticket/affiliations', requireFeature('event_manual_payments'), authorizePermission('tickets:create'), asyncRoute(getManualTicketAffiliations));
router.get('/:id/unallocated-transactions', requireFeature('event_manual_payments'), authorizePermission('tickets:read'), asyncRoute(getUnallocatedTransactions));
router.get('/:id/tickets', requireFeature('event_reports'), authorizePermission('tickets:read'), asyncRoute(getEventTickets));
router.patch('/tickets/:ticketId/attendance', requireFeature('event_attendance'), authorizePermission('attendance:create'), asyncRoute(markAttendance));

export default router;
