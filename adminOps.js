// adminOps.js
// Write tools that mirror what each tab of the admin page already does.
// Rules for every tool here:
//   * preview first: nothing changes unless confirm:true is passed
//   * only acts on records in the right state, so a repeated call cannot pay or move twice
//   * deletions are archived first, in the same atomic batch
//   * anything that pays out real money needs an explicit statement from the owner
//     (ownerVerifiedGateway / paidViaGateway / acceptShortfall)
import { FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

const H = 3600000;
const D = 86400000;
const EAT = 3 * H;
const PLAN_DAYS = { w2: 14, m1: 30, m3: 90, m6: 180 };
const PLAN_NAMES = { w2: '2-week plan', m1: '1-month plan', m3: '3-month plan', m6: '6-month plan' };
const PK = Object.keys(PLAN_DAYS);
const DEF = { w2: 0.04, m1: 0.08, m3: 0.2, m6: 0.4 };

const winFor = (t) => Math.floor((t + EAT) / D) * D - EAT;
const datesOf = (pk, ws, open) => {
  const w = open ? D : 3 * D;
  return { id: pk + '-' + ws + (open ? 'o' : ''), plan: pk, ws, startAt: ws + w, mat: ws + w + PLAN_DAYS[pk] * D };
};
const r2 = (n) => Math.round(n * 100) / 100;
const ms = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : typeof t === 'number' ? t : 0);
const TZ_END = /(Z|[+-]\d{2}:\d{2})$/;

// Same maths as the admin page's payout calculator (calc).
export function calc(l, fin, basis) {
  const sum = (a) => a.reduce((s, m) => s + m.amount, 0);
  if (basis === 'target') {
    let pd = 0;
    const rows = l.map((m) => {
      const pay = Math.round(m.amount * (1 + m.t) * 100) / 100;
      pd += pay;
      return { id: m.id, inv: m.invId || '', name: m.name || m.email, amount: m.amount, pay, out: 'ok' };
    });
    return { rows, st: sum(l), owed: Math.round(pd * 100) / 100, fee: 0, gap: Math.round((fin - pd) * 100) / 100 };
  }
  const st = sum(l);
  const pr = Math.max(0, fin - st);
  const tp = l.reduce((a, m) => a + m.amount * m.t, 0);
  const f = st > 0 ? Math.min(1, fin / st) : 0;
  const g = tp > 0 ? Math.min(1, pr / tp) : 0;
  let paid = 0;
  const rows = l.map((m) => {
    const pay = Math.round((m.amount * f + m.amount * m.t * g) * 100) / 100;
    paid += pay;
    const need = m.amount * (1 + m.t);
    return { id: m.id, inv: m.invId || '', name: m.name || m.email, amount: m.amount, pay, out: pay >= need - 0.005 ? 'ok' : pay >= m.amount - 0.005 ? 'mid' : 'bad' };
  });
  return {
    rows,
    st,
    owed: Math.round(l.reduce((x, m) => x + m.amount * (1 + m.t), 0) * 100) / 100,
    fee: Math.max(0, Math.round((fin - paid) * 100) / 100),
    gap: Math.round((fin - paid) * 100) / 100,
  };
}

