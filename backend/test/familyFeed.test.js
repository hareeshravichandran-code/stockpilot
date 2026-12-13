/** Family payments feed for phone notifications (K-222). */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { db, uid, txn } = H;
let api;
before(async () => { api = await H.server([['/api/household', 'household.js']]); });
after(async () => { await api.close(); });
beforeEach(() => H.reset());

test("a family member's new payment is listed with amount and category, not the payee; my own are not", async () => {
  const other = '22222222-2222-4222-8222-222222222222';
  db._seed('users', [{ id: uid, name: 'Hareesh', email: 'h@x.in' }, { id: other, name: 'Meera K', email: 'm@x.in' }]);
  db._seed('family_members', [{ group_id: 'g1', user_id: uid }, { group_id: 'g1', user_id: other }]);
  db._seed('expense_categories', [{ id: 'food_dining', name: 'Dining out', icon: '🍽️', type: 'EXPENSE', is_system: true }]);
  const now = Date.now();
  db._seed('expense_transactions', [
    txn({ user_id: other, amount: 1200, category_id: 'food_dining', merchant: 'ev1:secret', date_time: now - 60000 }),
    txn({ user_id: other, amount: 99, type: 'CREDIT', date_time: now - 60000 }),
    txn({ amount: 500, date_time: now - 60000 }),
  ]);
  const r = await api.call('GET', `/api/household/family-feed?since=${now - 3600e3}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items.length, 1);
  assert.deepEqual({ ...r.body.items[0], id: undefined, date_time: undefined }, { id: undefined, date_time: undefined, member: 'Meera', amount: 1200, category: '🍽️ Dining out' });
  assert.ok(!JSON.stringify(r.body).includes('secret'));
});
