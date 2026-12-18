import { Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../lib/prisma';
import axios from 'axios';
import { getPaymentGatewayByChurch, getCurrency, getGatewayCountry } from '../utils/gatewayRouter';
import { calculatePaymentFees } from '../utils/feeCalculations';
import { queueEmail } from '../lib/emailQueue';
import { ticketPurchaseTemplate } from '../lib/emailTemplates';
import { generateTicketPDF } from '../lib/ticketPDF';
import { checkTicketStock, issueTickets, reserveTicketPayment, resolveTicketCategory, TicketSaleError, withEventInventory } from '../lib/eventTicketCategories';
import { hasFeature } from '../lib/packageChecker';
import { listTicketAffiliations, snapshotTicketAffiliation, ticketAffiliationSchema, type TicketAffiliation } from '../lib/eventTicketAffiliation';

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY!;
const PAYSTACK_BASE_URL = process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co';
const BACKEND_URL = process.env.BACKEND_URL!;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:8080';

const guestTicketSchema = z.object({
  eventId: z.string().min(1, 'Event ID required'),
  guestName: z.string().trim().min(1, 'Full name required').max(120).regex(/^[^\x00-\x1F\x7F]*$/),
  guestEmail: z.string().trim().max(191).email('Valid email required'),
  guestPhone: z.string().trim().max(40).regex(/^[+\d ().-]*$/).optional(),
  guestGender: z.enum(['male', 'female', 'other'], { required_error: 'Select your gender.' }),
  categoryId: z.string().min(1).max(191).optional(),
  affiliation: ticketAffiliationSchema,
  quantity: z.number().int().positive().max(50).default(1),
});

async function eventOwnerHasFeature(eventId: string, featureName: string): Promise<boolean> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { church: { select: { ministryAdminId: true } } },
  });
  const ministryAdminId = event?.church?.ministryAdminId;
  return ministryAdminId ? hasFeature(ministryAdminId, featureName) : false;
}

function featureUnavailableMessage(featureName: string) {
  return `This event feature is not available in the current package. Please enable ${featureName.replace(/_/g, ' ')}.`;
}

function eventChurchIds(event: { churchId: string; linkedChurches?: Array<{ churchId: string }> }): string[] {
  const ids = event.linkedChurches?.map(link => link.churchId) ?? [];
  return [...new Set(ids.length > 0 ? ids : [event.churchId])];
}

export async function getGuestTicketAffiliations(req: Request, res: Response): Promise<void> {
  const { eventId } = z.object({ eventId: z.string().min(1).max(191) }).parse(req.params);
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { churchId: true, requiresTicket: true, allowPublicTicketing: true, publicationStatus: true,
      church: { select: { ministryAdminId: true } }, linkedChurches: { select: { churchId: true } } },
  });
  if (!event || event.publicationStatus !== 'published' || !event.requiresTicket || !event.allowPublicTicketing ||
      !(await eventOwnerHasFeature(eventId, 'event_public_links')) || !(await eventOwnerHasFeature(eventId, 'event_guest_booking'))) {
    throw new TicketSaleError(404, 'Public ticket booking is unavailable.');
  }
  const data = await listTicketAffiliations(event.church.ministryAdminId, eventChurchIds(event));
  res.json({ success: true, data });
}

function resolveTicketChurchId(event: { churchId: string; linkedChurches?: Array<{ churchId: string }> }, requestedChurchId?: string | null) {
  const ids = eventChurchIds(event);
  if (requestedChurchId) {
    return ids.includes(requestedChurchId)
      ? { churchId: requestedChurchId }
      : { error: 'This event is not available for the selected church' };
  }
  return { churchId: event.churchId };
}


