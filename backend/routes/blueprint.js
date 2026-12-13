/**
 * Kanalyst Blueprint — visual goal planner API
 *
 *   GET    /api/blueprint                     full canvas: boards, layers, buckets (valued), links
 *   GET    /api/blueprint/assets              mappable asset universe + which bucket owns each
 *   POST   /api/blueprint/layout              bulk save positions after drag/resize
 *
 *   POST   /api/blueprint/boards              PUT/DELETE /boards/:id
 *   POST   /api/blueprint/layers              PUT/DELETE /layers/:id
 *   POST   /api/blueprint/buckets             PUT/DELETE /buckets/:id
 *   POST   /api/blueprint/buckets/:id/complete | /reopen | /cycle
 *   POST   /api/blueprint/buckets/:id/assets  DELETE /buckets/:id/assets/:assetId
 *   POST   /api/blueprint/links               PUT/DELETE /links/:id
 *   GET    /api/blueprint/buckets/:id/notes   comments + attachments
 *   POST   /api/blueprint/buckets/:id/comments        DELETE /comments/:id
 *   POST   /api/blueprint/buckets/:id/attachments     (multipart "file")
 *   GET    /api/blueprint/attachments/:id/url          short-lived signed URL
 *   DELETE /api/blueprint/attachments/:id
 *
 * Rule: one stock / folio / FD / RD / NPS account / broker can be mapped to
 * only ONE bucket. A broker mapping covers every stock in that demat, so a
 * stock of that demat cannot sit in a different bucket (and vice versa).
 */

const router      = require('express').Router();
const requireAuth = require('../middleware/requireAuth');
const supabase    = require('../services/supabase');
const { nameHas, NAME_SIGNALS, nameSignals, plain, isEnc } = require('../services/privacy');
const multer      = require('multer');
const { computeFD } = require('./fd');
const { computeRD } = require('./rd');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const FILE_BUCKET = 'blueprint-files';

const nowIso = () => new Date().toISOString();
const today  = () => new Date().toISOString().split('T')[0];
const num    = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const round2 = (v) => Math.round(v * 100) / 100;

const BROKER_LABELS = {
  CDSL: 'CDSL demat',
  NSDL_ICICI: 'ICICI Direct (NSDL)',
  CDSL_GROWW: 'Groww (CDSL)',
  UNASSIGNED: 'Other / unassigned demat',
};
const brokerLabel = (d) => BROKER_LABELS[d] || d.replace(/_/g, ' ');

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

// ═══════════════════════════════════════════════════════════════════
//  Asset universe — every mappable asset with its current value
// ═══════════════════════════════════════════════════════════════════
// Family: everyone in my family groups (from the existing Family module)
async function familyMembers(userId) {
  const { data: mine } = await supabase.from('family_members').select('group_id').eq('user_id', userId);
  const groups = (mine || []).map(m => m.group_id);
  let ids = [userId];
  if (groups.length) {
    const { data: members } = await supabase.from('family_members').select('user_id').in('group_id', groups);
    ids = [...new Set([userId, ...(members || []).map(m => m.user_id)])];
  }
  const { data: users } = await supabase.from('users').select('id, name, email').in('id', ids);
  const name = Object.fromEntries((users || []).map(u => [u.id, (u.name || u.email || 'Member').split(' ')[0]]));
  return ids.map(id => ({ id, name: id === userId ? 'You' : (name[id] || 'Member'), me: id === userId }));
}

// A stock's broker key: same owner prefix as the stock ("fam:<id>:" for family members)
function stockBrokerKey(ref) {
  const i = ref.lastIndexOf('|');
  const head = ref.slice(0, i);
  const prefix = head.startsWith('fam:') ? head.split(':').slice(0, 2).join(':') + ':' : '';
  return prefix + ref.slice(i + 1);
}

async function loadUniverse(userId) {
  const members = await familyMembers(userId);
  const parts = await Promise.all(members.map(m => loadMemberUniverse(m.id, m.me ? '' : `fam:${m.id}:`, m)));
  const items = parts.flat();
  const byKey = {};
  for (const it of items) byKey[`${it.asset_type}::${it.asset_ref}`] = it;
  return { items, byKey, members };
}

async function loadMemberUniverse(userId, prefix, member) {
  const [hRes, mfRes, fdRes, rdRes, npsRes, sipRes] = await Promise.all([
    supabase.from('holdings').select('*').eq('user_id', userId),
    supabase.from('mf_holdings').select('*').eq('user_id', userId),
    supabase.from('fixed_deposits').select('*').eq('user_id', userId),
    supabase.from('recurring_deposits').select('*').eq('user_id', userId),
    supabase.from('nps_holdings').select('*').eq('user_id', userId).order('statement_to', { ascending: false }),
    // SIP masters tied to a folio (Masters / Discover) feed money into the goal that holds it
    supabase.from('money_masters').select('id, title, amount, frequency, due_day, linked_id').eq('owner_id', userId)
      .eq('kind', 'sip').eq('status', 'active').eq('linked_table', 'mf_holdings'),
  ]);
  const sipsByFolio = {};
  for (const m of sipRes.data || []) {
    if (!m.linked_id) continue;
    const per = { quarterly: 3, half_yearly: 6, yearly: 12 }[m.frequency] || 1;
    (sipsByFolio[m.linked_id] = sipsByFolio[m.linked_id] || []).push({
      master_id: m.id, title: m.title, amount: num(m.amount), monthly: round2(num(m.amount) / per), due_day: m.due_day || null, frequency: m.frequency,
    });
  }

  const items = [];

  // Stocks + broker roll-ups
  const brokers = {};
  for (const h of hRes.data || []) {
    if (!h.quantity) continue;
    const demat = h.demat_account || 'UNASSIGNED';
    const price = num(h.last_price) || num(h.avg_cost);
    const value = num(h.quantity) * price;
    const ref   = `${h.isin || h.symbol}|${demat}`;
    items.push({
      asset_type: 'stock', asset_ref: ref, demat,
      label: h.symbol || h.company, sub: `${h.company || ''} · ${num(h.quantity)} sh · ${brokerLabel(demat)}`,
      value: round2(value), invested: round2(num(h.quantity) * num(h.avg_cost)),
    });
    if (!brokers[demat]) brokers[demat] = { value: 0, count: 0 };
    brokers[demat].value += value;
    brokers[demat].count += 1;
  }
  for (const [demat, b] of Object.entries(brokers)) {
    items.push({
      asset_type: 'broker', asset_ref: demat, demat,
      label: brokerLabel(demat), sub: `Entire portfolio · ${b.count} stocks`,
      value: round2(b.value),
    });
  }

  // Mutual fund folios
  for (const m of mfRes.data || []) {
    if (num(m.units) <= 0 && num(m.current_value) <= 0 && !(sipsByFolio[String(m.id)] || []).length) continue;
    const sips = sipsByFolio[String(m.id)] || [];
    const sipMonthly = round2(sips.reduce((t, x) => t + x.monthly, 0));
    items.push({
      asset_type: 'mf', asset_ref: `${m.folio_number || ''}|${m.isin || ''}`,
      label: m.fund_name || m.isin,
      sub: `Folio ${m.folio_number || '—'}${m.fund_category ? ' · ' + m.fund_category : ''}${sipMonthly ? ` · SIP ₹${sipMonthly.toLocaleString('en-IN')}/mo` : ''}`,
      value: round2(num(m.current_value)), invested: round2(num(m.invested_value)),
      ...(sips.length ? { sip_monthly: sipMonthly, sips } : {}),
    });
  }

  // FDs / RDs
  for (const fd of fdRes.data || []) {
    let c = {};
    try { c = computeFD(fd); } catch (e) { c = { current_value: num(fd.principal_amount), is_active: true }; }
    items.push({
      asset_type: 'fd', asset_ref: String(fd.fd_id || fd.id),
      label: fd.nickname || `${fd.institution_name || 'FD'}`, sub: `FD · matures ${c.maturity_date || '—'}${c.is_active ? '' : ' · closed'}`,
      value: round2(num(c.current_value)), inactive: !c.is_active,
    });
  }
  for (const rd of rdRes.data || []) {
    let c = {};
    try { c = computeRD(rd); } catch (e) { c = { current_value: 0, is_active: true }; }
    items.push({
      asset_type: 'rd', asset_ref: String(rd.rd_id || rd.id),
      label: rd.nickname || `${rd.institution_name || 'RD'}`, sub: `RD · ₹${num(rd.monthly_installment).toLocaleString('en-IN')}/mo${c.is_active ? '' : ' · closed'}`,
      value: round2(num(c.current_value)), inactive: !c.is_active,
    });
  }

  // NPS — latest statement per PRAN
  const seenPran = new Set();
  for (const n of npsRes.data || []) {
    const key = n.pran || n.id;
    if (seenPran.has(key)) continue;
    seenPran.add(key);
    items.push({
      asset_type: 'nps', asset_ref: String(key),
      label: `NPS ${n.tier ? 'Tier ' + n.tier : ''}`.trim(), sub: `PRAN ${n.pran || '—'} · as of ${n.statement_to || '—'}`,
      value: round2(num(n.total_value)),
    });
  }

  for (const it of items) {
    it.asset_ref = prefix + it.asset_ref;
    if (it.demat) it.demat = prefix + it.demat;
    it.owner_id = member.id;
    it.owner_name = member.name;
    it.owner_me = member.me;
    if (!member.me) it.sub = `${member.name} · ${it.sub}`;
  }
  return items;
}

