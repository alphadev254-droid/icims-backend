import { Router } from 'express';
import {
  getAttendance,
  getAttendanceById,
  createAttendance,
  startQrAttendance,
  updateAttendance,
  deleteAttendance,
  getAttendanceVisitors,
  addAttendanceVisitor,
  deleteAttendanceVisitor,
  getServiceVisitorsReport,
  getAttendanceParticipants,
  searchAttendanceMembers,
  addManualAttendanceMembers,
  addManualAttendanceVisitor,
  updateAttendanceQrSettings,
  activateAttendanceQr,
  closeAttendanceQr,
  regenerateAttendanceQr,
  getQrCheckInSession,
  checkInMemberByQr,
  checkInGuestByQr,
  scanMemberAttendanceQr,
  scanEventTicketAttendance,
  scanVisitorAttendance,
} from '../controllers/attendanceController';
import { authenticate, authenticateOptional, authorizePermission } from '../middleware/auth';
import { requireFeature } from '../middleware/packageCheck';
import { asyncRoute } from '../middleware/asyncRoute';

const router = Router();

router.get('/check-in/:token', getQrCheckInSession);
router.post('/check-in/:token/member', authenticateOptional, asyncRoute(checkInMemberByQr));
router.post('/check-in/:token/guest', asyncRoute(checkInGuestByQr));

router.use(authenticate);

router.get('/',       authorizePermission('attendance:read'),   asyncRoute(getAttendance));
router.post('/',      authorizePermission('attendance:create'), asyncRoute(createAttendance));
router.post('/start-qr', authorizePermission('attendance:create'), asyncRoute(startQrAttendance));
router.get('/visitors',                    authorizePermission('attendance:read'),   getServiceVisitorsReport);
router.get('/:id/visitors',                authorizePermission('attendance:read'),   getAttendanceVisitors);
router.post('/:id/visitors',               authorizePermission('attendance:update'), addAttendanceVisitor);
router.delete('/:id/visitors/:visitorId',  authorizePermission('attendance:update'), deleteAttendanceVisitor);
router.get('/:id/participants',            authorizePermission('attendance:read'),   getAttendanceParticipants);
router.get('/:id/member-search',           authorizePermission('attendance:update'), searchAttendanceMembers);
router.post('/:id/manual-members',         authorizePermission('attendance:update'), asyncRoute(addManualAttendanceMembers));
router.post('/:id/manual-visitor',         authorizePermission('attendance:update'), asyncRoute(addManualAttendanceVisitor));
router.put('/:id/qr',                      authorizePermission('attendance:update'), updateAttendanceQrSettings);
router.post('/:id/qr/activate',            authorizePermission('attendance:update'), activateAttendanceQr);
router.post('/:id/qr/close',               authorizePermission('attendance:update'), closeAttendanceQr);
router.post('/:id/qr/regenerate',          authorizePermission('attendance:update'), regenerateAttendanceQr);
router.post('/:id/scan-member',            authorizePermission('attendance:update'), asyncRoute(scanMemberAttendanceQr));
router.post('/:id/scan-ticket',            requireFeature('event_ticket_scanning'), authorizePermission('attendance:update'), asyncRoute(scanEventTicketAttendance));
router.post('/:id/scan-visitor',           authorizePermission('attendance:update'), asyncRoute(scanVisitorAttendance));
router.get('/:id',                         authorizePermission('attendance:read'),   getAttendanceById);
router.put('/:id',                         authorizePermission('attendance:update'), updateAttendance);
router.delete('/:id',                      authorizePermission('attendance:update'), deleteAttendance);

export default router;
