/**
 * Home / web money calendar: a bank that sends the same debit SMS twice shows the payment once (K-219).
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');

const { db, txn, ist, istToday } = H;
let api;
before(async () => { api = await H.server([['/api/masters', 'masters.js']]); });
after(async () => { await api.close(); });
beforeEach(() => H.reset());

describe('month flow', () => {
  test('two HDFC SMS for one EMI (17 minutes apart, no reference) count once', async () => {
    const month = istToday().slice(0, 7);
    const t0 = ist(`${month}-01`, '08:19');
    db._seed('expense_transactions', [
      txn({ amount: 32786, sms_sender: 'VM-HDFCBK-S', merchant: 'HDFC BANK LTD', date_time: t0 }),
      txn({ amount: 32786, sms_sender: 'VM-HDFCBK-S', merchant: 'HDFC BANK LTD', date_time: t0 + 17 * 60000 }),
      txn({ amount: 250, sms_sender: 'JD-ICICIT-S', merchant: 'Auto', date_time: t0 + 3600e3 }),
    ]);
    const r = await api.call('GET', `/api/masters/month?month=${month}`);
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.flow.filter(f => f.amount === 32786).length, 1);
    assert.equal(r.body.repeats, 1);
    assert.equal(r.body.totals.expense, 32786 + 250);
  });
  test('a pair the user marked as two payments stays two', async () => {
    const month = istToday().slice(0, 7);
    const t0 = ist(`${month}-01`, '10:00');
    db._seed('expense_transactions', [
      txn({ amount: 500, sms_sender: 'VM-HDFCBK-S', date_time: t0 }),
      txn({ amount: 500, sms_sender: 'VM-HDFCBK-S', date_time: t0 + 600000, dup_state: 'separate' }),
    ]);
    const r = await api.call('GET', `/api/masters/month?month=${month}`);
    assert.equal(r.body.flow.filter(f => f.amount === 500).length, 2);
  });
});