// ═══════════════════════════════════════════════════════════════════
//  Income inflow (monthly average) for income buckets
// ═══════════════════════════════════════════════════════════════════
async function incomeInflows(userId, incomeBuckets) {
  const out = {};
  if (!incomeBuckets.length) return out;

  const since90  = new Date(Date.now() - 90 * 864e5).toISOString().split('T')[0];
  const since365 = new Date(Date.now() - 365 * 864e5).toISOString().split('T')[0];

  const needCat = incomeBuckets.some(b => b.income_source === 'income_category');
  const needDiv = incomeBuckets.some(b => b.income_source === 'dividends');

  let entries = [], divs = [];
  if (needCat) {
    const { data } = await supabase.from('income_entries').select('category, amount, credited_on')
      .eq('user_id', userId).gte('credited_on', since90);
    entries = data || [];
  }
  if (needDiv) {
    // Kanalyst stores dividends in dividend_income (per ex-date); the older
    // dividends table (email-parsed credits) is used only as a fallback.
    const { data: di } = await supabase.from('dividend_income').select('total_dividend, ex_date')
      .eq('user_id', userId).gte('ex_date', since365).lte('ex_date', new Date().toISOString().split('T')[0]);
    divs = (di || []).map(d => ({ total_amount: d.total_dividend }));
    if (!divs.length) {
      const { data } = await supabase.from('dividends').select('total_amount, credit_date')
        .eq('user_id', userId).gte('credit_date', since365);
      divs = data || [];
    }
  }

  // Salary boxes: income entries first, else the salary master's credits, else the detected month-end salary credit
  const wantsSalary = incomeBuckets.some(b => /salary/i.test(`${b.income_category || ''} ${b.name || ''}`) && b.income_source !== 'manual');
  const salary = wantsSalary ? await require('../services/salary').salaryOf(userId).catch(() => null) : null;
  const SAL_BASIS = { master: 'Salary master · avg of last 3 months', category: 'Salary category · avg of last 3 months', detected: 'Detected from bank SMS · avg of last 3 months' };

  for (const b of incomeBuckets) {
    const isSalary = /salary/i.test(`${b.income_category || ''} ${b.name || ''}`) && b.income_source !== 'manual';
    if (b.income_source === 'income_category' && b.income_category) {
      const cat = b.income_category.toLowerCase();
      const total = entries.filter(e => (e.category || '').toLowerCase() === cat).reduce((s, e) => s + num(e.amount), 0);
      out[b.id] = { monthly: round2(total / 3), basis: 'Avg of last 90 days' };
      if (isSalary && salary && !total) out[b.id] = { monthly: salary.monthly, basis: SAL_BASIS[salary.source], last: salary.last, months: salary.months.slice(0, 6) };
      else if (isSalary && salary) out[b.id].last = salary.last;
    } else if (b.income_source === 'dividends') {
      const total = divs.reduce((s, d) => s + num(d.total_amount), 0);
      out[b.id] = { monthly: round2(total / 12), basis: 'Avg of last 12 months' };
    } else {
      out[b.id] = { monthly: num(b.expected_amount), basis: 'Expected (manual)' };
      if (isSalary && salary) out[b.id].last = salary.last;
    }
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════
//  Insurance → Blueprint: each health / term / life policy gets a goal for its premium.
//  An existing goal that clearly is that policy (name says insurance/premium + health/term/life,
//  or the same renewal month) is linked instead of creating a duplicate. Runs once per policy.
// ═══════════════════════════════════════════════════════════════════
const POLICY_WORDS = { health: /health|medical|mediclaim|family floater/i, term: /term|life/i, life: /life|term|endow|lic/i };
/**
 * Every Blueprint has a "Monthly expenses" goal tied to the Money flow module: it shows the expected
 * monthly spend (average of the last 3 months) and what has actually been spent this month.
 * An existing goal named like it is adopted; otherwise one is created once.
 */
async function ensureExpenseGoal(uid, buckets) {
  if (buckets.some(b => b.special_kind === 'monthly_expense')) return;
  const { data: flag } = await supabase.from('users').select('bp_expense_goal').eq('id', uid).maybeSingle();
  if (flag?.bp_expense_goal) return;                                   // created once already (user may have deleted it)
  const mark = () => supabase.from('users').update({ bp_expense_goal: true }).eq('id', uid);
  const existing = buckets.find(b => b.kind === 'goal' && !b.special_kind && nameHas(b, 'household_expense', NAME_SIGNALS.household_expense));
  if (existing) {
    await supabase.from('bp_buckets').update({ special_kind: 'monthly_expense', updated_at: new Date().toISOString() }).eq('id', existing.id);
    existing.special_kind = 'monthly_expense';
    await mark();
    return;
  }
  const { data: ly } = await supabase.from('bp_layers').select('id, board_id').eq('user_id', uid).order('sort_order').limit(1);
  if (!ly || !ly.length) return;
  const inLayer = buckets.filter(b => b.layer_id === ly[0].id);
  const x = inLayer.reduce((mx, b) => Math.max(mx, num(b.x) + num(b.w || 200)), 0) + 20;
  const { data: nb } = await supabase.from('bp_buckets').insert({
    user_id: uid, board_id: ly[0].board_id, layer_id: ly[0].id, kind: 'goal', name: 'Monthly expenses', special_kind: 'monthly_expense',
    target_amount: 0, recurrence: 'monthly', recurrence_day: 1, x, y: 16, w: 200, h: 112, status: 'active',
  }).select().single();
  if (nb) buckets.push(nb);
  await mark();
}

async function linkPolicies(uid, buckets) {
  const { data: pols } = await supabase.from('insurance_policies').select('id, kind, insurer, plan_name, premium, premium_frequency, renewal_date, bp_auto, status')
    .eq('owner_id', uid).eq('status', 'active').in('kind', ['health', 'term', 'life']).not('bp_auto', 'is', true);
  if (!pols || !pols.length) return false;
  let changed = false;
  const free = buckets.filter(b => b.kind === 'goal' && !b.policy_id && b.status !== 'completed');
  for (const p of pols) {
    const month = p.renewal_date ? +p.renewal_date.slice(5, 7) : null;
    const scored = free.map(b => {
      const name = b.name || '';
      let sc = 0;
      if (/insur|premium|policy|cover/i.test(name)) sc += 2;
      if (POLICY_WORDS[p.kind]?.test(name)) sc += 3;
      const ins = (p.insurer || '').split(/\s+/)[0];
      if (ins && ins.length > 2 && new RegExp(ins, 'i').test(name)) sc += 3;
      if (month && b.recurrence === 'yearly' && b.recurrence_month === month) sc += 2;
      return { b, sc };
    }).filter(x => x.sc >= 5).sort((a, b) => b.sc - a.sc);
    const pick = scored[0] && (!scored[1] || scored[1].sc < scored[0].sc) ? scored[0].b : null;
    if (pick) {
      await supabase.from('bp_buckets').update({ policy_id: p.id, updated_at: new Date().toISOString() }).eq('id', pick.id);
      pick.policy_id = p.id;
      free.splice(free.indexOf(pick), 1);
    } else {
      // New goal next to the other insurance goals (or in the first layer)
      const near = buckets.find(b => nameHas(b, 'insurance', NAME_SIGNALS.insurance)) || buckets.find(b => b.kind === 'goal');
      let layer = near?.layer_id, board = near?.board_id;
      if (!layer) {
        const { data: ly } = await supabase.from('bp_layers').select('id, board_id').eq('user_id', uid).order('sort_order').limit(1);
        layer = ly?.[0]?.id; board = ly?.[0]?.board_id;
      }
      if (!layer) continue;                                           // no Blueprint yet
      const inLayer = buckets.filter(b => b.layer_id === layer);
      const x = inLayer.reduce((mx, b) => Math.max(mx, num(b.x) + num(b.w || 200)), 0) + 20;
      const short = (p.plan_name || p.insurer || 'Insurance').replace(/\s+(insurance|insu|company|co\.?|limited|ltd|general|life)\b.*$/i, '').trim() || 'Insurance';
      const kw = p.kind === 'health' ? 'health' : 'term';
      const name = new RegExp(kw, 'i').test(short) ? `${short} premium` : `${short} ${kw} premium`;
      const r = p.renewal_date;
      const { data: nb } = await supabase.from('bp_buckets').insert({
        user_id: uid, board_id: board, layer_id: layer, kind: 'goal', name: name.slice(0, 80), target_amount: num(p.premium) || 0,
        recurrence: p.premium_frequency === 'monthly' ? 'monthly' : 'yearly', recurrence_day: r ? +r.slice(8, 10) : 1, recurrence_month: r ? +r.slice(5, 7) : null,
        x, y: 16, w: 200, h: 112, status: 'active', policy_id: p.id,
      }).select().single();
      if (nb) buckets.push(nb);
    }
    await supabase.from('insurance_policies').update({ bp_auto: true }).eq('id', p.id);
    changed = true;
  }
  return changed;
}

// ═══════════════════════════════════════════════════════════════════
//  Special cards derived from masters: salary, card dues, loan pairs (EMI box + loan box), emergency fund.
//  Each is created once (users.bp_special remembers it, so a card the user deletes stays deleted);
//  an existing box that clearly is that thing is adopted instead of creating a duplicate.
// ═══════════════════════════════════════════════════════════════════
const EMI_EXCLUDE = (g) => g.key === 'g_emi' || /loan|emi/i.test(g.key) || /\b(loans?|emis?)\b/i.test(g.name || '')
  || /\b(loan|emi)\b/i.test(require('../services/privacy').plain(g.merchant)) || (Array.isArray(g.signals) && (g.signals.includes('emi') || g.signals.includes('loan')));

function spendOnly(f) {
  const cut = {};
  const items = (f.items || []).filter(t => {
    if (EMI_EXCLUDE({ key: t.key, name: t.group, merchant: t.merchant, signals: t.signals })) { cut[t.key] = (cut[t.key] || 0) + t.amount; return false; }
    return true;
  });
  const groups = f.sections.expense.groups.filter(g => !EMI_EXCLUDE(g)).map(g => ({ ...g, actual: Math.max(0, g.actual - (cut[g.key] || 0)) }))
    .filter(g => g.actual > 0 || g.expected > 0).sort((a, b) => (b.actual - a.actual) || (b.expected - a.expected));
  return { groups, items, actual: groups.reduce((s, g) => s + g.actual, 0), expected: groups.reduce((s, g) => s + g.expected, 0) };
}

/** A free spot outside the first board: income boxes in a row above it, loan boxes stacked to its right. */
async function offBoardSpot(uid, buckets, side) {
  const { data: bd } = await supabase.from('bp_boards').select('x, y, w').eq('user_id', uid).order('created_at').limit(1);
  const b = bd?.[0] || { x: 0, y: 0, w: 1200 };
  const outside = buckets.filter(k => !k.layer_id && (side === 'left' ? k.kind === 'income' : k.is_loan));
  return side === 'left'
    ? { x: Math.round(num(b.x) + outside.length * 240), y: Math.round(num(b.y) - 130) }
    : { x: Math.round(num(b.x) + num(b.w || 1200) + 40), y: Math.round(num(b.y) + outside.length * 140) };
}

async function firstLayerSpot(uid, buckets) {
  const { data: ly } = await supabase.from('bp_layers').select('id, board_id').eq('user_id', uid).order('sort_order').limit(1);
  if (!ly || !ly.length) return null;
  const inLayer = buckets.filter(b => b.layer_id === ly[0].id);
  return { layer_id: ly[0].id, board_id: ly[0].board_id, x: inLayer.reduce((mx, b) => Math.max(mx, num(b.x) + num(b.w || 200)), 0) + 20, y: 16 };
}

async function ensureSpecialCards(uid, buckets) {
  const [{ data: ms }, { data: u }] = await Promise.all([
    supabase.from('money_masters').select('id, kind, subtype, title, institution, ref, amount, due_day, meta, status, signals').eq('owner_id', uid).neq('status', 'closed'),
    supabase.from('users').select('bp_special').eq('id', uid).maybeSingle(),
  ]);
  const masters = ms || [];
  const done = { ...(u?.bp_special || {}) };
  let dirty = false;
  const flag = (k) => { done[k] = true; dirty = true; };
  const patch = async (b, fields) => { Object.assign(b, fields); await supabase.from('bp_buckets').update({ ...fields, updated_at: nowIso() }).eq('id', b.id).eq('user_id', uid); };
  const insert = async (row) => {
    const { data, error } = await supabase.from('bp_buckets').insert({ user_id: uid, status: 'active', w: 200, h: 112, ...row }).select().single();
    if (error) throw error;
    buckets.push(data);
    return data;
  };

  // Salary: the income box tied to the salary master
  const salM = masters.find(m => m.kind === 'income' && m.subtype === 'salary');
  let salB = buckets.find(b => b.special_kind === 'salary');
  if (!salB && !done.salary) {
    salB = buckets.find(b => b.kind === 'income' && !b.special_kind && b.income_source !== 'manual' && /salary/i.test(`${b.name} ${b.income_category || ''}`));
    if (salB) await patch(salB, { special_kind: 'salary', master_id: salM?.id || null });
    else if (salM) {
      const spot = await firstLayerSpot(uid, buckets);
      salB = await insert({ kind: 'income', name: salM.title || 'Salary', special_kind: 'salary', master_id: salM.id, income_source: 'income_category',
        income_category: 'Salary', target_amount: 0, recurrence: 'none', board_id: null, layer_id: null, ...(await offBoardSpot(uid, buckets, 'left')) });
    }
    if (salB) flag('salary');
  }
  if (salB && salM && salB.master_id !== salM.id) await patch(salB, { master_id: salM.id });

  // Credit cards: one goal per card master that has a bill (due amount or date)
  for (const m of masters.filter(m => m.kind === 'card')) {
    const key = `card:${m.id}`;
    if (buckets.some(b => b.master_id === m.id) || done[key]) continue;
    if (!(num(m.meta?.due_amount) > 0 || m.meta?.due_date)) continue;
    const spot = await firstLayerSpot(uid, buckets);
    if (!spot) continue;
    await insert({ ...spot, kind: 'goal', name: `${m.title || 'Credit card'} bill`.slice(0, 80), special_kind: 'card_due', master_id: m.id,
      target_amount: num(m.meta?.due_amount) || num(m.amount) || 0, recurrence: 'monthly', recurrence_day: m.due_day || (m.meta?.due_date ? +m.meta.due_date.slice(8, 10) : 1) });
    flag(key);
  }

  // Loans: an EMI box on the board plus the loan box outside it, joined by an 'emi' link
  for (const m of masters.filter(m => m.kind === 'loan')) {
    const key = `loan:${m.id}`;
    let emi = buckets.find(b => b.master_id === m.id && !b.is_loan);
    if (!emi && !done[key]) {
      // Loan type: the master's own setting, its name signals (encrypted names), or its readable name
      const LOAN_WORDS = ['home', 'car', 'personal', 'education', 'gold', 'vehicle'];
      const raw = (m.meta?.loan_type || (m.signals || []).find(x => LOAN_WORDS.includes(x)) || plain(m.title).match(/home|car|personal|education|gold|vehicle|two.?wheeler/i)?.[0] || '').toLowerCase();
      const word = /two.?wheeler/.test(raw) ? 'vehicle' : raw;
      emi = buckets.find(b => b.kind === 'goal' && b.is_emi && !b.master_id && (
        (word && (NAME_SIGNALS[word] ? nameHas(b, word, NAME_SIGNALS[word]) : new RegExp(word, 'i').test(plain(b.name)))) || (num(m.amount) > 0 && Math.abs(num(b.target_amount) - num(m.amount)) <= num(m.amount) * 0.05)));
      if (emi) await patch(emi, { special_kind: 'loan_emi', master_id: m.id });
      else {
        const spot = await firstLayerSpot(uid, buckets);
        if (!spot) continue;
        emi = await insert({ ...spot, kind: 'goal', name: (/\bemi\s*$/i.test(String(m.title || '')) ? String(m.title) : `${m.title || 'Loan'} EMI`).slice(0, 80), special_kind: 'loan_emi', master_id: m.id, is_emi: true,
          target_amount: num(m.amount) || 0, recurrence: 'monthly', recurrence_day: m.due_day || 5, cycle_start: new Date().toISOString().slice(0, 10) });
      }
      flag(key);
    }
    if (!emi) continue;
    const principal = num(m.meta?.principal), outstanding = num(m.meta?.outstanding);
    let loan = emi.emi_loan_id ? buckets.find(b => b.id === emi.emi_loan_id) : null;
    if (!loan && principal > 0) {
      loan = await insert({ kind: 'goal', is_loan: true, status: 'inprogress', recurrence: 'none', name: `${m.title || 'Loan'}`.slice(0, 80), master_id: m.id,
        special_kind: 'loan', target_amount: principal, manual_value: outstanding > 0 ? Math.max(0, principal - outstanding) : 0,
        board_id: null, layer_id: null, ...(await offBoardSpot(uid, buckets, 'right')), w: 230 });
      await supabase.from('bp_links').insert({ user_id: uid, from_bucket_id: emi.id, to_bucket_id: loan.id, link_type: 'emi', label: null });
      await patch(emi, { is_emi: true, emi_loan_id: loan.id });
    } else if (loan) {
      const f = { master_id: m.id, special_kind: 'loan' };
      if (principal > 0) f.target_amount = principal;
      if (principal > 0 && outstanding > 0) f.manual_value = Math.max(0, principal - outstanding);
      if (loan.master_id !== m.id || (f.target_amount && num(loan.target_amount) !== f.target_amount) || (f.manual_value !== undefined && num(loan.manual_value) !== f.manual_value)) await patch(loan, f);
    }
    if (num(m.amount) > 0 && Math.abs(num(emi.target_amount) - num(m.amount)) >= 1 && emi.master_id === m.id) await patch(emi, { target_amount: num(m.amount) });
  }

  // Emergency fund: last salary x months (6 by default), linkable to a bank account, folio or asset like any goal
  let ef = buckets.find(b => b.special_kind === 'emergency');
  if (!ef && !done.emergency) {
    ef = buckets.find(b => b.kind === 'goal' && !b.special_kind && nameHas(b, 'emergency', NAME_SIGNALS.emergency));
    if (ef) await patch(ef, { special_kind: 'emergency', special_cfg: { base: 'salary', months: 6, ...(ef.special_cfg || {}) } });
    else {
      const spot = await firstLayerSpot(uid, buckets);
      if (spot) ef = await insert({ ...spot, kind: 'goal', name: 'Emergency fund', special_kind: 'emergency', special_cfg: { base: 'salary', months: 6 }, target_amount: 0, recurrence: 'none' });
    }
    if (ef) flag('emergency');
  }

  if (dirty) await supabase.from('users').update({ bp_special: done }).eq('id', uid);
  return masters;
}

/** What a special card shows: its tag, the master it belongs to, and that master's live numbers. */
function specialOf(b, ctx) {
  const m = b.master_id ? ctx.masterById[b.master_id] : null;
  const master = m ? { id: m.id, kind: m.kind, title: m.title } : null;
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const nextOn = (day) => {
    if (!day) return null;
    const t = new Date(today + 'T00:00:00Z');
    const mk = (y, mo) => { const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate(); return new Date(Date.UTC(y, mo, Math.min(day, last))).toISOString().slice(0, 10); };
    let d = mk(t.getUTCFullYear(), t.getUTCMonth());
    if (d < today) d = mk(t.getUTCFullYear(), t.getUTCMonth() + 1);
    return d;
  };
  const days = (d) => d ? Math.round((Date.parse(d) - Date.parse(today)) / 864e5) : null;
  const { alertOf } = require('../services/alerts');
  switch (b.special_kind) {
    case 'salary': {
      const bank = m?.meta?.bank_master_id ? ctx.masterById[m.meta.bank_master_id] : null;
      const s = ctx.salary;
      return { kind: 'salary', tag: 'Salary', master,
        last_amount: num(m?.meta?.last_amount) || s?.last?.amount || null, last_date: m?.meta?.last_date || s?.last?.date || null,
        bank: bank ? { id: bank.id, title: bank.title, balance: num(bank.meta?.balance), balance_at: bank.meta?.balance_at || null } : null };
    }
    case 'card_due': {
      const due = m?.meta?.due_date && m.meta.due_date >= today ? m.meta.due_date : nextOn(m?.due_day || b.recurrence_day);
      const a = alertOf('card_due', null, days(due) ?? 999, false);
      return { kind: 'card_due', tag: 'Credit card', master, due_date: due, days: days(due), due_amount: num(m?.meta?.due_amount) || num(b.target_amount),
        min_due: num(m?.meta?.min_due) || null, level: a.level, blink: a.blink };
    }
    case 'loan_emi': {
      const due = nextOn(m?.due_day || b.recurrence_day);
      const a = alertOf('emi', null, days(due) ?? 999, false);
      return { kind: 'loan_emi', tag: 'Loan EMI', master, emi: num(m?.amount) || num(b.target_amount), due_date: due, days: days(due), level: a.level, blink: a.blink };
    }
    case 'loan': {
      const emi = num(m?.amount);
      const out = num(m?.meta?.outstanding) || Math.max(0, num(b.target_amount) - num(b.manual_value));
      // EMIs left: the tenure the user gave, else outstanding / EMI (ignores interest, so it is a lower bound)
      const left = num(m?.meta?.tenure_months) || (emi > 0 && out > 0 ? Math.ceil(out / emi) : null);
      return { kind: 'loan', tag: 'Loan', master, principal: num(m?.meta?.principal) || num(b.target_amount), outstanding: out, emi,
        months_left: left, years_left: left ? Math.round((left / 12) * 10) / 10 : null };
    }
    case 'emergency': {
      const cfg = { base: 'salary', months: 6, ...(b.special_cfg || {}) };
      const sal = ctx.salary?.last?.amount || null;
      return { kind: 'emergency', tag: 'Emergency fund', master, base: cfg.base, months: num(cfg.months) || 6, salary: sal,
        suggested: cfg.base === 'salary' && sal ? Math.round(sal * (num(cfg.months) || 6)) : null };
    }
    case 'monthly_expense': return { kind: 'monthly_expense', tag: 'Monthly expenses', master: null };
    case 'retirement': return { kind: 'retirement', tag: 'Retirement', master: null };
    default:
      if (b.policy_id) return { kind: 'insurance', tag: 'Insurance', master: ctx.polById[b.policy_id] ? { id: b.policy_id, kind: 'insurance', title: ctx.polById[b.policy_id].plan_name || ctx.polById[b.policy_id].insurer } : null };
      return null;
  }
}

// ═══════════════════════════════════════════════════════════════════
//  GET /api/blueprint
// ═══════════════════════════════════════════════════════════════════
router.get('/', requireAuth, async (req, res) => {
  try {
    const uid = req.user.id;
    const [bRes, lRes, kRes, aRes, linkRes, cRes, atRes] = await Promise.all([
      supabase.from('bp_boards').select('*').eq('user_id', uid).order('created_at'),
      supabase.from('bp_layers').select('*').eq('user_id', uid).order('sort_order'),
      supabase.from('bp_buckets').select('*').eq('user_id', uid).order('created_at'),
      supabase.from('bp_bucket_assets').select('*').eq('user_id', uid),
      supabase.from('bp_links').select('*').eq('user_id', uid),
      supabase.from('bp_comments').select('bucket_id').eq('user_id', uid),
      supabase.from('bp_attachments').select('bucket_id').eq('user_id', uid),
    ]);
    const firstErr = [bRes, lRes, kRes, aRes, linkRes].find(r => r.error);
    if (firstErr) {
      const missing = /relation .* does not exist|Could not find the table/i.test(firstErr.error.message);
      return res.status(missing ? 503 : 500).json({
        error: missing ? 'Blueprint tables are not created yet. Run backend/migrations/2026-11-03_blueprint.sql in Supabase.' : firstErr.error.message,
        needsMigration: missing,
      });
    }

    const { byKey } = await loadUniverse(uid);
    const assetsByBucket = {};
    for (const a of aRes.data || []) {
      const live = byKey[`${a.asset_type}::${a.asset_ref}`];
      (assetsByBucket[a.bucket_id] = assetsByBucket[a.bucket_id] || []).push({
        ...a,
        label: live?.label || a.asset_label || a.asset_ref,
        sub: live?.sub || 'No longer found in your holdings',
        value: live ? live.value : 0,
        missing: !live,
        sip_monthly: live?.sip_monthly || 0,
        sips: live?.sips || [],
      });
    }

    const countBy = (rows) => (rows || []).reduce((m, r) => { m[r.bucket_id] = (m[r.bucket_id] || 0) + 1; return m; }, {});
    const commentCount = countBy(cRes.data);
    const attachCount  = countBy(atRes.data);

    const buckets = kRes.data || [];
    await linkPolicies(uid, buckets).catch(e => console.error(JSON.stringify({ event: 'BP_POLICY_LINK_ERROR', error: e.message })));
    await ensureExpenseGoal(uid, buckets).catch(e => console.error(JSON.stringify({ event: 'BP_EXPENSE_GOAL_ERROR', error: e.message })));
    const masters = await ensureSpecialCards(uid, buckets).catch(e => { console.error(JSON.stringify({ event: 'BP_SPECIAL_ERROR', error: e.message })); return []; });
    const masterById = Object.fromEntries((masters || []).map(m => [m.id, m]));
    let salary = buckets.some(b => b.special_kind === 'salary' || b.special_kind === 'emergency')
      ? await require('../services/salary').salaryOf(uid).catch(() => null) : null;
    // The salary master's own last credit (from setup) when no salary credits are linked yet
    const salM = (masters || []).find(m => m.kind === 'income' && m.subtype === 'salary');
    if (!salary?.last?.amount && num(salM?.meta?.last_amount) > 0) salary = { ...(salary || {}), last: { amount: num(salM.meta.last_amount), date: salM.meta.last_date || null } };
    // Emergency fund target follows last salary x months unless the user set the base to manual
    for (const b of buckets.filter(b => b.special_kind === 'emergency')) {
      const cfg = { base: 'salary', months: 6, ...(b.special_cfg || {}) };
      if (cfg.base === 'salary' && salary?.last?.amount) {
        const t = Math.round(salary.last.amount * (num(cfg.months) || 6));
        if (Math.abs(num(b.target_amount) - t) >= 1) { b.target_amount = t; await supabase.from('bp_buckets').update({ target_amount: t }).eq('id', b.id).eq('user_id', uid); }
      }
    }
    // Special cards may have added links (EMI box -> loan box)
    const { data: linksNow } = await supabase.from('bp_links').select('*').eq('user_id', uid);
    let flow = null;
    if (buckets.some(b => b.special_kind === 'monthly_expense')) {
      const mo = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 7);
      const f = await require('../services/moneyflow').monthFlow(uid, mo, { light: true, items: true }).catch(() => null);
      if (f) {
        // Monthly expenses = spending only: EMIs are left out (SIPs and investments are already a separate section)
        const sp = spendOnly(f);
        flow = { month: mo, expected: sp.expected, actual: sp.actual, basis: f.expected_basis, top: sp.groups.slice(0, 3).map(g => ({ name: g.name, actual: g.actual })) };
      }
    }
    const policyIds = [...new Set(buckets.map(b => b.policy_id).filter(Boolean))];
    const { data: polRows } = policyIds.length
      ? await supabase.from('insurance_policies').select('id, kind, insurer, plan_name, premium, premium_frequency, renewal_date, alert_level').in('id', policyIds)
      : { data: [] };
    const polById = Object.fromEntries((polRows || []).map(p => [p.id, p]));
    const { alertOf } = require('../services/alerts');
    const inflows = await incomeInflows(uid, buckets.filter(b => b.kind === 'income'));

    const enriched = buckets.map(b => {
      const assets = assetsByBucket[b.id] || [];
      const assetValue = assets.reduce((s, a) => s + num(a.value), 0);
      const current = round2(assetValue + num(b.manual_value));
      const target = num(b.target_amount);
      return {
        ...b,
        assets,
        current_value: current,
        progress: target > 0 ? Math.round(Math.min(999, (current / target) * 100) * 10) / 10 : 0,
        inflow: inflows[b.id] || null,
        flow: b.special_kind === 'monthly_expense' ? flow : undefined,
        special: specialOf(b, { masterById, salary, polById }),
        policy: (() => {
          const p = polById[b.policy_id];
          if (!p) return null;
          const today = new Date().toISOString().slice(0, 10);
          let due = p.renewal_date;
          while (due && due < today) { const d = new Date(due + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + (p.premium_frequency === 'monthly' ? 1 : p.premium_frequency === 'quarterly' ? 3 : p.premium_frequency === 'half_yearly' ? 6 : 12)); due = d.toISOString().slice(0, 10); }
          const days = due ? Math.round((Date.parse(due) - Date.parse(today)) / 864e5) : null;
          const a = alertOf('premium', p.alert_level, days ?? 999, false);
          return { id: p.id, kind: p.kind, insurer: p.insurer, plan: p.plan_name, premium: num(p.premium), due, days, level: a.level, blink: a.blink };
        })(),
        sip_monthly: round2(assets.reduce((s, a) => s + num(a.sip_monthly), 0)),
        sips: assets.flatMap(a => (a.sips || []).map(x => ({ ...x, fund: a.label }))),
        comment_count: commentCount[b.id] || 0,
        attachment_count: attachCount[b.id] || 0,
      };
    });

    const boards = (bRes.data || []).map(bd => ({
      ...bd,
      layers: (lRes.data || []).filter(l => l.board_id === bd.id).sort((a, b) => a.sort_order - b.sort_order),
    }));

    res.json({ boards, buckets: enriched, links: linksNow || linkRes.data || [] });
  } catch (err) {
    console.error(JSON.stringify({ event: 'BLUEPRINT_GET_ERROR', error: err.message }));
    res.status(500).json({ error: err.message });
  }
});

// ── Family net worth (the phone's Summary) ─────────────────────────
// Everyone in the family group: stocks, funds, deposits, NPS from their own tables, EPF / PPF and loans from
// asset_balances. Per class and per person, plus what is owed.
const CLASS = { stock: 'Stocks', mf: 'Mutual funds', fd: 'Bank deposits', rd: 'Bank deposits', nps: 'NPS' };
const DEBT_RX = /LOAN|CREDIT_CARD|DEBT|LIABIL/i;
router.get('/networth', requireAuth, async (req, res) => {
  try {
    const uid = req.user.id;
    const members = await familyMembers(uid);
    // Financial year (April–March, IST) and the last 12 months, for dividends
    const ist = new Date(Date.now() + 330 * 60000);
    const fyY = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
    const fyStart = `${fyY}-04-01`;
    const yearAgo = new Date(Date.UTC(ist.getUTCFullYear() - 1, ist.getUTCMonth(), ist.getUTCDate())).toISOString().slice(0, 10);
    const divFrom = fyStart < yearAgo ? fyStart : yearAgo;
    const inv = { mf: { value: 0, invested: 0, count: 0 }, stocks: { value: 0, invested: 0, count: 0 }, dividends: { fy: 0, last12: 0, count: 0, fy_label: `FY ${fyY}-${String((fyY + 1) % 100).padStart(2, '0')}` } };
    const per = await Promise.all(members.map(async m => {
      const [items, { data: bal }, { data: epf }, { data: divs }] = await Promise.all([
        loadMemberUniverse(m.id, m.me ? '' : `fam:${m.id}:`, m),
        supabase.from('asset_balances').select('asset_type, balance').eq('user_id', m.id),
        supabase.from('epf_accounts').select('balance, status').eq('user_id', m.id),
        supabase.from('dividend_income').select('total_dividend, ex_date').eq('user_id', m.id).gte('ex_date', divFrom),
      ]);
      // Investments for the phone's Summary (K-204): value against what was put in, and dividends
      for (const it of items) {
        const k = it.asset_type === 'mf' ? 'mf' : it.asset_type === 'stock' ? 'stocks' : null;
        if (!k) continue;
        inv[k].value += num(it.value); inv[k].invested += num(it.invested); inv[k].count += 1;
      }
      for (const d of divs || []) {
        const v = num(d.total_dividend); if (!v || !d.ex_date) continue;
        if (d.ex_date >= fyStart) inv.dividends.fy += v;
        if (d.ex_date >= yearAgo) inv.dividends.last12 += v;
        inv.dividends.count += 1;
      }
      const parts = {}; let owed = 0;
      for (const it of items) { if (it.asset_type === 'broker' || !CLASS[it.asset_type]) continue; parts[CLASS[it.asset_type]] = (parts[CLASS[it.asset_type]] || 0) + num(it.value); }
      // EPF: the EPF module's accounts (EPFO SMS, passbook, entered balance). The older single EPF figure counts only without them.
      const epfLive = (epf || []).filter(a => a.status !== 'closed').reduce((t, a) => t + num(a.balance), 0);
      if (epfLive > 0) parts.EPF = epfLive;
      for (const b of bal || []) {
        const t = String(b.asset_type || '').toUpperCase(); const v = num(b.balance);
        if (!v) continue;
        if (t === 'EPF' && epfLive > 0) continue;
        if (DEBT_RX.test(t)) owed += Math.abs(v);
        else { const name = t === 'EPF' ? 'EPF' : t === 'PPF' ? 'PPF' : t.charAt(0) + t.slice(1).toLowerCase().replace(/_/g, ' '); parts[name] = (parts[name] || 0) + v; }
      }
      const total = Object.values(parts).reduce((a, b) => a + b, 0);
      return { id: m.id, name: m.name, me: m.me, total: round2(total), owed: round2(owed), parts };
    }));
    const parts = {};
    for (const p of per) for (const [k, v] of Object.entries(p.parts)) parts[k] = (parts[k] || 0) + v;
    const total = per.reduce((a, p) => a + p.total, 0), owed = per.reduce((a, p) => a + p.owed, 0);
    res.json({
      total: round2(total), owed: round2(owed), after_loans: round2(total - owed),
      parts: Object.entries(parts).map(([name, value]) => ({ name, value: round2(value) })).filter(p => p.value > 0).sort((a, b) => b.value - a.value),
      members: per.map(p => ({ id: p.id, name: p.name, me: p.me, total: p.total, owed: p.owed })),
      invest: {
        mf: { value: round2(inv.mf.value), invested: round2(inv.mf.invested), count: inv.mf.count },
        stocks: { value: round2(inv.stocks.value), invested: round2(inv.stocks.invested), count: inv.stocks.count },
        dividends: { fy: round2(inv.dividends.fy), last12: round2(inv.dividends.last12), count: inv.dividends.count, fy_label: inv.dividends.fy_label },
      },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Asset universe with ownership ──────────────────────────────────
router.get('/assets', requireAuth, async (req, res) => {
  try {
    const uid = req.user.id;
    const [{ items, members }, { data: links }, { data: buckets }, { data: incomeCats }] = await Promise.all([
      loadUniverse(uid),
      supabase.from('bp_bucket_assets').select('bucket_id, asset_type, asset_ref').eq('user_id', uid),
      supabase.from('bp_buckets').select('id, name').eq('user_id', uid),
      supabase.from('income_entries').select('category').eq('user_id', uid).limit(1000),
    ]);
    const nameOf = Object.fromEntries((buckets || []).map(b => [b.id, b.name]));
    const owner = {};
    const brokerOwner = {};
    for (const l of links || []) {
      owner[`${l.asset_type}::${l.asset_ref}`] = l.bucket_id;
      if (l.asset_type === 'broker') brokerOwner[l.asset_ref] = l.bucket_id;
    }
    const out = items.map(it => {
      let ownerId = owner[`${it.asset_type}::${it.asset_ref}`] || null;
      let via = null;
      if (!ownerId && it.asset_type === 'stock' && brokerOwner[it.demat]) { ownerId = brokerOwner[it.demat]; via = 'broker'; }
      return { ...it, owner_bucket_id: ownerId, owner_bucket_name: ownerId ? nameOf[ownerId] : null, owned_via: via };
    });
    const categories = [...new Set((incomeCats || []).map(r => r.category).filter(Boolean))].sort();
    res.json({ assets: out, incomeCategories: categories, members });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Bulk layout save ───────────────────────────────────────────────
router.post('/layout', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const { buckets = [], boards = [], layers = [] } = req.body || {};
  const jobs = [];
  for (const b of buckets.slice(0, 300)) {
    jobs.push(supabase.from('bp_buckets').update({
      ...pick(b, ['x', 'y', 'w', 'h', 'board_id', 'layer_id']), updated_at: nowIso(),
    }).eq('id', b.id).eq('user_id', uid));
  }
  for (const b of boards.slice(0, 50)) {
    jobs.push(supabase.from('bp_boards').update({ ...pick(b, ['x', 'y', 'w']), updated_at: nowIso() }).eq('id', b.id).eq('user_id', uid));
  }
  for (const l of layers.slice(0, 200)) {
    jobs.push(supabase.from('bp_layers').update(pick(l, ['height', 'sort_order'])).eq('id', l.id).eq('user_id', uid));
  }
  const results = await Promise.all(jobs);
  const err = results.find(r => r.error);
  if (err) return res.status(500).json({ error: err.error.message });
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════
//  Boards
// ═══════════════════════════════════════════════════════════════════
const DEFAULT_LAYERS = [
  { label: 'This month',  period: 'month',      horizon: 'this_month' },
  { label: 'This year',   period: 'year',       horizon: 'this_year' },
  { label: 'Next year',   period: 'year',       horizon: 'next_year' },
  { label: '2 – 5 years', period: 'multi_year', horizon: 'years_2_5' },
  { label: '5+ years',    period: 'multi_year', horizon: 'beyond_5' },
];
const HORIZONS = ['this_week', 'this_month', 'this_year', 'next_year', 'year_2', 'year_3', 'year_4', 'year_5', 'years_1_5', 'years_2_5', 'beyond_5', 'custom'];
const cleanDate = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
function laneFields(body) {
  const out = pick(body || {}, ['label', 'period', 'height', 'sort_order', 'horizon', 'horizon_from', 'horizon_to']);
  if (out.horizon !== undefined && !HORIZONS.includes(out.horizon)) out.horizon = null;
  if (out.horizon_from !== undefined) out.horizon_from = cleanDate(out.horizon_from);
  if (out.horizon_to !== undefined) out.horizon_to = cleanDate(out.horizon_to);
  if (out.horizon && out.horizon !== 'custom') { out.horizon_from = null; out.horizon_to = null; }
  return out;
}

router.post('/boards', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: 'name is required' });
  const { data: board, error } = await supabase.from('bp_boards').insert({
    user_id: uid, name: b.name, description: b.description || null, color: b.color || 'lime',
    x: num(b.x) || 80, y: num(b.y) || 200, w: num(b.w) || 900,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });

  const layerDefs = Array.isArray(b.layers) && b.layers.length ? b.layers : DEFAULT_LAYERS;
  const { data: layers, error: lErr } = await supabase.from('bp_layers').insert(
    layerDefs.map((l, i) => ({ user_id: uid, board_id: board.id, ...laneFields(l), label: l.label, period: l.period || 'year', height: 150, sort_order: i }))
  ).select();
  if (lErr) return res.status(500).json({ error: lErr.message });
  res.status(201).json({ ...board, layers: layers.sort((a, z) => a.sort_order - z.sort_order) });
});

router.put('/boards/:id', requireAuth, async (req, res) => {
  const { data, error } = await supabase.from('bp_boards')
    .update({ ...pick(req.body, ['name', 'description', 'color', 'x', 'y', 'w']), updated_at: nowIso() })
    .eq('id', req.params.id).eq('user_id', req.user.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete('/boards/:id', requireAuth, async (req, res) => {
  // Buckets inside cascade-delete with the board; links cascade with them.
  const { error } = await supabase.from('bp_boards').delete().eq('id', req.params.id).eq('user_id', req.user.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════
//  Layers
// ═══════════════════════════════════════════════════════════════════
router.post('/layers', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const { board_id, label, period, position, index } = req.body || {};
  if (!board_id || !label) return res.status(400).json({ error: 'board_id and label are required' });
  const { data: existing } = await supabase.from('bp_layers').select('id, sort_order').eq('board_id', board_id).eq('user_id', uid).order('sort_order');
  const list = existing || [];
  // index: insert at this position (lanes keep time order); else top / bottom
  let at = position === 'top' ? 0 : list.length;
  if (Number.isInteger(index)) at = Math.max(0, Math.min(list.length, index));
  // Re-number everything after the insertion point so order stays 0..n
  await Promise.all(list.map((l, i) => {
    const want = i < at ? i : i + 1;
    return l.sort_order === want ? null : supabase.from('bp_layers').update({ sort_order: want }).eq('id', l.id);
  }).filter(Boolean));
  const { data, error } = await supabase.from('bp_layers').insert({
    user_id: uid, board_id, ...laneFields(req.body), label, period: period || 'year', height: 150, sort_order: at,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

router.put('/layers/:id', requireAuth, async (req, res) => {
  const { data, error } = await supabase.from('bp_layers')
    .update(laneFields(req.body))
    .eq('id', req.params.id).eq('user_id', req.user.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete('/layers/:id', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const { count } = await supabase.from('bp_buckets').select('id', { count: 'exact', head: true })
    .eq('layer_id', req.params.id).eq('user_id', uid);
  if (count > 0) return res.status(409).json({ error: `Move or delete the ${count} bucket(s) in this layer first.` });
  const { error } = await supabase.from('bp_layers').delete().eq('id', req.params.id).eq('user_id', uid);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════
//  Buckets
// ═══════════════════════════════════════════════════════════════════
const BUCKET_FIELDS = ['name', 'icon', 'color', 'recurrence_day', 'recurrence_month', 'target_amount', 'target_date', 'recurrence', 'cycle_start', 'manual_value',
  'income_source', 'income_category', 'expected_amount', 'x', 'y', 'w', 'h', 'board_id', 'layer_id', 'kind', 'status'];

function cleanBucket(body) {
  const b = pick(body || {}, BUCKET_FIELDS);
  if (b.name !== undefined && b.name !== null && !isEnc(b.name)) b.name = String(b.name).slice(0, 120);
  const sig = nameSignals(body?.signals); if (sig) b.signals = sig;     // public words of an encrypted name
  for (const k of ['target_amount', 'manual_value', 'expected_amount']) if (b[k] !== undefined) b[k] = b[k] === '' || b[k] === null ? null : num(b[k]);
  if (b.target_date === '') b.target_date = null;
  if (b.recurrence && !['none', 'weekly', 'monthly', 'yearly'].includes(b.recurrence)) b.recurrence = 'none';
  const int = (v, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  if (b.recurrence_day !== undefined) b.recurrence_day = b.recurrence_day === '' ? null : int(b.recurrence_day, 0, 31);
  if (b.recurrence_month !== undefined) b.recurrence_month = b.recurrence_month === '' ? null : int(b.recurrence_month, 1, 12);
  if (b.recurrence === 'none') { b.recurrence_day = null; b.recurrence_month = null; }
  if (b.color !== undefined && b.color !== null && !/^[a-z_]{2,20}$/.test(b.color)) b.color = null;
  if (b.kind && !['goal', 'income'].includes(b.kind)) b.kind = 'goal';
  if (b.kind === 'income') { b.board_id = null; b.layer_id = null; }
  // Emergency fund settings: base 'salary' (months x last salary) or 'manual'
  if (body && body.special_cfg && typeof body.special_cfg === 'object') {
    const c = body.special_cfg;
    b.special_cfg = { base: c.base === 'manual' ? 'manual' : 'salary', months: int(c.months, 1, 36) || 6 };
  }
  return b;
}

router.post('/buckets', requireAuth, async (req, res) => {
  const b = cleanBucket(req.body);
  if (!b.name) return res.status(400).json({ error: 'name is required' });
  const { data, error } = await supabase.from('bp_buckets').insert({
    user_id: req.user.id, kind: 'goal', status: 'open', recurrence: 'none', ...b,
    cycle_start: b.recurrence && b.recurrence !== 'none' ? (b.cycle_start || today()) : null,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

// Monthly expenses card detail: this month's spend groups (no EMIs, SIPs or investments) and recent expenses
router.get('/expenses', requireAuth, async (req, res) => {
  try {
    const mo = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 7);
    const f = await require('../services/moneyflow').monthFlow(req.user.id, mo, { light: true, items: true });
    const sp = spendOnly(f);
    res.json({ month: mo, basis: f.expected_basis, actual: sp.actual, expected: sp.expected, groups: sp.groups, items: sp.items.slice(0, 40) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/buckets/:id', requireAuth, async (req, res) => {
  const b = cleanBucket(req.body);
  delete b.status; // status changes go through complete / reopen
  // A special goal's target and date belong to its module (e.g. the Retirement planner)
  const { data: cur0 } = await supabase.from('bp_buckets').select('special_kind').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
  if (cur0?.special_kind === 'retirement') { delete b.target_amount; delete b.target_date; delete b.recurrence; }
  if (b.recurrence && b.recurrence !== 'none' && b.cycle_start === undefined) {
    const { data: cur } = await supabase.from('bp_buckets').select('cycle_start').eq('id', req.params.id).single();
    if (!cur?.cycle_start) b.cycle_start = today();
  }
  const { data, error } = await supabase.from('bp_buckets').update({ ...b, updated_at: nowIso() })
    .eq('id', req.params.id).eq('user_id', req.user.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete('/buckets/:id', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const { data: files } = await supabase.from('bp_attachments').select('storage_path').eq('bucket_id', req.params.id).eq('user_id', uid);
  if (files?.length) await supabase.storage.from(FILE_BUCKET).remove(files.map(f => f.storage_path)).catch(() => {});
  const { error } = await supabase.from('bp_buckets').delete().eq('id', req.params.id).eq('user_id', uid);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

async function systemComment(uid, bucketId, body) {
  await supabase.from('bp_comments').insert({ user_id: uid, bucket_id: bucketId, body, is_system: true });
}

router.post('/buckets/:id/complete', requireAuth, async (req, res) => {
  const { data, error } = await supabase.from('bp_buckets')
    .update({ status: 'completed', completed_at: nowIso(), updated_at: nowIso() })
    .eq('id', req.params.id).eq('user_id', req.user.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  await systemComment(req.user.id, data.id, 'Goal marked as completed.');
  res.json(data);
});

router.post('/buckets/:id/reopen', requireAuth, async (req, res) => {
  const { data, error } = await supabase.from('bp_buckets')
    .update({ status: 'inprogress', completed_at: null, updated_at: nowIso() })
    .eq('id', req.params.id).eq('user_id', req.user.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  await systemComment(req.user.id, data.id, 'Goal reopened.');
  res.json(data);
});

// Recurring goal: close the current cycle and start the next one
router.post('/buckets/:id/cycle', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const { data: b, error } = await supabase.from('bp_buckets').select('*').eq('id', req.params.id).eq('user_id', uid).single();
  if (error || !b) return res.status(404).json({ error: 'Bucket not found' });
  const achieved = num(req.body?.achieved);
  const fmt = (v) => '₹' + Math.round(v).toLocaleString('en-IN');
  await systemComment(uid, b.id,
    `Cycle ${b.cycle_start || ''} → ${today()} closed: ${fmt(achieved)} of ${fmt(num(b.target_amount))}${req.body?.note ? ' — ' + req.body.note : ''}`);
  // EMI: the instalment paid this cycle moves into the loan goal outside the box
  let loanPaid = null;
  if (b.is_emi && b.emi_loan_id) {
    const paid = achieved > 0 ? achieved : num(b.target_amount);
    const { data: loan } = await supabase.from('bp_buckets').select('id, manual_value, target_amount, name')
      .eq('id', b.emi_loan_id).eq('user_id', uid).maybeSingle();
    if (loan && paid > 0) {
      const total = round2(num(loan.manual_value) + paid);
      await supabase.from('bp_buckets').update({ manual_value: total, status: 'inprogress', updated_at: nowIso() })
        .eq('id', loan.id).eq('user_id', uid);
      await systemComment(uid, loan.id, `EMI ${fmt(paid)} paid from “${b.name}” — total paid ${fmt(total)} of ${fmt(num(loan.target_amount))}`);
      loanPaid = { loan_id: loan.id, paid, total };
    }
  }
  const { data, error: uErr } = await supabase.from('bp_buckets')
    .update({ cycle_start: today(), manual_value: 0, updated_at: nowIso() })
    .eq('id', b.id).eq('user_id', uid).select().single();
  if (uErr) return res.status(500).json({ error: uErr.message });
  res.json({ ...data, loanPaid });
});

// ── EMI on/off: creates (or removes) the loan goal outside the box ──
router.post('/buckets/:id/emi', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const { enabled, loan_amount, loan_name, loan_paid, x, y } = req.body || {};
  const { data: b } = await supabase.from('bp_buckets').select('*').eq('id', req.params.id).eq('user_id', uid).maybeSingle();
  if (!b) return res.status(404).json({ error: 'Goal not found' });
  if (b.kind !== 'goal' || b.is_loan) return res.status(400).json({ error: 'Only a goal can be an EMI' });

  if (!enabled) {
    if (b.emi_loan_id) await supabase.from('bp_buckets').delete().eq('id', b.emi_loan_id).eq('user_id', uid).eq('is_loan', true);
    const { data } = await supabase.from('bp_buckets').update({ is_emi: false, emi_loan_id: null, updated_at: nowIso() })
      .eq('id', b.id).eq('user_id', uid).select().single();
    return res.json(data);
  }

  if (!(num(loan_amount) > 0)) return res.status(400).json({ error: 'Enter the total loan amount' });
  let loanId = b.emi_loan_id;
  if (loanId) {
    await supabase.from('bp_buckets').update({
      name: (loan_name || '').trim() || `${b.name} — loan`, target_amount: num(loan_amount),
      ...(loan_paid !== undefined && loan_paid !== '' ? { manual_value: num(loan_paid) } : {}), updated_at: nowIso(),
    }).eq('id', loanId).eq('user_id', uid);
  } else {
    const { data: loan, error } = await supabase.from('bp_buckets').insert({
      user_id: uid, kind: 'goal', is_loan: true, status: 'inprogress', recurrence: 'none',
      name: (loan_name || '').trim() || `${b.name} — loan`, color: b.color || 'slate',
      target_amount: num(loan_amount), manual_value: num(loan_paid), target_date: b.target_date || null,
      board_id: null, layer_id: null, x: Math.round(num(x)), y: Math.round(num(y)), w: 230, h: 112,
    }).select().single();
    if (error) return res.status(500).json({ error: error.message });
    loanId = loan.id;
    await supabase.from('bp_links').insert({ user_id: uid, from_bucket_id: b.id, to_bucket_id: loanId, link_type: 'emi', label: null });
  }
  const { data, error: uErr } = await supabase.from('bp_buckets').update({
    is_emi: true, emi_loan_id: loanId,
    recurrence: b.recurrence === 'none' ? 'monthly' : b.recurrence,
    recurrence_day: b.recurrence === 'none' ? (b.recurrence_day || 5) : b.recurrence_day,
    cycle_start: b.cycle_start || today(), updated_at: nowIso(),
  }).eq('id', b.id).eq('user_id', uid).select().single();
  if (uErr) return res.status(500).json({ error: uErr.message });
  res.json(data);
});

// ── Asset mapping ──────────────────────────────────────────────────
router.post('/buckets/:id/assets', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const bucketId = req.params.id;
  const { asset_type, asset_ref, asset_label } = req.body || {};
  if (!['stock', 'broker', 'mf', 'fd', 'rd', 'nps'].includes(asset_type) || !asset_ref)
    return res.status(400).json({ error: 'Valid asset_type and asset_ref are required' });

  const { data: bucket } = await supabase.from('bp_buckets').select('id, kind').eq('id', bucketId).eq('user_id', uid).maybeSingle();
  if (!bucket) return res.status(404).json({ error: 'Bucket not found' });
  if (bucket.kind === 'income') return res.status(400).json({ error: 'Income buckets cannot hold assets.' });

  const { data: mine } = await supabase.from('bp_bucket_assets').select('id, bucket_id, asset_type, asset_ref').eq('user_id', uid);
  const { data: names } = await supabase.from('bp_buckets').select('id, name').eq('user_id', uid);
  const nameOf = Object.fromEntries((names || []).map(n => [n.id, n.name]));
  const rows = mine || [];

  const same = rows.find(r => r.asset_type === asset_type && r.asset_ref === asset_ref);
  if (same) {
    if (same.bucket_id === bucketId) return res.status(409).json({ error: 'Already mapped to this bucket.' });
    return res.status(409).json({ error: `Already mapped to "${nameOf[same.bucket_id] || 'another bucket'}". One asset can fund only one goal.` });
  }

  let absorb = [];
  if (asset_type === 'stock') {
    const demat = stockBrokerKey(asset_ref);
    const brokerRow = rows.find(r => r.asset_type === 'broker' && r.asset_ref === demat);
    if (brokerRow) return res.status(409).json({
      error: brokerRow.bucket_id === bucketId
        ? 'This stock is already covered by the broker mapped to this bucket.'
        : `Its whole broker account is mapped to "${nameOf[brokerRow.bucket_id] || 'another bucket'}".`,
    });
  }
  if (asset_type === 'broker') {
    const stockRows = rows.filter(r => r.asset_type === 'stock' && stockBrokerKey(r.asset_ref) === asset_ref);
    const elsewhere = stockRows.filter(r => r.bucket_id !== bucketId);
    if (elsewhere.length) return res.status(409).json({
      error: `${elsewhere.length} stock(s) from this broker are already mapped to "${nameOf[elsewhere[0].bucket_id] || 'another bucket'}". Unmap them first.`,
    });
    absorb = stockRows.map(r => r.id); // same-bucket single stocks are replaced by the broker roll-up
  }

  if (absorb.length) await supabase.from('bp_bucket_assets').delete().in('id', absorb).eq('user_id', uid);

  const { data, error } = await supabase.from('bp_bucket_assets').insert({
    user_id: uid, bucket_id: bucketId, asset_type, asset_ref, asset_label: asset_label || null,
  }).select().single();
  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'This asset is already mapped to another bucket.' });
    return res.status(500).json({ error: error.message });
  }
  await supabase.from('bp_buckets').update({ status: 'inprogress', updated_at: nowIso() })
    .eq('id', bucketId).eq('user_id', uid).eq('status', 'open');
  res.status(201).json({ ...data, absorbed: absorb.length });
});

router.delete('/buckets/:id/assets/:assetId', requireAuth, async (req, res) => {
  const { error } = await supabase.from('bp_bucket_assets').delete()
    .eq('id', req.params.assetId).eq('bucket_id', req.params.id).eq('user_id', req.user.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════
//  Links
// ═══════════════════════════════════════════════════════════════════
router.post('/links', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const { from_bucket_id, to_bucket_id, to_board_id, link_type, label, amount } = req.body || {};
  if (!from_bucket_id || (!to_bucket_id && !to_board_id)) return res.status(400).json({ error: 'from_bucket_id and a target are required' });
  if (from_bucket_id === to_bucket_id) return res.status(400).json({ error: 'A bucket cannot link to itself.' });

  const { data: existing } = await supabase.from('bp_links').select('id').eq('user_id', uid)
    .eq('from_bucket_id', from_bucket_id)
    [to_bucket_id ? 'eq' : 'is']('to_bucket_id', to_bucket_id || null)
    [to_board_id ? 'eq' : 'is']('to_board_id', to_board_id || null).maybeSingle();
  if (existing) return res.status(409).json({ error: 'These are already linked.' });

  const { data: from } = await supabase.from('bp_buckets').select('kind').eq('id', from_bucket_id).eq('user_id', uid).maybeSingle();
  if (!from) return res.status(404).json({ error: 'Source bucket not found' });

  const { data, error } = await supabase.from('bp_links').insert({
    user_id: uid, from_bucket_id, to_bucket_id: to_bucket_id || null, to_board_id: to_board_id || null,
    link_type: link_type || (from.kind === 'income' ? 'funds' : 'backup'),
    label: label || null, amount: amount === undefined || amount === '' ? null : num(amount),
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

router.put('/links/:id', requireAuth, async (req, res) => {
  const body = pick(req.body, ['link_type', 'label', 'amount']);
  if (body.amount !== undefined) body.amount = body.amount === '' || body.amount === null ? null : num(body.amount);
  const { data, error } = await supabase.from('bp_links').update(body)
    .eq('id', req.params.id).eq('user_id', req.user.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete('/links/:id', requireAuth, async (req, res) => {
  const { error } = await supabase.from('bp_links').delete().eq('id', req.params.id).eq('user_id', req.user.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════
//  Comments & attachments
// ═══════════════════════════════════════════════════════════════════
router.get('/buckets/:id/notes', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const [c, a] = await Promise.all([
    supabase.from('bp_comments').select('*').eq('bucket_id', req.params.id).eq('user_id', uid).order('created_at', { ascending: false }),
    supabase.from('bp_attachments').select('*').eq('bucket_id', req.params.id).eq('user_id', uid).order('created_at', { ascending: false }),
  ]);
  if (c.error || a.error) return res.status(500).json({ error: (c.error || a.error).message });
  res.json({ comments: c.data || [], attachments: a.data || [] });
});

router.post('/buckets/:id/comments', requireAuth, async (req, res) => {
  const raw = req.body?.body || '';
  const body = isEnc(raw) ? (raw.length <= 16000 ? raw : '') : raw.trim().slice(0, 4000);
  if (!body) return res.status(400).json({ error: 'Comment is empty' });
  const { data: owns } = await supabase.from('bp_buckets').select('id').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
  if (!owns) return res.status(404).json({ error: 'Bucket not found' });
  const { data, error } = await supabase.from('bp_comments').insert({
    user_id: req.user.id, bucket_id: req.params.id, body,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

router.delete('/comments/:id', requireAuth, async (req, res) => {
  const { error } = await supabase.from('bp_comments').delete().eq('id', req.params.id).eq('user_id', req.user.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

let fileBucketReady = false;
async function ensureFileBucket() {
  if (fileBucketReady) return;
  const { error } = await supabase.storage.createBucket(FILE_BUCKET, { public: false });
  if (!error || /already exists|duplicate/i.test(error.message)) fileBucketReady = true;
}

router.post('/buckets/:id/attachments', requireAuth, upload.single('file'), async (req, res) => {
  const uid = req.user.id;
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const { data: owns } = await supabase.from('bp_buckets').select('id').eq('id', req.params.id).eq('user_id', uid).maybeSingle();
  if (!owns) return res.status(404).json({ error: 'Bucket not found' });

  await ensureFileBucket();
  const safeName = req.file.originalname.replace(/[^\w.\-]+/g, '_').slice(-120);
  const path = `${uid}/${req.params.id}/${Date.now()}_${safeName}`;
  const { error: upErr } = await supabase.storage.from(FILE_BUCKET).upload(path, req.file.buffer, {
    contentType: req.file.mimetype, upsert: false,
  });
  if (upErr) return res.status(500).json({ error: `Upload failed: ${upErr.message}` });

  const { data, error } = await supabase.from('bp_attachments').insert({
    user_id: uid, bucket_id: req.params.id, file_name: req.file.originalname,
    mime_type: req.file.mimetype, size_bytes: req.file.size, storage_path: path,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

router.get('/attachments/:id/url', requireAuth, async (req, res) => {
  const { data: a } = await supabase.from('bp_attachments').select('storage_path, file_name')
    .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
  if (!a) return res.status(404).json({ error: 'Attachment not found' });
  const { data, error } = await supabase.storage.from(FILE_BUCKET).createSignedUrl(a.storage_path, 300);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ url: data.signedUrl, file_name: a.file_name });
});

router.delete('/attachments/:id', requireAuth, async (req, res) => {
  const uid = req.user.id;
  const { data: a } = await supabase.from('bp_attachments').select('storage_path').eq('id', req.params.id).eq('user_id', uid).maybeSingle();
  if (!a) return res.status(404).json({ error: 'Attachment not found' });
  await supabase.storage.from(FILE_BUCKET).remove([a.storage_path]).catch(() => {});
  const { error } = await supabase.from('bp_attachments').delete().eq('id', req.params.id).eq('user_id', uid);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

module.exports = router;
module.exports.loadUniverse = loadUniverse;
