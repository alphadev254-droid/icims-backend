// Ticket PDF generation using Puppeteer
// Install: npm install puppeteer

import puppeteer, { type Browser } from 'puppeteer';
import { toDataURL } from 'qrcode';

let browserPromise: Promise<Browser> | null = null;
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);

async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
  }

  try {
    const browser = await browserPromise;
    if (!browser.isConnected()) {
      browserPromise = null;
      return getBrowser();
    }
    return browser;
  } catch (error) {
    browserPromise = null;
    throw error;
  }
}

export async function generateTicketPDF(ticketData: {
  ticketNumber: string;
  categoryName?: string | null;
  eventTitle: string;
  eventDate: string;
  eventEndDate: string;
  eventLocation: string;
  attendeeName: string;
  churchName: string;
  amount: number;
  currency: string;
}): Promise<Buffer> {
  // The event attendance scanner accepts this payload and validates the ticket server-side.
  const qrImage = await toDataURL(`event-ticket:${encodeURIComponent(ticketData.ticketNumber)}`, {
    errorCorrectionLevel: 'M',
    margin: 4,
    width: 360,
  });
  const html = `
<!DOCTYPE html>
<html>
<head>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: Arial, sans-serif; padding: 40px; background: #f5f5f5; }
    .ticket { background: white; max-width: 600px; margin: 0 auto; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
    .header { background: linear-gradient(135deg, #1e3a8a 0%, #3b82f6 100%); color: white; padding: 30px; text-align: center; border-bottom: 4px solid #d4a574; }
    .header h1 { font-size: 28px; margin-bottom: 8px; }
    .header p { font-size: 16px; opacity: 0.9; }
    .content { padding: 24px 40px; }
    .ticket-number { background: #f3f4f6; padding: 20px; border-radius: 8px; text-align: center; margin: 20px 0; border: 2px dashed #d4a574; }
    .ticket-number h2 { color: #1e3a8a; font-size: 32px; letter-spacing: 2px; }
    .ticket-number p { color: #6b7280; font-size: 14px; margin-top: 8px; }
    .details { margin: 30px 0; }
    .detail-row { display: flex; justify-content: space-between; padding: 12px 0; border-bottom: 1px solid #e5e7eb; }
    .detail-label { color: #6b7280; font-weight: 600; }
    .detail-value { color: #111827; font-weight: 500; }
    .ticket-qr { text-align: center; padding: 12px; background: #f9fafb; border-radius: 8px; margin: 16px 0; break-inside: avoid; }
    .ticket-qr img { display: block; width: 144px; height: 144px; margin: 0 auto 8px; }
    .ticket-qr p { color: #374151; font-size: 14px; }
    .footer { background: #f9fafb; padding: 20px; text-align: center; color: #6b7280; font-size: 12px; border-top: 1px solid #e5e7eb; }
  </style>
</head>
<body>
  <div class="ticket">
    <div class="header">
      <h1>${escapeHtml(ticketData.churchName)}</h1>
      <p>Event Ticket</p>
    </div>
    <div class="content">
      <h2 style="color: #111827; margin-bottom: 20px; text-align: center;">${escapeHtml(ticketData.eventTitle)}</h2>
      
      <div class="ticket-number">
        <h2>${escapeHtml(ticketData.ticketNumber)}</h2>
        <p>Ticket Number</p>
        <p><strong>${escapeHtml(ticketData.categoryName || 'Standard')}</strong></p>
      </div>
      
      <div class="details">
        <div class="detail-row">
          <span class="detail-label">Attendee</span>
          <span class="detail-value">${escapeHtml(ticketData.attendeeName)}</span>
        </div>
        <div class="detail-row">
          <span class="detail-label">Event Date</span>
          <span class="detail-value">${escapeHtml(ticketData.eventDate)} - ${escapeHtml(ticketData.eventEndDate)}</span>
        </div>
        <div class="detail-row">
          <span class="detail-label">Location</span>
          <span class="detail-value">${escapeHtml(ticketData.eventLocation)}</span>
        </div>
        <div class="detail-row">
          <span class="detail-label">Amount Paid</span>
          <span class="detail-value">${escapeHtml(ticketData.currency)} ${ticketData.amount.toLocaleString()}</span>
        </div>
      </div>
      
      <div class="ticket-qr">
        <img src="${qrImage}" alt="Event ticket QR code" />
        <p>Show this QR code at the entrance for check-in.</p>
      </div>
    </div>
    <div class="footer">
      <p>This is your official event ticket</p>
      <p>&copy; ${new Date().getFullYear()} ${escapeHtml(ticketData.churchName)}</p>
    </div>
  </div>
</body>
</html>
  `;

  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: 'load' });
    const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
    return Buffer.from(pdfBuffer);
  } finally {
    await page.close().catch(() => undefined);
  }
}