export async function getTransactionByReference(req: Request, res: Response): Promise<void> {
  const { reference } = req.params;

  const tx = await prisma.transaction.findFirst({
    where: { reference: String(reference) },
    select: {
      type: true,
      isGuest: true,
      guestName: true,
      guestEmail: true,
      baseAmount: true,
      currency: true,
      reference: true,
      eventId: true,
      status: true,
      paidAt: true,
      tickets: {
        select: { ticketNumber: true },
      },
    },
  });

  if (!tx) {
    res.status(404).json({ success: false, message: 'Transaction not found' });
    return;
  }

  // Fetch event title separately
  let eventTitle: string | null = null;
  if (tx.eventId) {
    const event = await prisma.event.findUnique({
      where: { id: tx.eventId },
      select: { title: true },
    });
    eventTitle = event?.title || null;
  }

  // Fetch campaign name for donation type
  let campaignName: string | null = null;
  if (tx.type === 'donation') {
    const donation = await prisma.donationTransaction.findFirst({
      where: { reference: String(reference) },
      select: { campaignId: true, guestName: true },
    });
    if (donation?.campaignId) {
      const campaign = await prisma.givingCampaign.findUnique({
        where: { id: donation.campaignId },
        select: { name: true },
      });
      campaignName = campaign?.name || null;
    }
  }

  res.json({
    success: true,
    data: {
      type: tx.type,
      isGuest: tx.isGuest,
      guestName: tx.guestName,
      guestEmail: tx.guestEmail,
      baseAmount: tx.baseAmount,
      currency: tx.currency,
      reference: tx.reference,
      status: tx.status,
      paidAt: tx.paidAt,
      eventTitle,
      campaignName,
      tickets: (tx.tickets ?? []).map((t: { ticketNumber: string }) => t.ticketNumber),
    },
  });
}

