import { Router } from 'express';
import { initiatePackageSubscription, initiatePublicInvoicePayment, verifyPayment } from '../controllers/paymentController';
import { initiateTicketPurchase } from '../controllers/ticketPaymentController';
import { initiateGuestTicketPurchase, getGuestTicketAffiliations, getGuestTicketFees, getTransactionByReference } from '../controllers/guestTicketController';
import { getGuestDonationFees } from '../controllers/givingController';
import { authenticate } from '../middleware/auth';
import { requireFeature } from '../middleware/packageCheck';
import { simpleRateLimit } from '../middleware/simpleRateLimit';
import { asyncRoute } from '../middleware/asyncRoute';

const router = Router();

router.post('/subscribe-package', authenticate, initiatePackageSubscription);
router.post('/invoice/:token/pay', initiatePublicInvoicePayment);
router.post('/purchase-ticket', authenticate, requireFeature('event_online_payments'), asyncRoute(initiateTicketPurchase));
router.post('/guest-ticket', simpleRateLimit({ keyPrefix: 'guest_ticket_checkout', windowMs: 60_000, max: 12 }), asyncRoute(initiateGuestTicketPurchase));
router.get('/guest-ticket/fees', asyncRoute(getGuestTicketFees));
router.get('/guest-ticket/:eventId/affiliations', simpleRateLimit({ keyPrefix: 'guest_ticket_affiliation', windowMs: 60_000, max: 60 }), asyncRoute(getGuestTicketAffiliations));
router.get('/guest-donation/fees', getGuestDonationFees);
router.get('/transaction/:reference', getTransactionByReference);
router.get('/verify', simpleRateLimit({ keyPrefix: 'paystack_verify', windowMs: 60_000, max: 30 }), verifyPayment);

export default router;