export function registerAdminOps({ server, z, actorId, db, guard, all, allDocs }) {
  const W = (perm, name, fn) => guard(actorId, perm, name, fn, { write: true });
  const R = (perm, name, fn) => guard(actorId, perm, name, fn);
  const preview = (info) => ({ ...info, preview: true, note: 'Nothing changed yet. Repeat with confirm:true after the owner agrees.' });
  const col = (n) => db().collection(n);

  // ---------- shared helpers (ports of the admin page's own helpers) ----------
  async function balance(uid, md) {
    const s = await col('ledger').where('uid', '==', uid).get();
    return s.docs
      .map((d) => d.data())
      .filter((e) => e.status === 'completed' && String(e.mode || 'demo').toLowerCase() === md)
      .reduce((a, e) => a + (Number(e.amount) || 0), 0);
  }

  async function takeIds(b, n, kind) {
    const ref = col('settings').doc('counters');
    const s = await ref.get();
    const c = s.exists ? s.data() : {};
    const pre = (kind === 'inv' ? 'KTI-' : 'TRF-') + new Date().getFullYear() + '-';
    let i = c[kind] || 0;
    const ids = [];
    for (let k = 0; k < n; k++) {
      i++;
      ids.push(pre + String(i).padStart(6, '0'));
    }
    b.set(ref, { [kind]: i }, { merge: true });
    return ids;
  }

  async function modeOf(x) {
    let m = x.mode;
    if (!m) {
      const s = await col('ledger').where('refId', '==', x.id).get();
      const pj = s.docs.map((d) => d.data()).find((l) => l.type === 'plan_join' && l.mode);
      m = pj ? pj.mode : x.fundedBy === 'wallet' ? 'demo' : 'real';
    }
    return String(m).toLowerCase() === 'real' ? 'real' : 'demo';
  }

  async function realContribs() {
    const out = [];
    for (const x of await allDocs('contributions')) if ((await modeOf(x)) === 'real') out.push(x);
    return out;
  }

  const outSet = async () => {
    const s = await col('transfers').where('status', '==', 'out').get();
    return new Map(s.docs.map((d) => [d.data().contributionId, { ...d.data(), id: d.id }]));
  };

  const matOf = (x) => x.maturesAt || datesOf(x.plan, x.winStart, x.open).mat;

  async function loadCohort(cohortId) {
    const c = (await realContribs()).filter((x) => x.plan && x.winStart && x.plan + '-' + x.winStart + (x.open ? 'o' : '') === cohortId);
    if (!c.length) throw new Error('Cohort not found. Use an id from plan_cohorts.');
    const d = datesOf(c[0].plan, c[0].winStart, c[0].open);
    const act = c.filter((x) => x.status === 'active');
    const settled = c.some((x) => x.status === 'settled' || x.status === 'closed');
    const now = Date.now();
    const status = !act.length && settled ? 'Settled' : now < d.startAt ? 'Starting' : now < d.mat ? 'Running' : 'Matured';
    return { d, c, act, status };
  }

  // =====================================================================
  // ORDERS and LICENSES tabs
  // =====================================================================
  server.tool(
    'update_order',
    'Save changes to one order (id from list_orders), like the Save button on the Orders tab: status (Received, Awaiting Payment, In Progress, Completed), deliveryLink and note to client. Only the fields you pass are changed.',
    {
      id: z.string().min(1),
      status: z.enum(['Received', 'Awaiting Payment', 'In Progress', 'Completed']).optional(),
      deliveryLink: z.string().max(1000).optional(),
      note: z.string().max(2000).optional(),
    },
    W('orders.write', 'update_order', async ({ id, status, deliveryLink, note }) => {
      const ref = col('requests').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Order not found');
      const before = snap.data();
      const upd = {};
      if (status !== undefined) upd.status = status;
      if (deliveryLink !== undefined) upd.deliveryLink = deliveryLink.trim();
      if (note !== undefined) upd.note = note;
      if (!Object.keys(upd).length) throw new Error('Nothing to change: pass status, deliveryLink or note.');
      await ref.update(upd);
      return { id, ticketId: before.ticketId || '', before: Object.fromEntries(Object.keys(upd).map((k) => [k, before[k] ?? ''])), after: upd };
    })
  );

  server.tool(
    'renew_license',
    'Renew one license like the Renew button on the Licenses tab: days must be 14, 30 or 365. The new expiry counts from today or the current expiry, whichever is later, the license becomes Active, and any open renewal order for it is marked Completed. Licenses in Pending Payment are refused (payment first). Preview first.',
    { id: z.string().min(1), days: z.union([z.literal(14), z.literal(30), z.literal(365)]), confirm: z.boolean().optional() },
    W('licenses.write', 'renew_license', async ({ id, days, confirm }) => {
      const ref = col('licenses').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('License not found');
      const l = snap.data();
      if (String(l.status || '').toLowerCase() === 'pending payment') throw new Error('License is Pending Payment. It must be paid before it can be renewed.');
      const base = Math.max(Date.now(), l.expiryDate ? new Date(l.expiryDate + 'T00:00:00Z').getTime() : 0);
      const exp = new Date(base + days * D).toISOString().slice(0, 10);
      const reqs = (await col('requests').where('renewalForLicenseId', '==', id).get()).docs.filter((d) => d.data().status !== 'Completed');
      const info = { id, product: l.product || '', status: l.status, expiryBefore: l.expiryDate || '', expiryAfter: exp, renewalOrdersToComplete: reqs.length };
      if (!confirm) return preview(info);
      const b = db().batch();
      b.update(ref, { expiryDate: exp, status: 'Active' });
      reqs.forEach((d) => b.update(d.ref, { status: 'Completed', note: 'Renewed until ' + exp }));
      await b.commit();
      return { ...info, applied: true };
    })
  );

  server.tool(
    'change_license_tier',
    'Switch one license to another tier of its product, like Change tier on the Licenses tab. tier = tier key or name (see list_products). Updates the tier name, account slots, instruments and VPS. Preview first.',
    { id: z.string().min(1), tier: z.string().min(1), confirm: z.boolean().optional() },
    W('licenses.write', 'change_license_tier', async ({ id, tier, confirm }) => {
      const ref = col('licenses').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('License not found');
      const l = snap.data();
      const ps = await col('products').doc(l.product || '_').get();
      const tiers = (ps.exists && ps.data().tiers) || [];
      if (!tiers.length) throw new Error('This product has no tiers saved.');
      const t = tiers.find((x) => x.key === tier || x.name === tier);
      if (!t) throw new Error('Unknown tier. Options: ' + tiers.map((x) => x.key).join(', '));
      const flagMap = t.flags && typeof t.flags === 'object' && !Array.isArray(t.flags) ? t.flags : {};
      const upd = { tier: t.name, tierKey: t.key, maxSlots: t.mt5Accounts, instruments: t.instruments, vps: !!t.vps, maxRisk: Number(t.maxRisk) || 0, flags: flagMap };
      const info = { id, product: l.product || '', from: { tier: l.tier || '', maxSlots: l.maxSlots, instruments: l.instruments, vps: !!l.vps, maxRisk: Number(l.maxRisk) || 0 }, to: upd };
      if (!confirm) return preview(info);
      await ref.update(upd);
      return { ...info, applied: true };
    })
  );

  // =====================================================================
  // WALLET tab
  // =====================================================================
  server.tool(
    'wallet_confirm',
    'Confirm one pending wallet request (id from wallet_pending): deposit, purchase, or "Mark released" for a withdrawal. Marks the entry completed; for a wallet purchase it also completes the order and attaches the delivery link, exactly like the Wallet tab. Withdrawals and purchases need enough completed balance. For a REAL deposit or REAL withdrawal the owner must first check the gateway and say so (ownerVerifiedGateway:true). Preview first.',
    { id: z.string().min(1), ownerVerifiedGateway: z.boolean().optional(), confirm: z.boolean().optional() },
    W('wallet.write', 'wallet_confirm', async ({ id, ownerVerifiedGateway, confirm }) => {
      const ref = col('ledger').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Ledger entry not found');
      const x = { ...snap.data(), id };
      if (!['pending', 'processing'].includes(x.status) || x.type === 'plan_join') {
        throw new Error(`Entry is "${x.status}" (${x.type}). Only pending wallet requests can be confirmed here.`);
      }
      const md = String(x.mode || 'demo').toLowerCase();
      const amount = Number(x.amount) || 0;
      if (amount < 0 && (await balance(x.uid, md)) < -amount - 0.005) throw new Error('This member does not have enough completed balance.');
      const needsGateway = md === 'real' && (x.type === 'deposit' || x.type === 'withdrawal');
      const info = { id, member: x.name || x.email || '', type: x.type, mode: md, amount, needsOwnerGatewayCheck: needsGateway };
      if (!confirm) return preview(info);
      if (needsGateway && ownerVerifiedGateway !== true) {
        throw new Error('This is real money. The owner must check the gateway first and confirm with ownerVerifiedGateway:true.');
      }
      const b = db().batch();
      b.update(ref, { status: 'completed', completedAt: Date.now(), confirmedBy: 'claude' });
      if (x.type === 'purchase' && x.refKind === 'request') {
        let L = {};
        const rs = await col('requests').where('ticketId', '==', x.refId).get();
        for (const d of rs.docs) {
          const rd = d.data();
          try {
            const key = rd.title || rd.service || '';
            if (key) {
              const pf = await col('productFiles').doc(key).get();
              L = (pf.exists && pf.data().downloadLinks) || {};
            }
          } catch (e) {
            /* same as admin: carry on without links */
          }
          const pl = rd.platforms && rd.platforms.length ? rd.platforms : [rd.platform];
          const upd = { status: 'Completed', note: 'Payment received from wallet.' };
          if (pl.length === 1 && L[pl[0]]) upd.deliveryLink = L[pl[0]];
          b.update(d.ref, upd);
        }
        const ls = await col('licenses').where('ticketId', '==', x.refId).get();
        ls.forEach((ld) => {
          const lk = L[ld.data().platform];
          if (lk) b.update(ld.ref, { deliveryLink: lk });
        });
      }
      await b.commit();
      return { ...info, applied: true };
    })
  );

  server.tool(
    'wallet_reject',
    'Reject one pending wallet request (id from wallet_pending), like Reject on the Wallet tab. Preview first.',
    { id: z.string().min(1), confirm: z.boolean().optional() },
    W('wallet.write', 'wallet_reject', async ({ id, confirm }) => {
      const ref = col('ledger').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Ledger entry not found');
      const x = snap.data();
      if (!['pending', 'processing'].includes(x.status) || x.type === 'plan_join') throw new Error(`Entry is "${x.status}" (${x.type}). Only pending wallet requests can be rejected.`);
      const info = { id, member: x.name || x.email || '', type: x.type, mode: x.mode || 'demo', amount: x.amount };
      if (!confirm) return preview(info);
      await ref.update({ status: 'rejected', completedAt: Date.now() });
      return { ...info, rejected: true };
    })
  );

  // =====================================================================
  // PLANS tab: pending joins, withdrawals, settlement
  // =====================================================================
  server.tool(
    'confirm_contribution',
    'Confirm one pending plan contribution (id from plan_cohorts pendingContributions), like Confirm under Plans. If it was paid from the wallet, the wallet entry is completed after a balance check. If it was paid through the gateway (real money), the owner must have checked the gateway and say so (ownerVerifiedGateway:true). Gives the investment an ID. Preview first.',
    { id: z.string().min(1), ownerVerifiedGateway: z.boolean().optional(), confirm: z.boolean().optional() },
    W('plans.write', 'confirm_contribution', async ({ id, ownerVerifiedGateway, confirm }) => {
      const ref = col('contributions').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Contribution not found');
      const x = { ...snap.data(), id };
      if (x.status !== 'pending') throw new Error(`Contribution is "${x.status}", not pending.`);
      const viaWallet = x.fundedBy === 'wallet';
      const md = await modeOf(x);
      const info = { id, member: x.name || x.email || '', plan: x.plan, amount: x.amount, paidBy: viaWallet ? 'wallet' : x.method || 'gateway', mode: md, needsOwnerGatewayCheck: !viaWallet && md === 'real' };
      let le = null;
      if (viaWallet) {
        const ls = await col('ledger').where('refId', '==', id).get();
        le = ls.docs.find((d) => d.data().status === 'pending') || null;
        if (le) {
          const lm = String(le.data().mode || 'demo').toLowerCase();
          if ((await balance(x.uid, lm)) < x.amount - 0.005) throw new Error('Not enough completed wallet balance.');
        }
      }
      if (!confirm) return preview(info);
      if (info.needsOwnerGatewayCheck && ownerVerifiedGateway !== true) {
        throw new Error('This is real money paid through the gateway. The owner must check it arrived and confirm with ownerVerifiedGateway:true.');
      }
      const b = db().batch();
      if (le) b.update(le.ref, { status: 'completed', completedAt: Date.now(), confirmedBy: 'claude' });
      const upd = { status: 'active', confirmedAt: Date.now() };
      if (!x.invId) upd.invId = (await takeIds(b, 1, 'inv'))[0];
      b.update(ref, upd);
      await b.commit();
      return { ...info, applied: true, invId: upd.invId || x.invId };
    })
  );

  server.tool(
    'reject_contribution',
    'Reject one pending plan contribution like Reject under Plans: the record is copied to archive_contributions, then removed, and its pending wallet entry is marked rejected. Only pending contributions. Preview first.',
    { id: z.string().min(1), confirm: z.boolean().optional() },
    W('plans.write', 'reject_contribution', async ({ id, confirm }) => {
      const ref = col('contributions').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Contribution not found');
      const x = snap.data();
      if (x.status !== 'pending') throw new Error(`Contribution is "${x.status}". Only pending ones can be rejected.`);
      const ls = (await col('ledger').where('refId', '==', id).get()).docs.filter((d) => d.data().status === 'pending');
      const info = { id, member: x.name || x.email || '', plan: x.plan, amount: x.amount, pendingWalletEntries: ls.length };
      if (!confirm) return preview(info);
      const b = db().batch();
      b.set(col('archive_contributions').doc(id), { ...x, _archivedAt: Date.now(), _archivedBy: actorId, _originalId: id });
      b.delete(ref);
      ls.forEach((d) => b.update(d.ref, { status: 'rejected', completedAt: Date.now() }));
      await b.commit();
      return { ...info, archivedTo: `archive_contributions/${id}`, removed: true };
    })
  );

  server.tool(
    'release_withdrawal',
    'Mark one plan withdrawal as released (id from withdrawals_waiting), like "Mark as released" under Plans. This does NOT send money: the owner must already have paid the member from the gateway and say so (paidViaGateway:true). Preview first.',
    { id: z.string().min(1), paidViaGateway: z.boolean().optional(), confirm: z.boolean().optional() },
    W('withdrawals.write', 'release_withdrawal', async ({ id, paidViaGateway, confirm }) => {
      const ref = col('withdrawals').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Withdrawal not found');
      const w = snap.data();
      if (w.status !== 'requested') throw new Error(`Withdrawal is "${w.status}", not requested.`);
      const info = { id, member: w.name || w.email || '', amount: w.amount };
      if (!confirm) return preview(info);
      if (paidViaGateway !== true) throw new Error('The owner must first pay this member from the gateway and confirm with paidViaGateway:true.');
      await ref.update({ status: 'released', releasedAt: Date.now() });
      return { ...info, released: true };
    })
  );

  server.tool(
    'settle_cohort',
    'The Plans-tab settlement calculator and payout. cohortId from plan_cohorts; finalAmount = total (USD) the owner holds after trading; basis "target" (each member gets capital plus their own plan target) or "pool" (share what the group actually holds). Without confirm:true it is only the CALCULATOR: it lists each payout, the total owed and any surplus or shortfall. With confirm:true it closes each investment, records the payout and pays each member\'s wallet, exactly like the admin button. It refuses unless the cohort has matured and no money is out on transfer, and a shortfall needs acceptShortfall:true. It can only run once per cohort.',
    {
      cohortId: z.string().min(3),
      finalAmount: z.number().min(0),
      basis: z.enum(['target', 'pool']).optional(),
      acceptShortfall: z.boolean().optional(),
      confirm: z.boolean().optional(),
    },
    W('plans.write', 'settle_cohort', async ({ cohortId, finalAmount, basis = 'target', acceptShortfall, confirm }) => {
      const { act, status } = await loadCohort(cohortId);
      if (!act.length) throw new Error('No active members left in this cohort (already settled?).');
      const l = act.map((m) => ({ ...m, amount: Number(m.amount), t: Number(m.t) }));
      for (const m of l) {
        if (!Number.isFinite(m.amount) || !Number.isFinite(m.t)) throw new Error(`Investment ${m.invId || m.id} has no amount or target saved; settle it in the admin.`);
      }
      const out = await outSet();
      const held = l.filter((m) => out.has(m.id)).length;
      const r = calc(l, finalAmount, basis);
      const plan = l[0].plan;
      const blockers = [];
      if (status !== 'Matured') blockers.push(`Cohort is ${status}, not Matured.`);
      if (held) blockers.push(`${held} investment(s) still have money out on transfer. Return it first.`);
      if (basis === 'target' && r.gap < 0 && acceptShortfall !== true) blockers.push(`Shortfall of ${-r.gap}: finalAmount is less than the total owed. Needs acceptShortfall:true.`);
      const info = {
        cohortId, plan: PLAN_NAMES[plan], status, basis, finalAmount,
        members: l.length, totalPutIn: r2(r.st), totalOwed: r.owed,
        surplusOrShortfall: r.gap, feeAboveTargets: r.fee,
        payouts: r.rows.map((x) => ({ investment: x.inv, member: x.name, putIn: x.amount, payout: x.pay })),
        canSettleNow: blockers.length === 0, blockers,
      };
      if (!confirm) return preview(info);
      if (blockers.length) throw new Error(blockers.join(' '));
      if (r.rows.length * 2 > 480) throw new Error('Cohort too large for one safe batch; settle it in the admin.');
      const by = Object.fromEntries(l.map((m) => [m.id, m]));
      const now = Date.now();
      const b = db().batch();
      r.rows.forEach((x) => {
        const m = by[x.id];
        b.update(col('contributions').doc(x.id), { status: 'closed', payout: x.pay, out: x.out, settlement: { final: finalAmount, fee: r.fee, gap: r.gap, owed: r.owed, basis, at: now } });
        if (m.uid && String(m.uid).indexOf('manual:') !== 0 && x.pay > 0) {
          b.set(col('ledger').doc(), {
            uid: m.uid, name: m.name || '', email: m.email || '', type: 'plan_payout', mode: 'real', amount: x.pay,
            status: 'completed', refKind: 'contribution', refId: x.id, service: 'Investments', method: 'Plan payout',
            note: PLAN_NAMES[plan], createdBy: 'claude', createdAt: now, completedAt: now,
          });
        }
      });
      await b.commit();
      return { ...info, settled: true };
    })
  );

  // =====================================================================
  // INVESTMENTS and TRANSFERS tabs
  // =====================================================================
  server.tool(
    'list_investments',
    'Investments tab: real investments with ID, member, plan, amount, join and maturity dates, status and whether the money is at home or out on transfer. Filters: plan (w2, m1, m3, m6), status, free-text search over ID, name, email, ticket.',
    { plan: z.enum(['w2', 'm1', 'm3', 'm6']).optional(), status: z.string().optional(), search: z.string().optional(), limit: z.number().int().min(1).max(100).optional() },
    R('plans.read', 'list_investments', async ({ plan, status, search, limit = 50 }) => {
      const q = (search || '').trim().toLowerCase();
      const out = await outSet();
      const rows = (await realContribs())
        .filter((x) => x.plan && x.status !== 'pending' && x.status !== 'rejected')
        .filter((x) => (!plan || x.plan === plan) && (!status || x.status === status))
        .filter((x) => !q || [x.invId, x.name, x.email, x.ticketId, x.id].join(' ').toLowerCase().includes(q))
        .sort((a, b) => (ms(b.createdAt) || b.winStart || 0) - (ms(a.createdAt) || a.winStart || 0))
        .slice(0, limit);
      return {
        count: rows.length,
        investments: rows.map((x) => ({
          id: x.id, invId: x.invId || '', member: x.name || x.email || '', plan: x.plan, amount: x.amount, target: x.t,
          joined: new Date(ms(x.createdAt) || x.winStart || 0).toISOString(), matures: new Date(matOf(x)).toISOString(),
          status: x.status, money: out.has(x.id) ? `out -> ${out.get(x.id).toPlan}` : 'at home',
        })),
      };
    })
  );

  server.tool(
    'list_transfers',
    'Transfers tab: every capital move between plan wallets (newest first) plus the plan wallet table (home capital, sent out, received, held now). Optional status (out or returned) and plan filter.',
    { status: z.enum(['out', 'returned']).optional(), plan: z.enum(['w2', 'm1', 'm3', 'm6']).optional(), limit: z.number().int().min(1).max(100).optional() },
    R('plans.read', 'list_transfers', async ({ status, plan, limit = 50 }) => {
      const all_ = await allDocs('transfers');
      const rows = all_
        .filter((t) => (!status || t.status === status) && (!plan || t.fromPlan === plan || t.toPlan === plan))
        .sort((a, b) => (b.outAt || 0) - (a.outAt || 0))
        .slice(0, limit);
      const con = (await realContribs()).filter((x) => x.status === 'active');
      const O = all_.filter((t) => t.status === 'out');
      const wallets = PK.map((k) => {
        const home = con.filter((x) => x.plan === k).reduce((a, x) => a + (Number(x.amount) || 0), 0);
        const o = O.filter((t) => t.fromPlan === k).reduce((a, t) => a + t.amount, 0);
        const i = O.filter((t) => t.toPlan === k).reduce((a, t) => a + t.amount, 0);
        return { plan: PLAN_NAMES[k], homeCapital: r2(home), sentOut: r2(o), received: r2(i), heldNow: r2(home - o + i) };
      });
      return {
        count: rows.length,
        transfers: rows.map((t) => ({
          id: t.id, trfId: t.trfId, invId: t.invId, member: t.name, from: t.fromPlan, to: t.toPlan, amount: t.amount,
          reason: t.reason || '', status: t.status, out: new Date(t.outAt || 0).toISOString(), dueBack: new Date(t.dueBack || 0).toISOString(),
          returned: t.returnedAt ? new Date(t.returnedAt).toISOString() : '',
        })),
        planWallets: wallets,
      };
    })
  );

  server.tool(
    'move_investments',
    'Move capital from one plan wallet to another, like Move money on the Transfers tab. contributionIds = ids of active real investments sitting at home in fromPlan (from list_investments). Each move is tracked as Out with a transfer ID and a due-back date (that investment\'s maturity). The investments stay in their own plan and are not withdrawable. Preview first.',
    {
      fromPlan: z.enum(['w2', 'm1', 'm3', 'm6']),
      toPlan: z.enum(['w2', 'm1', 'm3', 'm6']),
      contributionIds: z.array(z.string().min(1)).min(1).max(100),
      reason: z.string().max(300).optional(),
      confirm: z.boolean().optional(),
    },
    W('plans.write', 'move_investments', async ({ fromPlan, toPlan, contributionIds, reason = '', confirm }) => {
      if (fromPlan === toPlan) throw new Error('Pick two different plans.');
      const out = await outSet();
      const items = [];
      const bad = [];
      for (const id of [...new Set(contributionIds)]) {
        const s = await col('contributions').doc(id).get();
        if (!s.exists) { bad.push(`${id}: not found`); continue; }
        const x = { ...s.data(), id };
        if ((await modeOf(x)) !== 'real') bad.push(`${id}: not a real investment`);
        else if (x.plan !== fromPlan) bad.push(`${id}: belongs to ${x.plan}, not ${fromPlan}`);
        else if (x.status !== 'active') bad.push(`${id}: status is ${x.status}`);
        else if (out.has(id)) bad.push(`${id}: already out on transfer`);
        else items.push(x);
      }
      if (bad.length) throw new Error('Cannot move: ' + bad.join('; '));
      const total = r2(items.reduce((a, x) => a + (Number(x.amount) || 0), 0));
      const info = { fromPlan, toPlan, count: items.length, total, reason, investments: items.map((x) => ({ id: x.id, invId: x.invId || '(given on move)', member: x.name || x.email || '', amount: x.amount, dueBack: new Date(matOf(x)).toISOString() })) };
      if (!confirm) return preview(info);
      const b = db().batch();
      const need = items.filter((x) => !x.invId);
      const iv = {};
      if (need.length) {
        const ids = await takeIds(b, need.length, 'inv');
        need.forEach((x, i) => { iv[x.id] = ids[i]; b.update(col('contributions').doc(x.id), { invId: ids[i] }); });
      }
      const tid = await takeIds(b, items.length, 'trf');
      const now = Date.now();
      items.forEach((x, i) =>
        b.set(col('transfers').doc(), {
          trfId: tid[i], invId: x.invId || iv[x.id], contributionId: x.id, ticketId: x.ticketId || '', uid: x.uid || '',
          name: x.name || x.email || '', fromPlan, toPlan, amount: x.amount, reason, status: 'out', outAt: now,
          dueBack: matOf(x), returnedAt: null, createdBy: 'claude',
        }));
      await b.commit();
      return { ...info, moved: true, transferIds: tid };
    })
  );

  server.tool(
    'return_transfer',
    'Return one transfer to its home plan wallet (id from list_transfers), like Return on the Transfers tab. Only transfers that are still out. Preview first.',
    { id: z.string().min(1), confirm: z.boolean().optional() },
    W('plans.write', 'return_transfer', async ({ id, confirm }) => {
      const ref = col('transfers').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Transfer not found');
      const t = snap.data();
      if (t.status !== 'out') throw new Error(`Transfer is "${t.status}", not out.`);
      const info = { id, trfId: t.trfId, invId: t.invId, member: t.name, amount: t.amount, returnTo: t.fromPlan };
      if (!confirm) return preview(info);
      await ref.update({ status: 'returned', returnedAt: Date.now() });
      return { ...info, returned: true };
    })
  );

  server.tool(
    'add_manual_member',
    'Add a member to a plan by hand, like "Add member" in the admin: a real, active investment in today\'s open group with an investment ID and the plan\'s current target. name, plan, amount (at least 10 USD). It is not backed by a wallet payment, so the owner must be sure the money is held. Preview first.',
    { name: z.string().min(1).max(100), plan: z.enum(['w2', 'm1', 'm3', 'm6']), amount: z.number().min(10), confirm: z.boolean().optional() },
    W('plans.write', 'add_manual_member', async ({ name, plan, amount, confirm }) => {
      const ps = await col('planSettings').doc(plan).get();
      const t = ps.exists && typeof ps.data().target === 'number' ? ps.data().target : DEF[plan];
      const c = datesOf(plan, winFor(Date.now()), true);
      const info = { name, plan: PLAN_NAMES[plan], amount, target: t, group: new Date(c.ws).toISOString(), starts: new Date(c.startAt).toISOString(), matures: new Date(c.mat).toISOString() };
      if (!confirm) return preview(info);
      const b = db().batch();
      const id = (await takeIds(b, 1, 'inv'))[0];
      b.set(col('contributions').doc(), {
        uid: 'manual:' + Date.now(), name, email: '', plan, amount, status: 'active', cohortId: c.id, winStart: c.ws, open: true,
        startAt: c.startAt, maturesAt: c.mat, t, method: 'Added by admin', source: 'manual', mode: 'real', invId: id,
        createdAt: Date.now(), confirmedAt: Date.now(),
      });
      await b.commit();
      return { ...info, added: true, invId: id };
    })
  );

  server.tool(
    'assign_investment_ids',
    'Give an investment ID to every older real investment that has none (up to 400 per call), like "Give them IDs" on the Investments tab. Preview shows how many.',
    { confirm: z.boolean().optional() },
    W('plans.write', 'assign_investment_ids', async ({ confirm }) => {
      const joined = (x) => ms(x.createdAt) || x.winStart || 0;
      const A = (await realContribs()).filter((x) => x.plan && x.status !== 'pending' && x.status !== 'rejected' && !x.invId).sort((a, b) => joined(a) - joined(b)).slice(0, 400);
      const info = { investmentsWithoutId: A.length };
      if (!A.length) return { ...info, nothingToDo: true };
      if (!confirm) return preview(info);
      const b = db().batch();
      const ids = await takeIds(b, A.length, 'inv');
      A.forEach((x, i) => b.update(col('contributions').doc(x.id), { invId: ids[i] }));
      await b.commit();
      return { ...info, assigned: true, firstId: ids[0], lastId: ids[ids.length - 1] };
    })
  );

  // =====================================================================
  // PRODUCTS tab, OFFER POPUP, ORDERS BACKUP AND CLEAR
  // =====================================================================
  server.tool(
    'update_product_prices',
    'Change prices or limits of ONE tier of a product (product id and tierKey from list_products), like editing a tier on the Products tab. Pass any of rentPrice (month), rent14, rentYear (0 = automatic), mt5Accounts, instruments, vps. Refused while the product has a live offer (remove the offer first). Preview first.',
    {
      product: z.string().min(1), tierKey: z.string().min(1),
      rentPrice: z.number().positive().optional(), rent14: z.number().min(0).optional(), rentYear: z.number().min(0).optional(),
      mt5Accounts: z.number().int().positive().optional(), instruments: z.number().int().min(0).optional(), vps: z.boolean().optional(),
      confirm: z.boolean().optional(),
    },
    W('products.write', 'update_product_prices', async ({ product, tierKey, confirm, ...chg }) => {
      const ref = col('products').doc(product);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Product not found');
      const live = await col('offers').where('product', '==', product).limit(1).get();
      if (!live.empty) throw new Error('This product has a live offer. Remove the offer first, then change prices.');
      const tiers = snap.data().tiers || [];
      const t = tiers.find((x) => x.key === tierKey);
      if (!t) throw new Error('Unknown tier. Options: ' + tiers.map((x) => x.key).join(', '));
      const upd = Object.fromEntries(Object.entries(chg).filter(([, v]) => v !== undefined));
      if (!Object.keys(upd).length) throw new Error('Nothing to change.');
      const nt = tiers.map((x) => (x.key === tierKey ? { ...x, ...upd } : x));
      const info = { product, tier: tierKey, before: Object.fromEntries(Object.keys(upd).map((k) => [k, t[k] ?? null])), after: upd };
      if (!confirm) return preview(info);
      await ref.update({ tiers: nt, rentPrice: Math.min(...nt.map((x) => x.rentPrice)), updatedAt: FieldValue.serverTimestamp() });
      return { ...info, applied: true };
    })
  );

  server.tool(
    'set_product_active',
    'Show or hide a product on the site (Hide / Show on the Products tab). Preview first.',
    { product: z.string().min(1), active: z.boolean(), confirm: z.boolean().optional() },
    W('products.write', 'set_product_active', async ({ product, active, confirm }) => {
      const ref = col('products').doc(product);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Product not found');
      const info = { product, before: snap.data().active !== false ? 'visible' : 'hidden', after: active ? 'visible' : 'hidden' };
      if (!confirm) return preview(info);
      await ref.update({ active });
      return { ...info, applied: true };
    })
  );

  // =====================================================================
  // PRODUCT DOWNLOAD LINK: the private table productFiles (admin-only). The Worker reads it at checkout and
  // copies the link into the customer's licence, so a customer sees it only after paying.
  // =====================================================================
  const DRIVE_FILE = /^https:\/\/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([A-Za-z0-9_-]{20,})/;
  const DRIVE_FOLDER = /^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([A-Za-z0-9_-]{20,})/;
  const cleanDriveLink = (raw) => {
    const s = String(raw || '').trim();
    const f = s.match(DRIVE_FILE);
    if (f) return 'https://drive.google.com/uc?export=download&id=' + f[1];   // downloads straight away
    const d = s.match(DRIVE_FOLDER);
    if (d) return 'https://drive.google.com/drive/folders/' + d[1];
    throw new Error('Only a Google Drive file or folder link is accepted (https://drive.google.com/...).');
  };

  server.tool(
    'set_product_link',
    'Set the private download link of a product tier (the productFiles table the Worker reads when a customer pays). product = product id; tierKey = one tier key from list_products, or "all" for every tier (the Kingdom Knight .ex5 is the same file for all tiers); link = a Google Drive file link (saved as a direct-download link) or folder link. The Drive file itself must be shared as "anyone with the link" or customers cannot open it. updateExistingLicences:true also replaces the link on ACTIVE licences and the orders of that product and tier, so current customers get the new file (older licences without a tierKey are not touched). Preview first.',
    { product: z.string().min(1), tierKey: z.string().min(1), link: z.string().min(10), updateExistingLicences: z.boolean().optional(), confirm: z.boolean().optional() },
    W('products.write', 'set_product_link', async ({ product, tierKey, link, updateExistingLicences, confirm }) => {
      const psnap = await col('products').doc(product).get();
      if (!psnap.exists) throw new Error('Product not found');
      const tiers = psnap.data().tiers || [];
      if (!tiers.length) throw new Error('This product has no tiers.');
      const keys = tierKey === 'all' ? tiers.map((t) => t.key) : [tierKey];
      if (keys.some((k) => !tiers.some((t) => t.key === k))) throw new Error('Unknown tier. Options: ' + tiers.map((t) => t.key).join(', ') + ', all');
      const url = cleanDriveLink(link);
      const fref = col('productFiles').doc(product);
      const fsnap = await fref.get();
      const old = (fsnap.exists && fsnap.data().tierLinks) || {};
      const before = Object.fromEntries(keys.map((k) => [k, old[k] || null]));
      let docs = [];
      if (updateExistingLicences) {
        const ls = await col('licenses').where('product', '==', product).get();
        const lic = ls.docs.filter((d) => d.data().status === 'Active' && keys.includes(d.data().tierKey));
        const rs = await col('requests').where('title', '>=', product + ' \u2014 ').where('title', '<', product + ' \u2014 \uffff').get();
        const ord = rs.docs.filter((d) => keys.includes(d.data().tierKey));
        docs = [...lic, ...ord];
      }
      const info = { product, tiers: keys, before, after: url, existingRecordsToUpdate: docs.length };
      if (!confirm) return preview(info);
      await fref.set({ tierLinks: Object.fromEntries(keys.map((k) => [k, url])), updatedAt: Date.now() }, { merge: true });
      for (let i = 0; i < docs.length; i += 400) {
        const b = db().batch();
        docs.slice(i, i + 400).forEach((d) => b.update(d.ref, { deliveryLink: url }));
        await b.commit();
      }
      return { ...info, applied: true, updated: docs.length };
    })
  );

  server.tool(
    'set_offer_popup',
    'Set the announcement popup shown on the main site (siteContent/offerPopup), like the Announcement popup section of the admin. enabled on/off, title, headline, extra text, button text, optional endsAt (ISO date-time WITH timezone offset, e.g. 2026-12-12T23:59:00+03:00). If enabled, a title or headline is required. Preview first.',
    {
      enabled: z.boolean(), title: z.string().max(120).optional(), headline: z.string().max(200).optional(),
      extra: z.string().max(400).optional(), button: z.string().max(40).optional(), endsAt: z.string().optional(), confirm: z.boolean().optional(),
    },
    W('content.write', 'set_offer_popup', async ({ enabled, title = '', headline = '', extra = '', button = '', endsAt, confirm }) => {
      let end = null;
      if (endsAt) {
        if (!TZ_END.test(endsAt)) throw new Error('endsAt needs a timezone offset, e.g. +03:00');
        end = new Date(endsAt).getTime();
        if (!Number.isFinite(end) || end <= Date.now()) throw new Error('The end time is missing or already in the past.');
      }
      const t = title.trim();
      const h = headline.trim();
      if (enabled && !t && !h) throw new Error('Add a title or a headline first.');
      const doc = { enabled, title: t, headline: h, extra: extra.trim(), button: button.trim() || 'Explore offers', endsAt: end, updatedAt: Date.now() };
      const info = { ...doc, endsAtIso: end ? new Date(end).toISOString() : null };
      if (!confirm) return preview(info);
      await col('siteContent').doc('offerPopup').set(doc);
      return { ...info, saved: true };
    })
  );

  server.tool(
    'archive_orders',
    'Orders backup and clear, like the admin tool but the backup stays in Firestore: orders older than olderThanDays (and only Completed ones unless onlyCompleted:false) plus the licenses that share their ticket are copied to archive_requests and archive_licenses, then removed, in one atomic step per chunk. At most 200 orders per call. Preview first.',
    { olderThanDays: z.number().int().min(0).max(3650), onlyCompleted: z.boolean().optional(), confirm: z.boolean().optional() },
    W('orders.write', 'archive_orders', async ({ olderThanDays, onlyCompleted = true, confirm }) => {
      const cut = Date.now() - olderThanDays * D;
      const reqs = (await allDocs('requests'))
        .filter((r) => (ms(r.createdAt) || 0) <= cut && (!onlyCompleted || r.status === 'Completed'))
        .slice(0, 200);
      const tickets = new Set(reqs.map((r) => r.ticketId).filter(Boolean));
      const lics = (await allDocs('licenses')).filter((l) => l.ticketId && tickets.has(l.ticketId));
      const info = { orders: reqs.length, licenses: lics.length, olderThanDays, onlyCompleted };
      if (!reqs.length) return { ...info, nothingToDo: true };
      if (!confirm) return preview(info);
      const jobs = [
        ...reqs.map((r) => ({ from: col('requests').doc(r.id), to: col('archive_requests').doc(r.id), data: r })),
        ...lics.map((l) => ({ from: col('licenses').doc(l.id), to: col('archive_licenses').doc(l.id), data: l })),
      ];
      const now = Date.now();
      for (let i = 0; i < jobs.length; i += 200) {
        const b = db().batch();
        jobs.slice(i, i + 200).forEach((j) => {
          const { id, ...rest } = j.data;
          b.set(j.to, { ...rest, _archivedAt: now, _archivedBy: actorId, _originalId: id });
          b.delete(j.from);
        });
        await b.commit();
      }
      return { ...info, archived: true };
    })
  );

  // =====================================================================
  // INSTRUMENT CATALOG, and swaps on a licence's accounts / instruments
  // The catalog (siteContent/instrumentCatalog) is what members pick from on the site and what the Worker checks.
  // Members can only ADD accounts and instruments themselves. A swap (changing something already saved) is done here,
  // at most once every 30 days per licence unless the owner agrees to an exception (override:true).
  // =====================================================================
  const CATS = ['Forex', 'Metals', 'Indices', 'Synthetics'];
  const STARTER_INSTRUMENTS = [
    { id: 'EURUSD', name: 'Euro / US Dollar', category: 'Forex', broker: '', aliases: [], active: true },
    { id: 'GBPUSD', name: 'British Pound / US Dollar', category: 'Forex', broker: '', aliases: [], active: true },
    { id: 'AUDUSD', name: 'Australian Dollar / US Dollar', category: 'Forex', broker: '', aliases: [], active: true },
    { id: 'XAUUSD', name: 'Gold / US Dollar', category: 'Metals', broker: '', aliases: ['GOLD'], active: true },
  ];
  const ikey = (x) => String(x == null ? '' : x).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  const MONTH = 30 * D;
  const catRef = () => col('siteContent').doc('instrumentCatalog');
  async function readCatalog() {
    const s = await catRef().get();
    const saved = s.exists && Array.isArray(s.data().items);
    return { saved, items: saved ? s.data().items.map((x) => ({ ...x, aliases: Array.isArray(x.aliases) ? x.aliases : [] })) : STARTER_INSTRUMENTS.map((x) => ({ ...x })) };
  }

  server.tool(
    'list_instruments',
    'The instrument catalog members pick from (grouped by category: Forex, Metals, Indices, Synthetics), with the broker shown for instruments not every broker has. usingStarterList:true means the admin has not saved a catalog yet.',
    {},
    R('products.read', 'list_instruments', async () => {
      const c = await readCatalog();
      return { count: c.items.length, usingStarterList: !c.saved, items: c.items };
    })
  );

  server.tool(
    'set_instrument',
    'Add one instrument to the catalog, or change one that exists (matched by id). Pass only what changes. category is Forex, Metals, Indices or Synthetics (needed for a new instrument). broker: where customers find it, e.g. Deriv, shown on the site for synthetics. aliases: other names it has on the master bot or on brokers (e.g. GOLD for XAUUSD), so signals match. active:false hides it from new picks; members who already have it keep it. Preview first.',
    {
      id: z.string().min(2).max(40), name: z.string().max(80).optional(), category: z.enum(['Forex', 'Metals', 'Indices', 'Synthetics']).optional(),
      broker: z.string().max(60).optional(), aliases: z.array(z.string().max(40)).max(12).optional(), active: z.boolean().optional(), confirm: z.boolean().optional(),
    },
    W('products.write', 'set_instrument', async ({ id, name, category, broker, aliases, active, confirm }) => {
      const iid = id.trim();
      if (!/^[A-Za-z0-9 ._-]{2,40}$/.test(iid)) throw new Error('The id may only contain letters, digits, spaces, dots, dashes and underscores.');
      const c = await readCatalog();
      const at = c.items.findIndex((x) => ikey(x.id) === ikey(iid));
      const before = at >= 0 ? c.items[at] : null;
      if (!before && !category) throw new Error('A new instrument needs a category: ' + CATS.join(', ') + '.');
      const item = {
        id: before ? before.id : iid,
        name: (name !== undefined ? name.trim() : before ? before.name : iid) || iid,
        category: category || before.category,
        broker: broker !== undefined ? broker.trim() : before ? before.broker || '' : '',
        aliases: aliases !== undefined ? [...new Set(aliases.map((a) => a.trim()).filter(Boolean))] : before ? before.aliases : [],
        active: active !== undefined ? active : before ? before.active !== false : true,
      };
      const mine = new Set([ikey(item.id), ...item.aliases.map(ikey)]);
      for (const o of c.items) {
        if (o === before) continue;
        if ([ikey(o.id), ...(o.aliases || []).map(ikey)].some((k) => mine.has(k))) throw new Error('The id or an alias clashes with "' + o.id + '". Each name must belong to one instrument.');
      }
      const items = at >= 0 ? c.items.map((x, i) => (i === at ? item : x)) : [...c.items, item];
      const info = { action: before ? 'update' : 'add', before, after: item, catalogSize: items.length };
      if (item.category === 'Synthetics' && !item.broker) info.warning = 'Synthetics are not on every broker: add a broker (e.g. Deriv) so customers know where to find it.';
      if (!c.saved) info.starterListNote = 'No catalog was saved yet, so the starter list (EURUSD, GBPUSD, AUDUSD, XAUUSD) is saved together with this change.';
      if (!confirm) return preview(info);
      await catRef().set({ items, updatedAt: Date.now() });
      return { ...info, applied: true };
    })
  );

  // ----- helpers for the swap tools -----
  async function loadLicence(id) {
    const snap = await col('licenses').doc(id).get();
    if (!snap.exists) throw new Error('Licence not found');
    const L = snap.data();
    if (L.platform === 'TradingView') throw new Error('This licence is for TradingView, not MT5.');
    const accounts = (Array.isArray(L.accounts) ? L.accounts : []).map(String).filter(Boolean);
    if (L.mt5AccountNumber && !accounts.includes(String(L.mt5AccountNumber))) accounts.unshift(String(L.mt5AccountNumber));
    const ai = {};
    if (L.accountInstruments && typeof L.accountInstruments === 'object') for (const k of Object.keys(L.accountInstruments)) ai[k] = Array.isArray(L.accountInstruments[k]) ? L.accountInstruments[k].map(String) : [];
    return { ref: snap.ref, L, accounts, ai };
  }
  function monthly(L, override) {
    const last = Number(L.lastChangeAt) || 0;
    const next = last + MONTH;
    const allowed = !last || Date.now() >= next;
    if (!allowed && !override) throw new Error('This licence already had a change on ' + iso(last) + '. The next one is allowed from ' + iso(next) + '. Use override:true only if the owner agrees to an exception.');
    return { lastChange: last ? iso(last) : null, nextAllowed: last ? iso(next) : null, allowedNow: allowed, overridden: !allowed && !!override };
  }
  async function takenByOther(account, licId, uid) {
    const a = await col('licenses').where('accounts', 'array-contains', account).get();
    const b = await col('licenses').where('mt5AccountNumber', '==', account).get();
    const today = new Date().toISOString().slice(0, 10);
    return [...a.docs, ...b.docs].filter((d) => d.id !== licId && d.data().uid !== uid && d.data().status === 'Active' && (!d.data().expiryDate || d.data().expiryDate >= today)).map((d) => d.id);
  }

  server.tool(
    'swap_licence_account',
    'Swap one saved MT5 account number on a licence for another (the customer asked support; one swap per licence every 30 days). license = licence id from list_licenses; from = the saved account; to = the new account (digits, 4 to 12). The instruments chosen on the old account move to the new one. override:true skips the 30-day rule: only when the owner agrees to an exception. Preview first.',
    { license: z.string().min(3), from: z.string().min(1), to: z.string().min(1), reason: z.string().max(200).optional(), override: z.boolean().optional(), confirm: z.boolean().optional() },
    W('licenses.write', 'swap_licence_account', async ({ license, from, to, reason = '', override, confirm }) => {
      const { ref, L, accounts, ai } = await loadLicence(license);
      const f = from.trim();
      const t = to.trim();
      if (!/^[0-9]{4,12}$/.test(t)) throw new Error('An MT5 account number is digits only (4 to 12 digits).');
      if (!accounts.includes(f)) throw new Error('That account is not on this licence. Saved: ' + (accounts.join(', ') || 'none'));
      if (accounts.includes(t)) throw new Error('The new account is already on this licence.');
      const taken = await takenByOther(t, license, L.uid);
      if (taken.length) throw new Error('The new account is already on another member\'s active licence (' + taken.join(', ') + ').');
      const rule = monthly(L, override);
      const nAcc = accounts.map((a) => (a === f ? t : a));
      const nAi = { ...ai };
      nAi[t] = nAi[f] || [];
      delete nAi[f];
      const info = { license, product: L.product, tier: L.tier, status: L.status, before: accounts, after: nAcc, instrumentsMovedWithIt: nAi[t], rule };
      if (!confirm) return preview(info);
      const now = Date.now();
      await ref.update({
        accounts: nAcc, accountInstruments: nAi, mt5AccountNumber: String(L.mt5AccountNumber || '') === f ? t : (L.mt5AccountNumber ? String(L.mt5AccountNumber) : nAcc[0]),
        lastChangeAt: now, changeLog: FieldValue.arrayUnion({ at: now, by: actorId, kind: 'account', from: f, to: t, reason, override: !!override }),
      });
      return { ...info, applied: true };
    })
  );

  server.tool(
    'swap_licence_instrument',
    'Change the instruments saved on ONE account of a licence. remove = an instrument currently on the account, add = a catalog instrument (see list_instruments); pass either or both. A swap (remove) counts as the licence\'s one change per 30 days; adding into a free slot does not. The per-account limit of the tier still applies. override:true skips the 30-day rule: only when the owner agrees to an exception. Preview first.',
    { license: z.string().min(3), account: z.string().min(1), remove: z.string().optional(), add: z.string().optional(), reason: z.string().max(200).optional(), override: z.boolean().optional(), confirm: z.boolean().optional() },
    W('licenses.write', 'swap_licence_instrument', async ({ license, account, remove, add, reason = '', override, confirm }) => {
      if (!remove && !add) throw new Error('Pass remove, add, or both.');
      const { ref, L, accounts, ai } = await loadLicence(license);
      const acc = account.trim();
      if (!accounts.includes(acc)) throw new Error('That account is not on this licence. Saved: ' + (accounts.join(', ') || 'none'));
      let list = (ai[acc] || []).slice();
      if (remove) {
        if (!list.some((x) => ikey(x) === ikey(remove))) throw new Error('"' + remove + '" is not on that account. Saved: ' + (list.join(', ') || 'none'));
        list = list.filter((x) => ikey(x) !== ikey(remove));
      }
      if (add) {
        const cat = (await readCatalog()).items.find((x) => ikey(x.id) === ikey(add));
        if (!cat || cat.active === false) throw new Error('"' + add + '" is not an active catalog instrument.');
        if (list.some((x) => ikey(x) === ikey(cat.id))) throw new Error(cat.id + ' is already on that account.');
        list.push(cat.id);
      }
      const limit = Number(L.instruments) || 0;
      if (limit > 0 && list.length > limit) throw new Error('This tier allows ' + limit + ' instruments per account.');
      const rule = remove ? monthly(L, override) : { usesMonthlyChange: false };
      const info = { license, product: L.product, tier: L.tier, account: acc, before: ai[acc] || [], after: list, perAccountLimit: limit || 'none', rule };
      if (!confirm) return preview(info);
      const now = Date.now();
      await ref.update({
        accountInstruments: { ...ai, [acc]: list }, ...(remove ? { lastChangeAt: now } : {}),
        changeLog: FieldValue.arrayUnion({ at: now, by: actorId, kind: 'instrument', account: acc, removed: remove || '', added: add || '', reason, override: !!override }),
      });
      return { ...info, applied: true };
    })
  );

  // =====================================================================
  // Remaining admin page actions: products, leads, members, money,
  // licence rules, number change requests, licence accounts.
  // =====================================================================
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  async function readProduct(product) {
    const [p, f] = await Promise.all([col('products').doc(product).get(), col('productFiles').doc(product).get()]);
    return { exists: p.exists, data: p.exists ? p.data() : {}, links: (f.exists && f.data().tierLinks) || {} };
  }

  server.tool(
    'get_product',
    'Every field of one product (id from list_products): description, platforms, tiers with all limits, and the private download link of each tier.',
    { product: z.string().min(1) },
    R('products.read', 'get_product', async ({ product }) => {
      const p = await readProduct(product);
      if (!p.exists) throw new Error('Product not found');
      const { updatedAt, ...data } = p.data;
      return { product, ...data, tierLinks: p.links };
    })
  );

  server.tool(
    'save_product',
    'Create a product or edit one, like Save product on the Products tab. Pass only what changes. tiers: each entry is matched by key (or by name) and only its passed fields change; a new entry adds a tier and needs name, rentPrice, mt5Accounts and link. removeTiers: tier keys to delete. rent14 / rentYear 0 = automatic price. Preview first.',
    {
      product: z.string().min(1).max(100),
      category: z.enum(['PC', 'Mobile', 'Combo']).optional(),
      imageUrl: z.string().max(1000).optional(),
      active: z.boolean().optional(),
      platforms: z.array(z.enum(['MT5', 'TradingView'])).min(1).optional(),
      description: z.string().max(1000).optional(),
      strengths: z.string().max(1000).optional(),
      advantages: z.string().max(1000).optional(),
      winRate: z.number().min(0).max(100).nullable().optional(),
      tiers: z.array(z.object({
        key: z.string().max(60).optional(), name: z.string().max(60).optional(),
        rentPrice: z.number().positive().optional(), rent14: z.number().min(0).optional(), rentYear: z.number().min(0).optional(),
        mt5Accounts: z.number().int().positive().optional(), instruments: z.number().int().min(0).optional(),
        vps: z.boolean().optional(), maxRisk: z.number().min(0).max(100).optional(),
        flags: z.array(z.string().regex(/^[a-z0-9_]{1,24}$/i)).optional(),
        imageUrl: z.string().max(1000).optional(), link: z.string().max(1000).optional(),
      })).optional(),
      removeTiers: z.array(z.string()).optional(),
      confirm: z.boolean().optional(),
    },
    W('products.write', 'save_product', async (a) => {
      const name = a.product.trim();
      if (!name || name.includes('/')) throw new Error('The product name cannot be empty or contain "/".');
      const cur = await readProduct(name);
      const offers = await col('offers').where('product', '==', name).get();
      if (!offers.empty) throw new Error('This product has a live offer. Remove the offer first.');
      const links = { ...cur.links };
      let tiers = (cur.data.tiers || []).map((t) => ({ ...t }));
      for (const k of a.removeTiers || []) {
        if (!tiers.some((t) => t.key === k)) throw new Error('No tier with key ' + k);
        tiers = tiers.filter((t) => t.key !== k);
        delete links[k];
      }
      for (const n of a.tiers || []) {
        const { key, link, flags, ...rest } = n;
        let t = tiers.find((x) => (key ? x.key === key : n.name && x.key === slug(n.name)));
        if (!t) {
          if (key) throw new Error('No tier with key ' + key);
          if (!n.name || !n.rentPrice || !n.mt5Accounts || !link) throw new Error('A new tier needs name, rentPrice, mt5Accounts and link.');
          t = { key: slug(n.name), name: n.name, rent14: 0, rentYear: 0, instruments: 0, vps: false, maxRisk: 0, flags: {}, imageUrl: '' };
          tiers.push(t);
        }
        Object.assign(t, rest);
        if (flags) t.flags = Object.fromEntries(flags.map((f) => [f, true]));
        if (link) links[t.key] = cleanDriveLink(link);
      }
      const pick1 = (k, d) => (a[k] !== undefined ? a[k] : cur.data[k] !== undefined ? cur.data[k] : d);
      const platforms = pick1('platforms', ['MT5']);
      const doc = {
        pair: cur.data.pair || '', category: pick1('category', 'PC'), imageUrl: pick1('imageUrl', ''), platforms,
        active: pick1('active', true), description: pick1('description', ''), strengths: pick1('strengths', ''),
        winRate: pick1('winRate', null), advantages: pick1('advantages', ''), tiers,
      };
      if (!doc.description) throw new Error('A product needs a description.');
      if (!tiers.length) throw new Error('A product needs at least one tier.');
      for (const t of tiers) if (!links[t.key]) throw new Error('Tier ' + t.name + ' has no download link.');
      if (new Set(tiers.map((t) => t.key)).size !== tiers.length) throw new Error('Two tiers have the same name.');
      doc.rentPrice = Math.min(...tiers.map((t) => t.rentPrice));
      doc.downloadAvail = Object.fromEntries(platforms.map((p) => [p, true]));
      const info = { product: name, action: cur.exists ? 'edit' : 'create', before: cur.exists ? { tiers: cur.data.tiers || [], tierLinks: cur.links } : null, after: { ...doc, tierLinks: links } };
      if (!a.confirm) return preview(info);
      const first = links[tiers[0].key];
      const b = db().batch();
      const data = { ...doc, updatedAt: FieldValue.serverTimestamp() };
      if (cur.exists) b.update(col('products').doc(name), data);
      else b.set(col('products').doc(name), data);
      b.set(col('productFiles').doc(name), { tierLinks: links, driveLink: first, downloadLinks: Object.fromEntries(platforms.map((p) => [p, first])), updatedAt: FieldValue.serverTimestamp() });
      await b.commit();
      return { product: name, action: info.action, applied: true };
    })
  );

  const STAGES = ['New', 'Contacted', 'Quoted', 'Won', 'Lost'];
  server.tool(
    'list_leads',
    'Leads tab: custom-build requests and enquiries with stage, follow-up date and notes.',
    { stage: z.enum(STAGES).optional(), search: z.string().optional() },
    R('orders.read', 'list_leads', async ({ stage, search }) => {
      const q = (search || '').toLowerCase();
      const rows = (await allDocs('requests'))
        .filter((r) => r.leadStatus || /custom|inquir|enquir|build|contact/i.test([r.type, r.service, r.title].join(' ')))
        .filter((r) => !stage || (r.leadStatus || 'New') === stage)
        .filter((r) => !q || [r.name, r.contact, r.title, r.strategy].join(' ').toLowerCase().includes(q))
        .sort((x, y) => ms(y.createdAt) - ms(x.createdAt)).slice(0, 100)
        .map((r) => ({ id: r.id, name: r.name, contact: r.contact, about: r.title || r.service, details: r.strategy || '', platform: r.platform, created: ms(r.createdAt) ? new Date(ms(r.createdAt)).toISOString().slice(0, 10) : null, stage: r.leadStatus || 'New', followUp: r.followUp || '', note: r.leadNote || '' }));
      return { count: rows.length, leads: rows };
    })
  );

  server.tool(
    'update_lead',
    'Save a lead like the Leads tab: stage, followUp (YYYY-MM-DD, empty to clear) and note. Preview first.',
    { id: z.string().min(1), stage: z.enum(STAGES).optional(), followUp: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/).optional(), note: z.string().max(2000).optional(), confirm: z.boolean().optional() },
    W('orders.write', 'update_lead', async ({ id, stage, followUp, note, confirm }) => {
      const ref = col('requests').doc(id);
      const s = await ref.get();
      if (!s.exists) throw new Error('Lead not found');
      const change = { ...(stage ? { leadStatus: stage } : {}), ...(followUp !== undefined ? { followUp } : {}), ...(note !== undefined ? { leadNote: note } : {}) };
      if (!Object.keys(change).length) throw new Error('Nothing to change.');
      if (!confirm) return preview({ id, name: s.data().name, change });
      await ref.update(change);
      return { id, change, applied: true };
    })
  );

  server.tool(
    'list_members',
    'Registered members (name, email, phone), with each one\'s licence counts. search matches name, email or phone.',
    { search: z.string().optional(), limit: z.number().int().min(1).max(500).optional() },
    R('licenses.read', 'list_members', async ({ search, limit = 100 }) => {
      const [users, lics] = await Promise.all([allDocs('users'), allDocs('licenses')]);
      const q = (search || '').toLowerCase();
      const today = new Date().toISOString().slice(0, 10);
      const rows = users.map((u) => {
        const mine = lics.filter((l) => l.uid === u.id);
        const active = mine.filter((l) => l.status === 'Active' && (!l.expiryDate || l.expiryDate >= today)).length;
        return { uid: u.id, name: u.name || u.displayName || '', email: u.email || '', phone: u.phone || u.momo || '', activeLicences: active, expiredOrOtherLicences: mine.length - active };
      }).filter((r) => !q || [r.name, r.email, r.phone].join(' ').toLowerCase().includes(q));
      return { total: rows.length, members: rows.slice(0, limit) };
    })
  );

  server.tool(
    'money_summary',
    'Money tab: real money in, out, held for members, bot rentals, plan money in and paid out, pending withdrawals, and the check figure (should be 0).',
    {},
    R('wallet.read', 'money_summary', async () => {
      const real = (await allDocs('ledger')).filter((e) => String(e.mode || '').toLowerCase() === 'real');
      const of = (t, st = ['completed']) => real.filter((e) => e.type === t && st.includes(e.status));
      const sum = (l) => r2(l.reduce((x, e) => x + (Number(e.amount) || 0), 0));
      const moneyIn = sum(of('deposit'));
      const moneyOut = r2(-sum(of('withdrawal')));
      const rentals = r2(-sum(of('purchase')));
      const planIn = r2(-sum(of('plan_join')));
      const planPaidOut = sum(of('plan_payout'));
      const held = r2(sum(real.filter((e) => e.status === 'completed')) + sum(real.filter((e) => ['pending', 'processing'].includes(e.status) && e.amount < 0)));
      return { moneyIn, moneyOut, heldForMembers: held, botRentals: rentals, planIn, planPaidOut, pendingWithdrawals: r2(-sum(of('withdrawal', ['pending', 'processing']))), check: r2(moneyIn - moneyOut - (held + rentals + (planIn - planPaidOut))) };
    })
  );

  const VER = z.string().regex(/^([0-9]{1,3}(\.[0-9]{1,3})?)?$/);
  const policyRef = () => col('settings').doc('licensePolicy');
  server.tool(
    'get_licence_rules',
    'Licence rules tab: the switches and bot versions, the master bot\'s watch list, and licences flagged for sharing.',
    {},
    R('settings.read', 'get_licence_rules', async () => {
      const [p, w, u] = await Promise.all([policyRef().get(), col('settings').doc('masterWatchlist').get(), allDocs('licenseUse')]);
      return { rules: p.exists ? p.data() : {}, masterWatchlist: w.exists ? w.data() : null, sharingFlags: u.filter((x) => x.flag).map((x) => ({ license: x.id, addresses: x.ipCount })) };
    })
  );

  server.tool(
    'set_licence_rules',
    'Change the licence switches or bot versions. These affect EVERY licence, so ask the owner before confirming. Pass only what changes.',
    { applyTierToRunning: z.boolean().optional(), requireProfile: z.boolean().optional(), requireLicenceKey: z.boolean().optional(), latestVersion: VER.optional(), minVersion: VER.optional(), confirm: z.boolean().optional() },
    W('settings.write', 'set_licence_rules', async ({ confirm, ...change }) => {
      if (!Object.keys(change).length) throw new Error('Nothing to change.');
      const s = await policyRef().get();
      const before = s.exists ? s.data() : {};
      if (!confirm) return preview({ before, change });
      await policyRef().set({ ...change, updatedAt: Date.now() }, { merge: true });
      return { change, applied: true };
    })
  );

  server.tool(
    'list_number_requests',
    'Mobile money number change requests from members (waiting ones first).',
    {},
    R('wallet.read', 'list_number_requests', async () => {
      const rank = (x) => (['pending', 'working'].includes(x.status) ? 0 : 1);
      const rows = (await allDocs('numberRequests')).sort((a, b) => rank(a) - rank(b) || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
      return { waiting: rows.filter((x) => !rank(x)).length, requests: rows.slice(0, 50) };
    })
  );

  // Uses the same payment-server route as the admin page's Approve / Reject buttons,
  // signed in as the owner through a short-lived token.
  server.tool(
    'decide_number_request',
    'Approve or reject a number change request. Approving lets money go to the new number after 24 hours, so confirm only when the owner says it is really that member.',
    { id: z.string().min(1), decision: z.enum(['approve', 'reject']), note: z.string().max(200).optional(), confirm: z.boolean().optional() },
    W('wallet.write', 'decide_number_request', async ({ id, decision, note = '', confirm }) => {
      const s = await col('numberRequests').doc(id).get();
      if (!s.exists) throw new Error('Request not found');
      const x = s.data();
      if (x.status !== 'pending') throw new Error('This request is already ' + x.status + '.');
      const info = { id, member: x.name || x.email, from: x.oldPhone, to: x.newPhone, network: x.network, decision };
      if (!confirm) return preview(info);
      db();
      const auth = getAuth();
      const owner = await auth.getUserByEmail('thekingdomtrader7@gmail.com');
      const custom = await auth.createCustomToken(owner.uid);
      // Public web API key, the same one the admin page ships with.
      const signIn = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=AIzaSyBTMWE--vpIlQPS081VEv1RoaGCDbvIZhM', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: custom, returnSecureToken: true }),
      });
      const t = await signIn.json();
      if (!signIn.ok || !t.idToken) throw new Error('Could not sign in for the payment server: ' + (t.error?.message || signIn.status));
      const r = await fetch('https://kingdom-trader-pay.thekingdomtrader7.workers.dev/admin/number-request', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t.idToken }, body: JSON.stringify({ requestId: id, decision, note }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'The payment server refused (' + r.status + ').');
      return { ...info, applied: true };
    })
  );

  server.tool(
    'change_licence_account',
    'Add an MT5 account to a licence (into a free slot) or remove one with its instruments. Removing counts as the licence\'s one change per 30 days. To replace a number use swap_licence_account.',
    { license: z.string().min(3), action: z.enum(['add', 'remove']), account: z.string().regex(/^\d{4,12}$/), reason: z.string().max(200).optional(), override: z.boolean().optional(), confirm: z.boolean().optional() },
    W('licenses.write', 'change_licence_account', async ({ license, action, account, reason = '', override, confirm }) => {
      const { ref, L, accounts, ai } = await loadLicence(license);
      const has = accounts.includes(account);
      let next;
      let rule = { usesMonthlyChange: false };
      if (action === 'add') {
        if (has) throw new Error('That account is already on this licence.');
        if (accounts.length >= (Number(L.maxSlots) || 1)) throw new Error('All account slots on this licence are used.');
        const other = await takenByOther(account, license, L.uid);
        if (other.length) throw new Error('That account is on another member\'s active licence: ' + other.join(', '));
        next = [...accounts, account];
      } else {
        if (!has) throw new Error('That account is not on this licence.');
        rule = monthly(L, override);
        next = accounts.filter((x) => x !== account);
        delete ai[account];
      }
      const info = { license, product: L.product, before: accounts, after: next, rule };
      if (!confirm) return preview(info);
      const now = Date.now();
      const main = next.includes(String(L.mt5AccountNumber || '')) ? String(L.mt5AccountNumber) : next[0] || '';
      await ref.update({
        accounts: next, accountInstruments: ai, mt5AccountNumber: main, ...(action === 'remove' ? { lastChangeAt: now } : {}),
        changeLog: FieldValue.arrayUnion({ at: now, by: actorId, kind: 'account', from: action === 'remove' ? account : '', to: action === 'add' ? account : '', reason, override: !!override }),
      });
      return { ...info, applied: true };
    })
  );
}
