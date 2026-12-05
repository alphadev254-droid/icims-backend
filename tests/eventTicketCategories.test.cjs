const test = require('node:test');
const assert = require('node:assert/strict');
const { ticketAffiliationSchema, snapshotTicketAffiliation } = require('../dist/lib/eventTicketAffiliation');
const {
  checkTicketStock, hasEventEnded, resolveTicketCategory, ticketCategoriesInput, verifyPaychanguTicketAmount,
} = require('../dist/lib/eventTicketCategories');

const category = { id: 'vip', name: 'VIP Balcony', priceMinor: 250000, capacity: 4, archivedAt: null };
const event = {
  id: 'event-a', requiresTicket: true, publicationStatus: 'published',
  status: 'upcoming', isFree: false, ticketPrice: 100, currency: 'KES',
  endDate: new Date('2099-12-05T00:00:00Z'), endTime: '15:00',
  recordType: 'direct', church: { timezone: 'Africa/Nairobi', ministryAdmin: null },
};

test('checkout ends at the event’s local end time even when marked upcoming', async () => {
  const endDate = new Date('2026-12-05T00:00:00Z');
  assert.equal(hasEventEnded({ ...event, endDate }, new Date('2026-12-05T11:59:59Z')), false);
  assert.equal(hasEventEnded({ ...event, endDate }, new Date('2026-12-05T12:00:00Z')), true);
  const db = { event: { findUnique: async () => ({ ...event, endDate: new Date('2000-01-01'), ticketCategories: [] }) } };
  await assert.rejects(resolveTicketCategory(db, event.id, undefined), { status: 409 });
});

test('custom category names are trimmed and duplicate names are rejected', () => {
  const input = { name: ' VIP Balcony ', priceMinor: 10000, capacity: 4 };
  assert.equal(ticketCategoriesInput.parse([input])[0].name, 'VIP Balcony');
  assert.equal(ticketCategoriesInput.safeParse([input, { ...input, name: 'vip  balcony' }]).success, false);
  assert.equal(ticketCategoriesInput.safeParse([{ ...input, capacity: -1 }]).success, false);
  assert.equal(ticketCategoriesInput.safeParse([{ ...input, priceMinor: 12.5 }]).success, false);
});

test('legacy events retain Standard and a configured event requires an active category on that event', async () => {
  const dbFor = ticketCategories => ({ event: { findUnique: async () => ({ ...event, ticketCategories }) } });
  assert.deepEqual((await resolveTicketCategory(dbFor([]), event.id, undefined)).snapshot,
    { categoryId: null, categoryName: 'Standard', unitPriceMinor: 10000, ticketCurrency: 'KES' });
  assert.equal((await resolveTicketCategory(dbFor([category]), event.id, 'vip')).snapshot.unitPriceMinor, 250000);
  await assert.rejects(resolveTicketCategory(dbFor([category]), event.id, undefined), { status: 400 });
  await assert.rejects(resolveTicketCategory(dbFor([category]), event.id, 'another-event-category'), { status: 400 });
  await assert.rejects(resolveTicketCategory(dbFor([{ ...category, archivedAt: new Date() }]), event.id, category.id), { status: 400 });
});

test('capacity accounts for active holds and can exclude the order being finalized', async () => {
  const db = {
    eventTicket: { count: async ({ where }) => where.categoryId ? 1 : 3 },
    pendingTransaction: { aggregate: async ({ where }) => {
      assert.equal(where.status, 'pending');
      assert.ok(where.expiresAt.gt instanceof Date);
      return { _sum: { ticketQuantity: where.id?.not === 'order-a' ? 0 : 2 } };
    } },
  };
  await assert.rejects(checkTicketStock(db, event.id, 8, category.id, 4, 2), { status: 409 });
  await checkTicketStock(db, event.id, 8, category.id, 4, 2, 'order-a');
  await assert.rejects(checkTicketStock(db, event.id, 4, category.id, 20, 2, 'order-a'), { status: 409 });
});

test('ticket reconciliation rejects provider totals or currencies that differ from the order', () => {
  const pending = { amount: 1200, currency: 'MWK' };
  assert.doesNotThrow(() => verifyPaychanguTicketAmount({ amount: '1200.00', currency: 'MWK' }, pending));
  assert.throws(() => verifyPaychanguTicketAmount({ amount: 120, currency: 'MWK' }, pending), { status: 400 });
  assert.throws(() => verifyPaychanguTicketAmount({ amount: 1200, currency: 'KES' }, pending), { status: 400 });
});

test('guest affiliation records outside church text or an explicit no-church choice', async () => {
  assert.equal(ticketAffiliationSchema.safeParse({ type: 'guest' }).success, false);
  assert.equal(ticketAffiliationSchema.safeParse({ type: 'guest', churchName: 'Church\nName' }).success, false);
  const input = ticketAffiliationSchema.parse({ type: 'guest', churchName: ' Hope Church ' });
  assert.deepEqual(await snapshotTicketAffiliation(input, 'ministry-a', ['church-a']), {
    attendeeAffiliation: 'guest', attendeeChurchId: null, attendeeChurchName: 'Hope Church',
  });
  assert.equal((await snapshotTicketAffiliation({ type: 'guest', churchName: null }, 'ministry-a', [])).attendeeChurchName, null);
});

test('listed and other ministry affiliations cannot be interchanged', async () => {
  await assert.rejects(snapshotTicketAffiliation({ type: 'ministry_member', churchId: 'listed' }, 'ministry-a', ['listed']), { status: 400 });
  await assert.rejects(snapshotTicketAffiliation({ type: 'listed_member', churchId: 'other' }, 'ministry-a', ['listed']), { status: 400 });
});