export async function getGuestTicketFees(req: Request, res: Response): Promise<void> {
  const query = z.object({
    eventId: z.string().min(1).max(191),
    churchId: z.string().min(1).max(191).optional(),
    categoryId: z.string().min(1).max(191).optional(),
    quantity: z.coerce.number().int().min(1).max(50).default(1),
  }).safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ success: false, message: 'Select a valid event, category and quantity.' });
    return;
  }
  const { eventId, churchId, categoryId, quantity } = query.data;

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: { linkedChurches: { select: { churchId: true } } },
  });
  if (!event) {
    res.status(404).json({ success: false, message: 'Event not found' });
    return;
  }
  if (!event.allowPublicTicketing || !(await eventOwnerHasFeature(event.id, 'event_online_payments'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_online_payments') });
    return;
  }
  const { snapshot } = await resolveTicketCategory(prisma, eventId, categoryId);
  if (snapshot.unitPriceMinor === 0) {
    res.status(400).json({ success: false, message: 'Event has no ticket price' });
    return;
  }

  const resolved = resolveTicketChurchId(event, churchId);
  if (resolved.error || !resolved.churchId) {
    res.status(400).json({ success: false, message: resolved.error || 'Invalid event church' });
    return;
  }

  const gateway = await getPaymentGatewayByChurch(resolved.churchId);
  const currency = getCurrency(gateway);
  const gatewayCountry = getGatewayCountry(gateway);
  if (event.currency && currency !== snapshot.ticketCurrency) throw new TicketSaleError(400, 'The selected payment method does not support this ticket currency.');
  const fees = calculatePaymentFees(snapshot.unitPriceMinor * quantity / 100, gatewayCountry);

  res.json({
    success: true,
    data: {
      currency,
      baseAmount: fees.baseAmount,
      convenienceFee: fees.convenienceFee,
      systemFeeAmount: fees.systemFeeAmount,
      transactionCost: fees.totalAmount - fees.baseAmount,
      totalAmount: fees.totalAmount,
    },
  });
}

export async function initiateGuestTicketPurchase(req: Request, res: Response): Promise<void> {
  const traceId = `GUEST-TKT-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  console.log(`[${traceId}] ========== GUEST TICKET PURCHASE ==========`);

  const parsed = guestTicketSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: parsed.error.errors[0].message });
    return;
  }

  const { eventId, guestName, guestEmail, guestPhone, guestGender, quantity, categoryId, affiliation } = parsed.data;

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: {
      church: true,
      linkedChurches: { select: { churchId: true, church: { select: { id: true, name: true } } } },
    },
  });

  if (!event) {
    res.status(404).json({ success: false, message: 'Event not found' });
    return;
  }
  if (!(await eventOwnerHasFeature(event.id, 'event_public_links'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_public_links') });
    return;
  }
  if (!(await eventOwnerHasFeature(event.id, 'event_guest_booking'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_guest_booking') });
    return;
  }
  if (!(await eventOwnerHasFeature(event.id, 'event_ticketing'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_ticketing') });
    return;
  }
  if (!event.requiresTicket) {
    res.status(400).json({ success: false, message: 'Event does not require tickets' });
    return;
  }
  if (!event.allowPublicTicketing) {
    res.status(403).json({ success: false, message: 'Public ticket purchasing is not enabled for this event' });
    return;
  }
  if (event.status === 'completed' || event.status === 'cancelled') {
    res.status(400).json({ success: false, message: 'Event is no longer available' });
    return;
  }
  if (event.ticketSalesCutoff && new Date(event.ticketSalesCutoff) < new Date()) {
    res.status(400).json({ success: false, message: 'Ticket sales have ended' });
    return;
  }
  // ── Free event: create ticket directly, no payment gateway ──────────────────
  const attendeeAffiliation = await snapshotTicketAffiliation(affiliation, event.church.ministryAdminId, eventChurchIds(event));
  const resolved = resolveTicketChurchId(event);
  if (resolved.error || !resolved.churchId) {
    res.status(400).json({ success: false, message: resolved.error || 'Invalid event church' });
    return;
  }
  const selectedChurch = event.linkedChurches.find(link => link.churchId === resolved.churchId)?.church || event.church;

  const { snapshot } = await resolveTicketCategory(prisma, eventId, categoryId);
  if (snapshot.unitPriceMinor === 0) {
    await handleFreeGuestTicket({ event, categoryId, selectedChurch, guestName, guestEmail, guestPhone: guestPhone || null, guestGender, attendeeAffiliation, quantity, traceId, res });
    return;
  }

  if (!(await eventOwnerHasFeature(event.id, 'event_online_payments'))) {
    res.status(403).json({ success: false, message: featureUnavailableMessage('event_online_payments') });
    return;
  }

  const gateway = await getPaymentGatewayByChurch(resolved.churchId);
  const currency = getCurrency(gateway);
  const gatewayCountry = getGatewayCountry(gateway);
  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + 30);

  const pendingTx = await reserveTicketPayment(eventId, categoryId, quantity, choice => {
    const fees = calculatePaymentFees(choice.unitPriceMinor * quantity / 100, gatewayCountry);
    return {
      amount: fees.totalAmount,
      currency,
      userId: null,
      churchId: resolved.churchId,
      eventId,
      type: 'event_ticket',
      expiresAt,
      metadata: JSON.stringify({
        traceId,
        eventId,
        churchId: resolved.churchId,
        churchName: selectedChurch?.name,
        eventTitle: event.title,
        quantity,
        ticketSnapshot: choice,
        attendeeAffiliation,
        baseAmount: fees.baseAmount,
        convenienceFee: fees.convenienceFee,
        systemFeeAmount: fees.systemFeeAmount,
        ceilRoundingAmount: fees.ceilRoundingAmount,
        totalAmount: fees.totalAmount,
        gateway,
        gatewayCountry,
        isGuest: true,
        guestName,
        guestEmail,
        guestPhone: guestPhone || null,
        guestGender,
      }),
    };
  });
  const fees = JSON.parse(pendingTx.metadata!);

  console.log(`[${traceId}] PendingTransaction created: ${pendingTx.id}`);

  if (gateway === 'paychangu') {
    await initiatePaychanguGuestPayment(pendingTx, event, fees, guestEmail, guestName, resolved.churchId, traceId, res);
  } else {
    await initiatePaystackGuestPayment(pendingTx, event, fees, guestEmail, resolved.churchId, traceId, res);
  }
}

async function handleFreeGuestTicket({
  event, categoryId, selectedChurch, guestName, guestEmail, guestPhone, guestGender, attendeeAffiliation, quantity, traceId, res,
}: {
  event: any;
  categoryId?: string;
  selectedChurch: { id?: string; name: string } | null;
  guestName: string;
  guestEmail: string;
  guestPhone: string | null;
  guestGender: 'male' | 'female' | 'other';
  attendeeAffiliation: TicketAffiliation;
  quantity: number;
  traceId: string;
  res: Response;
}): Promise<void> {
  const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:8080';
  const ticketNumbers: string[] = [];

  const tickets = await withEventInventory(event.id, async db => {
    const { event: currentEvent, snapshot, capacity } = await resolveTicketCategory(db, event.id, categoryId);
    if (!currentEvent.allowPublicTicketing || snapshot.unitPriceMinor > 0) throw new TicketSaleError(409, 'This selection is no longer available as a free ticket.');
    const existing = await db.eventTicket.findFirst({
      where: { eventId: event.id, categoryId: snapshot.categoryId, guestEmail, isGuest: true, status: { not: 'cancelled' } },
    });
    if (existing) throw new TicketSaleError(409, 'A ticket in this category already exists for this email.');
    await checkTicketStock(db, event.id, currentEvent.totalTickets, snapshot.categoryId, capacity, quantity);
    return issueTickets(db, currentEvent, snapshot, quantity, {
      churchId: selectedChurch?.id || event.churchId,
      userId: null,
      transactionId: null,
      status: 'confirmed',
      isGuest: true,
      guestName,
      guestEmail,
      guestPhone,
      guestGender,
      ...attendeeAffiliation,
    });
  });
  for (const ticket of tickets) {
    const ticketNumber = ticket.ticketNumber;

    ticketNumbers.push(ticketNumber);

    const eventDateStr = new Date(event.date).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const eventEndDateStr = new Date(event.endDate || event.date).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

    const ticketPDF = await generateTicketPDF({
      ticketNumber,
      categoryName: ticket.categoryName,
      eventTitle: event.title,
      eventDate: eventDateStr,
      eventEndDate: eventEndDateStr,
      eventLocation: event.location,
      attendeeName: guestName,
      churchName: selectedChurch?.name || event.church.name,
      amount: 0,
      currency: 'FREE',
    });

    const viewUrl = `${FRONTEND_URL}/payment/callback?status=success&type=event_ticket&isGuest=true&isFree=true&reference=${ticketNumber}&guestEmail=${encodeURIComponent(guestEmail)}&guestName=${encodeURIComponent(guestName)}&eventId=${event.id}`;

    queueEmail(
      guestEmail,
      `Free Ticket - ${event.title}`,
      ticketPurchaseTemplate({
        categoryName: ticket.categoryName,
        firstName: guestName.split(' ')[0],
        eventTitle: event.title,
        ticketNumber,
        amount: 0,
        currency: 'FREE',
        eventDate: eventDateStr,
        eventEndDate: eventEndDateStr,
        eventLocation: event.location,
        churchName: selectedChurch?.name || event.church.name,
        viewUrl,
      }),
      [{ filename: `ticket-${ticketNumber}.pdf`, content: ticketPDF }]
    );
  }

  console.log(`[${traceId}] Free guest ticket(s) created: ${ticketNumbers.join(', ')}`);

  res.json({
    success: true,
    data: {
      isFree: true,
      ticketNumbers,
      eventTitle: event.title,
      guestEmail,
    },
  });
}

async function initiatePaystackGuestPayment(
  pendingTx: any,
  event: any,
  fees: any,
  guestEmail: string,
  churchId: string,
  traceId: string,
  res: Response
): Promise<void> {
  try {
    const { attendeeAffiliation: _attendeeAffiliation, ...metadata } = JSON.parse(pendingTx.metadata);
    const amountInKobo = Math.round(fees.totalAmount * 100);

    const subaccount = await prisma.subaccount.findUnique({ where: { churchId } });

    const paystackPayload: any = {
      email: guestEmail,
      amount: amountInKobo,
      currency: 'KES',
      reference: pendingTx.reference,
      callback_url: `${BACKEND_URL}/api/payments/verify`,
      metadata: {
        ...metadata,
        type: 'event_ticket',
        pendingTxId: pendingTx.id,
        isGuest: true,
        subaccountCode: subaccount?.subaccountCode,
        subaccountName: subaccount?.businessName,
      },
      ...(subaccount && {
        subaccount: subaccount.subaccountCode,
        transaction_charge: Math.round((fees.totalAmount - fees.baseAmount) * 100),
        bearer: 'account',
      }),
    };

    const response = await axios.post(
      `${PAYSTACK_BASE_URL}/transaction/initialize`,
      paystackPayload,
      { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' } }
    );

    await prisma.pendingTransaction.update({
      where: { id: pendingTx.id },
      data: { reference: response.data.data.reference },
    });

    console.log(`[${traceId}] Paystack guest payment initialized`);
    res.json({
      success: true,
      data: {
        authorization_url: response.data.data.authorization_url,
        reference: response.data.data.reference,
        baseAmount: fees.baseAmount,
        convenienceFee: fees.convenienceFee,
        systemFeeAmount: fees.systemFeeAmount,
        totalAmount: fees.totalAmount,
        currency: pendingTx.currency,
      },
    });
  } catch (error: any) {
    if (error.response?.status >= 400 && error.response?.status < 500) {
      await prisma.pendingTransaction.deleteMany({ where: { id: pendingTx.id } }).catch(() => {});
    }
    console.error(`[${traceId}] Paystack error:`, error.message);
    res.status(500).json({ success: false, message: error.response?.data?.message || 'Failed to initialize payment' });
  }
}

async function initiatePaychanguGuestPayment(
  pendingTx: any,
  event: any,
  fees: any,
  guestEmail: string,
  guestName: string,
  churchId: string,
  traceId: string,
  res: Response
): Promise<void> {
  const PAYCHANGU_SECRET_KEY = process.env.PAYCHANGU_SECRET_KEY!;
  const tx_ref = pendingTx.reference;

  try {
    const paychanguPayload = {
      amount: fees.totalAmount,
      currency: 'MWK',
      email: guestEmail,
      first_name: guestName.split(' ')[0],
      last_name: guestName.split(' ').slice(1).join(' ') || guestName.split(' ')[0],
      tx_ref,
      callback_url: `${BACKEND_URL}/api/webhooks/paychangu/callback`,
      return_url: `${FRONTEND_URL}/events/${event.id}?churchId=${encodeURIComponent(churchId)}&status=cancelled`,
      customization: {
        title: `Ticket: ${event.title}`,
        description: 'Event ticket purchase',
      },
    };

    const response = await axios.post('https://api.paychangu.com/payment', paychanguPayload, {
      headers: { Authorization: `Bearer ${PAYCHANGU_SECRET_KEY}`, 'Content-Type': 'application/json' },
    });

    await prisma.pendingTransaction.update({
      where: { id: pendingTx.id },
      data: {
        reference: tx_ref,
        metadata: JSON.stringify({
          ...(pendingTx.metadata ? JSON.parse(pendingTx.metadata) : {}),
          gatewayPayload: paychanguPayload,
        }),
      },
    });

    console.log(`[${traceId}] Paychangu guest payment initialized`);
    res.json({
      success: true,
      data: {
        authorization_url: response.data.data?.checkout_url,
        reference: tx_ref,
        baseAmount: fees.baseAmount,
        convenienceFee: fees.convenienceFee,
        systemFeeAmount: fees.systemFeeAmount,
        totalAmount: fees.totalAmount,
        currency: pendingTx.currency,
      },
    });
  } catch (error: any) {
    if (error.response?.status >= 400 && error.response?.status < 500) {
      await prisma.pendingTransaction.deleteMany({ where: { id: pendingTx.id } }).catch(() => {});
    }
    console.error(`[${traceId}] Paychangu error:`, error.message);
    res.status(500).json({ success: false, message: error.response?.data?.message || 'Failed to initialize payment' });
  }
}
