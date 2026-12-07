import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Timestamp } from 'firebase-admin/firestore';
import { registerAdminOps } from './adminOps.js';
import { db } from './firebase.js';
import { getActor, can, audit, auditStrict } from './access.js';
import { clean, pick, ms } from './format.js';

const D = 86400000;
const PLAN_DAYS = { w2: 14, m1: 30, m3: 90, m6: 180 };
const CAP = 500;

async function all(name) {
  const s = await db().collection(name).limit(CAP).get();
  return s.docs.map((d) => ({ ...d.data(), id: d.id }));
}
// Full read of a collection, 500 at a time (used by the funds check).
async function allDocs(name) {
  const out = [];
  let last = null;
  for (;;) {
    let q = db().collection(name).orderBy('__name__').limit(500);
    if (last) q = q.startAfter(last);
    const s = await q.get();
    out.push(...s.docs.map((d) => ({ ...d.data(), id: d.id })));
    if (s.docs.length < 500 || out.length >= 20000) break;
    last = s.docs[s.docs.length - 1];
  }
  return out;
}
const mode = (e) => String(e.mode || 'demo').toLowerCase();
const isReal = (x) => String(x.mode || (x.fundedBy === 'wallet' ? 'demo' : 'real')).toLowerCase() === 'real';
const money = (n) => Math.round(n * 100) / 100;

const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
const short = (a) => JSON.stringify(a || {}).slice(0, 500);

// Every tool goes through here: role check -> run -> audit log.
function guard(actorId, perm, name, fn, opts = {}) {
  return async (args) => {
    const t0 = Date.now();
    let role = '?';
    try {
      const actor = await getActor(actorId);
      role = actor.role;
      if (!can(actor, perm)) {
        await audit({ actor: actorId, role, tool: name, ok: false, error: 'forbidden', needs: perm });
        return fail(`Not allowed: role "${role}" does not have ${perm}.`);
      }
      // Write tools fail closed: no log entry, no action.
      if (opts.write) await auditStrict({ actor: actorId, role, tool: name, args: short(args), phase: 'attempt' });
      const out = await fn(args || {});
      await audit({
        actor: actorId, role, tool: name, args: short(args), ok: true, ms: Date.now() - t0,
        ...(opts.write ? { change: JSON.stringify(out).slice(0, 1500) } : {}),
      });
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      await audit({ actor: actorId, role, tool: name, args: short(args), ok: false, error: e.message });
      return fail(`Error: ${e.message}`);
    }
  };
}

export function buildServer(actorId) {
  const server = new McpServer({ name: 'kingdom-trader-admin', version: '1.0.0' });
  const lim = z.number().int().min(1).max(100).optional();

  server.tool(
    'list_orders',
    'List customer orders (requests), newest first. Optional status filter (Received, Awaiting Payment, In Progress, Completed) and free-text search over ticket, order, name, title, contact.',
    { status: z.string().optional(), search: z.string().optional(), limit: lim },
    guard(actorId, 'orders.read', 'list_orders', async ({ status, search, limit = 25 }) => {
      const q = (search || '').trim().toLowerCase();
      const rows = (await all('requests'))
        .filter((r) => !status || String(r.status || 'Received').toLowerCase() === status.toLowerCase())
        .filter((r) => !q || [r.ticketId, r.orderId, r.name, r.title, r.contact].join(' ').toLowerCase().includes(q))
        .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))
        .slice(0, limit);
      return {
        count: rows.length,
        orders: rows.map((r) =>
          pick(r, ['id', 'ticketId', 'orderId', 'title', 'service', 'name', 'contact', 'platform', 'tier', 'amountDue', 'status', 'deliveryLink', 'note', 'createdAt'])),
      };
    })
  );

  server.tool(
    'list_licenses',
    'List licenses, newest first. Optional status filter (Active, Suspended).',
    { status: z.string().optional(), limit: lim },
    guard(actorId, 'licenses.read', 'list_licenses', async ({ status, limit = 25 }) => {
      const rows = (await all('licenses'))
        .filter((l) => !status || String(l.status).toLowerCase() === status.toLowerCase())
        .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))
        .slice(0, limit);
      return {
        count: rows.length,
        licenses: rows.map((l) =>
          pick(l, ['id', 'product', 'tier', 'status', 'licenseKey', 'ticketId', 'platform', 'accounts', 'accountInstruments', 'mt5AccountNumber', 'tradingViewUsername', 'maxSlots', 'instruments', 'vps', 'expiryDate', 'lastChangeAt', 'createdAt'])),
      };
    })
  );

  server.tool(
    'wallet_pending',
    'Wallet ledger entries waiting for admin action (pending or processing, excluding plan joins): deposits, withdrawals, purchases.',
    {},
    guard(actorId, 'wallet.read', 'wallet_pending', async () => {
      const rows = (await all('ledger'))
        .filter((e) => (e.status === 'pending' || e.status === 'processing') && e.type !== 'plan_join')
        .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
      return {
        count: rows.length,
        entries: rows.map((e) =>
          pick(e, ['id', 'name', 'email', 'type', 'mode', 'amount', 'status', 'method', 'service', 'refKind', 'refId', 'note', 'createdAt'])),
      };
    })
  );

  server.tool(
    'member_balance',
    'Completed wallet balance for one member, looked up by email or uid. Returns demo and real balances separately, plus their 10 most recent ledger entries.',
    { member: z.string().min(3) },
    guard(actorId, 'wallet.read', 'member_balance', async ({ member }) => {
      const col = db().collection('ledger');
      let snap = await col.where('email', '==', member.trim()).get();
      if (snap.empty) snap = await col.where('uid', '==', member.trim()).get();
      if (snap.empty) return { found: false };
      const rows = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
      const sum = (m) => money(rows.filter((e) => e.status === 'completed' && mode(e) === m).reduce((a, e) => a + e.amount, 0));
      return {
        found: true,
        name: rows[0].name || '',
        email: rows[0].email || '',
        balance: { demo: sum('demo'), real: sum('real') },
        recent: rows
          .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))
          .slice(0, 10)
          .map((e) => pick(e, ['type', 'mode', 'amount', 'status', 'method', 'createdAt'])),
      };
    })
  );

  server.tool(
    'withdrawals_waiting',
    'Plan withdrawals that members have requested and that are not yet released.',
    {},
    guard(actorId, 'withdrawals.read', 'withdrawals_waiting', async () => {
      const rows = (await all('withdrawals')).filter((w) => w.status === 'requested');
      return {
        count: rows.length,
        total: money(rows.reduce((a, w) => a + (w.amount || 0), 0)),
        withdrawals: rows.map((w) => pick(w, ['id', 'name', 'email', 'amount', 'status', 'createdAt'])),
      };
    })
  );

  server.tool(
    'plan_cohorts',
    'Investment plan cohorts (real-money contributions only): plan, join date, start, maturity, status, active members and totals. Also lists contributions still pending approval.',
    {},
    guard(actorId, 'plans.read', 'plan_cohorts', async () => {
      const con = (await all('contributions')).filter(isReal);
      const now = Date.now();
      const groups = {};
      for (const x of con) {
        if (!x.plan || !x.winStart) continue;
        const key = `${x.plan}-${x.winStart}${x.open ? 'o' : ''}`;
        const g = (groups[key] ||= { id: key, plan: x.plan, ws: x.winStart, open: !!x.open, members: [] });
        g.members.push(x);
      }
      const cohorts = Object.values(groups)
        .map((g) => {
          const startAt = g.members[0].startAt || g.ws + (g.open ? D : 3 * D);
          const mat = g.members[0].maturesAt || startAt + (PLAN_DAYS[g.plan] || 0) * D;
          const active = g.members.filter((m) => m.status === 'active');
          const settled = g.members.some((m) => m.status === 'settled' || m.status === 'closed');
          const status = !active.length && settled ? 'Settled' : now < startAt ? 'Starting' : now < mat ? 'Running' : 'Matured';
          return {
            id: g.id,
            plan: g.plan,
            joined: clean(g.ws, 'winStart'),
            starts: clean(startAt, 'startAt'),
            matures: clean(mat, 'mat'),
            status,
            activeMembers: active.length,
            activeTotal: money(active.reduce((a, m) => a + (m.amount || 0), 0)),
            members: active.map((m) => ({ name: m.name || m.email, amount: m.amount, invId: m.invId || '' })),
            _sort: g.ws,
          };
        })
        .sort((a, b) => b._sort - a._sort)
        .map(({ _sort, ...c }) => c);
      const pending = con
        .filter((c) => c.status === 'pending')
        .map((c) => pick(c, ['id', 'name', 'email', 'plan', 'amount', 'method', 'winStart']));
      return { cohorts, pendingContributions: pending };
    })
  );

  server.tool(
    'list_products',
    'List products with category, platforms, tiers, price and active/hidden state.',
    {},
    guard(actorId, 'products.read', 'list_products', async () => {
      const rows = await all('products');
      return {
        count: rows.length,
        products: rows.map((p) => pick(p, ['id', 'category', 'platforms', 'tiers', 'buyPrice', 'active', 'winRate', 'description'])),
      };
    })
  );

  server.tool(
    'get_settings',
    'Current exchange rate (USD to UGX) and plan target percentages.',
    {},
    guard(actorId, 'settings.read', 'get_settings', async () => {
      const fx = await db().collection('settings').doc('exchangeRate').get();
      const ps = await all('planSettings');
      return {
        exchangeRate: fx.exists ? clean(fx.data()) : null,
        planTargets: ps.map((p) => clean(p)),
      };
    })
  );

  // ---------------- WRITE TOOLS (role "assistant" or owner) ----------------
  const ORDER_STATUSES = ['Received', 'Awaiting Payment', 'In Progress', 'Completed'];

  server.tool(
    'update_order_status',
    'Change the status of one order (request) by its id from list_orders. Allowed: Received, Awaiting Payment, In Progress, Completed. Only the status field changes.',
    { id: z.string().min(1), status: z.enum(ORDER_STATUSES) },
    guard(actorId, 'orders.write', 'update_order_status', async ({ id, status }) => {
      const ref = db().collection('requests').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Order not found');
      const before = snap.data().status || 'Received';
      if (before === status) return { id, unchanged: true, status };
      await ref.update({ status });
      return { id, ticketId: snap.data().ticketId || '', before, after: status };
    }, { write: true })
  );

  server.tool(
    'set_license_status',
    'Suspend or re-activate one license by its id from list_licenses. Only licenses that are currently Active or Suspended can be toggled; anything else (for example Pending Payment) is refused.',
    { id: z.string().min(1), status: z.enum(['Active', 'Suspended']) },
    guard(actorId, 'licenses.write', 'set_license_status', async ({ id, status }) => {
      const ref = db().collection('licenses').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('License not found');
      const before = String(snap.data().status || '');
      if (!['active', 'suspended'].includes(before.toLowerCase())) {
        throw new Error(`License is "${before}". Only Active and Suspended licenses can be toggled.`);
      }
      if (before.toLowerCase() === status.toLowerCase()) return { id, unchanged: true, status: before };
      await ref.update({ status });
      return { id, product: snap.data().product || '', before, after: status };
    }, { write: true })
  );

  server.tool(
    'archive_pending_license',
    'Back up and delete one license that is still Pending Payment (id from list_licenses). The full document is first copied to the "archive_licenses" collection and checked, then removed. Licenses in any other status are refused. Without confirm:true it only PREVIEWS. Only call with confirm:true after the owner has agreed in chat.',
    { id: z.string().min(1), confirm: z.boolean().optional() },
    guard(actorId, 'licenses.write', 'archive_pending_license', async ({ id, confirm }) => {
      const ref = db().collection('licenses').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw new Error('License not found');
      const data = snap.data();
      const st = String(data.status || '');
      if (st.toLowerCase() !== 'pending payment') {
        throw new Error(`License is "${st}". Only Pending Payment licenses can be archived and deleted.`);
      }
      const info = { id, product: data.product || '', status: st };
      if (!confirm) return { ...info, preview: true, note: 'Nothing changed yet. Repeat with confirm:true after the owner agrees.' };
      const arch = db().collection('archive_licenses').doc(id);
      await arch.set({ ...data, _archivedAt: Date.now(), _archivedBy: actorId, _originalId: id });
      const check = await arch.get();
      if (!check.exists) throw new Error('Backup could not be verified; nothing was deleted.');
      await ref.delete();
      return { ...info, archivedTo: `archive_licenses/${id}`, deleted: true };
    }, { write: true })
  );

  // ---------------- OFFERS (same logic as the admin Offers tab) ----------------
  const auto14 = (m) => Math.round((m / 30) * 14 * 1.05);
  const autoYr = (m) => Math.round((m / 30) * 365 * 0.75);
  const rv = (t) => {
    const m = +t.rentPrice || 0;
    return { m, d: +t.rent14 > 0 ? +t.rent14 : auto14(m), y: +t.rentYear > 0 ? +t.rentYear : autoYr(m) };
  };

  server.tool(
    'list_offers',
    'List live offers with the original and discounted prices of each tier.',
    {},
    guard(actorId, 'products.read', 'list_offers', async () => {
      const rows = (await all('offers')).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return { count: rows.length, offers: rows };
    })
  );

  server.tool(
    'create_offer',
    'Put a percentage discount live on the rent prices of one product (same as the admin Offers tab). product = product id from list_products; pct 1-90; tierKeys optional (default all tiers); endsAt optional ISO date-time WITH timezone offset, e.g. 2026-12-11T23:59:00+03:00. Without confirm:true it only PREVIEWS the new prices. Only call with confirm:true after the owner has agreed in chat.',
    {
      product: z.string().min(1),
      pct: z.number().min(1).max(90),
      title: z.string().max(80).optional(),
      tierKeys: z.array(z.string()).optional(),
      endsAt: z.string().optional(),
      confirm: z.boolean().optional(),
    },
    guard(actorId, 'offers.write', 'create_offer', async ({ product, pct, title, tierKeys, endsAt, confirm }) => {
      const pref = db().collection('products').doc(product);
      const ps = await pref.get();
      if (!ps.exists) throw new Error('Product not found');
      const tiersAll = ps.data().tiers || [];
      if (!tiersAll.length) throw new Error('This product has no tiers saved.');
      const live = await db().collection('offers').where('product', '==', product).limit(1).get();
      if (!live.empty) throw new Error('This product already has a live offer. Remove it first.');
      const keys = tierKeys && tierKeys.length ? tierKeys : tiersAll.map((t) => t.key);
      const bad = keys.filter((k) => !tiersAll.some((t) => t.key === k));
      if (bad.length) throw new Error(`Unknown tier key(s): ${bad.join(', ')}`);
      let end = null;
      if (endsAt) {
        if (!/(Z|[+-]\d{2}:\d{2})$/.test(endsAt)) throw new Error('endsAt needs a timezone offset, e.g. +03:00');
        end = new Date(endsAt).getTime();
        if (!Number.isFinite(end) || end <= Date.now()) throw new Error('The end time is missing or already in the past.');
      }
      const f = 1 - pct / 100;
      const tiers = [];
      const nt = tiersAll.map((t) => {
        if (!keys.includes(t.key)) return t;
        const o = rv(t);
        const n = { m: Math.round(o.m * f * 100) / 100, d: Math.round(o.d * f), y: Math.round(o.y * f) };
        tiers.push({ key: t.key, name: t.name, orig: o, raw: { rentPrice: t.rentPrice || 0, rent14: t.rent14 || 0, rentYear: t.rentYear || 0 }, now: n });
        return { ...t, rentPrice: n.m, rent14: n.d, rentYear: n.y };
      });
      const info = {
        product, pct, title: title || 'Special offer', endsAt: end ? new Date(end).toISOString() : null,
        prices: tiers.map((x) => ({ tier: x.name, month: `${x.orig.m} -> ${x.now.m}`, days14: `${x.orig.d} -> ${x.now.d}`, year: `${x.orig.y} -> ${x.now.y}` })),
      };
      if (!confirm) return { ...info, preview: true, note: 'Nothing changed yet. Repeat with confirm:true after the owner agrees.' };
      const b = db().batch();
      b.update(pref, { tiers: nt, rentPrice: Math.min(...nt.map((x) => x.rentPrice)) });
      const oref = db().collection('offers').doc();
      b.set(oref, { title: info.title, product, pct, tiers, endsAt: end, active: true, createdAt: Date.now() });
      await b.commit();
      return { ...info, applied: true, offerId: oref.id };
    }, { write: true })
  );

  server.tool(
    'remove_offer',
    'Remove a live offer (id from list_offers) and put the original prices back exactly, same as the admin Remove button. Without confirm:true it only PREVIEWS. Only call with confirm:true after the owner has agreed in chat.',
    { id: z.string().min(1), confirm: z.boolean().optional() },
    guard(actorId, 'offers.write', 'remove_offer', async ({ id, confirm }) => {
      const oref = db().collection('offers').doc(id);
      const os = await oref.get();
      if (!os.exists) throw new Error('Offer not found');
      const o = os.data();
      const pref = db().collection('products').doc(o.product);
      const ps = await pref.get();
      const info = { id, product: o.product, title: o.title, pct: o.pct };
      if (!confirm) return { ...info, preview: true, note: 'Nothing changed yet. Repeat with confirm:true after the owner agrees.' };
      const b = db().batch();
      if (ps.exists) {
        const nt = (ps.data().tiers || []).map((t) => {
          const m = (o.tiers || []).find((x) => x.key === t.key);
          return m ? { ...t, rentPrice: m.raw.rentPrice, rent14: m.raw.rent14, rentYear: m.raw.rentYear } : t;
        });
        b.update(pref, { tiers: nt, rentPrice: Math.min(...nt.map((x) => x.rentPrice)) });
      }
      b.delete(oref);
      await b.commit();
      return { ...info, removed: true };
    }, { write: true })
  );

  // ------- MONEY-AFFECTING TOOLS: preview first, confirm:true to apply -------
  // Keep the same kind of timestamp the site already uses on that document.
  const stamp = (prev) =>
    prev && typeof prev.toDate === 'function' ? Timestamp.now()
    : typeof prev === 'number' ? Date.now()
    : new Date().toISOString();

  server.tool(
    'set_plan_target',
    'Change one plan target. plan is w2, m1, m3 or m6; target is a fraction (0.04 = 4%), allowed 0.5% to 100%. Without confirm:true it only PREVIEWS the change and shows how many real members are active in that plan. Only call with confirm:true after the owner has agreed in chat.',
    { plan: z.enum(['w2', 'm1', 'm3', 'm6']), target: z.number().min(0.005).max(1), confirm: z.boolean().optional() },
    guard(actorId, 'plans.write', 'set_plan_target', async ({ plan, target, confirm }) => {
      const ref = db().collection('planSettings').doc(plan);
      const snap = await ref.get();
      if (!snap.exists) throw new Error(`Plan setting "${plan}" not found`);
      const before = snap.data().target;
      const active = (await all('contributions')).filter((x) => isReal(x) && x.plan === plan && x.status === 'active');
      const info = {
        plan, before, after: target,
        activeRealMembers: active.length,
        activeRealCapital: money(active.reduce((a, m) => a + (m.amount || 0), 0)),
      };
      if (before === target) return { ...info, unchanged: true };
      if (!confirm) return { ...info, preview: true, note: 'Nothing changed yet. Repeat with confirm:true after the owner agrees.' };
      await ref.update({ target, updatedAt: stamp(snap.data().updatedAt) });
      return { ...info, applied: true };
    }, { write: true })
  );

  server.tool(
    'set_exchange_rate',
    'Change the USD to UGX rate. The new rate must be within 10% of the current one (bigger changes are done in the admin page). Without confirm:true it only PREVIEWS. Only call with confirm:true after the owner has agreed in chat.',
    { usdToUgx: z.number().min(1000).max(10000), confirm: z.boolean().optional() },
    guard(actorId, 'settings.write', 'set_exchange_rate', async ({ usdToUgx, confirm }) => {
      const ref = db().collection('settings').doc('exchangeRate');
      const snap = await ref.get();
      if (!snap.exists) throw new Error('Exchange rate setting not found');
      const before = snap.data().usdToUgx;
      if (Math.abs(usdToUgx - before) / before > 0.1) {
        throw new Error(`New rate differs from the current ${before} by more than 10%. Change it in the admin page instead.`);
      }
      const info = { before, after: usdToUgx };
      if (before === usdToUgx) return { ...info, unchanged: true };
      if (!confirm) return { ...info, preview: true, note: 'Nothing changed yet. Repeat with confirm:true after the owner agrees.' };
      await ref.update({ usdToUgx, updatedAt: stamp(snap.data().updatedAt) });
      return { ...info, applied: true };
    }, { write: true })
  );

  // ---------------- READ-ONLY CALCULATORS (change nothing) ----------------
  server.tool(
    'calc_payouts',
    'Read-only payout calculator for one plan cohort (cohort id from plan_cohorts). For every active real member: capital, plan-target gain and total owed. Optionally pass availableBalance to see the surplus or shortfall. Nothing is credited or changed.',
    { cohortId: z.string().min(3), availableBalance: z.number().min(0).optional() },
    guard(actorId, 'plans.read', 'calc_payouts', async ({ cohortId, availableBalance }) => {
      const con = (await all('contributions')).filter(isReal);
      const rows = con.filter(
        (x) => x.plan && x.winStart && `${x.plan}-${x.winStart}${x.open ? 'o' : ''}` === cohortId && x.status === 'active');
      if (!rows.length) return { found: false, note: 'No active real members in that cohort.' };
      const plan = rows[0].plan;
      const ps = await db().collection('planSettings').doc(plan).get();
      const planNow = ps.exists ? Number(ps.data().target) : NaN;
      // Each investment keeps the target it joined with (field t); the plan setting is only a fallback.
      const list = rows.map((m) => {
        const target = Number.isFinite(Number(m.t)) && m.t !== null && m.t !== '' ? Number(m.t) : planNow;
        if (!Number.isFinite(target)) throw new Error(`No target found for ${m.name || m.email || m.id}`);
        const capital = money(m.amount || 0);
        const gain = money(capital * target);
        return { name: m.name || m.email || '', email: m.email || '', invId: m.invId || '', target, capital, gain, owed: money(capital + gain) };
      });
      const target = planNow;
      const sum = (k) => money(list.reduce((a, m) => a + m[k], 0));
      const out = { found: true, cohortId, plan, planTargetNow: target, members: list.length, totalCapital: sum('capital'), totalGain: sum('gain'), totalOwed: sum('owed'), list };
      if (availableBalance != null) {
        const diff = money(availableBalance - out.totalOwed);
        out.availableBalance = availableBalance;
        out.surplus = diff >= 0 ? diff : 0;
        out.shortfall = diff < 0 ? -diff : 0;
        if (diff < 0) out.payRatioIfShort = Math.round((availableBalance / out.totalOwed) * 10000) / 10000;
      }
      return out;
    })
  );

  server.tool(
    'funds_check',
    'ESTIMATE of whether the single gateway account can cover what members are owed. Pass gatewayBalance in USD (entered by the owner). Adds completed real wallet balances, active real plan capital, plan-target gains on that capital and withdrawals waiting, then shows the headroom. Read-only.',
    { gatewayBalance: z.number().min(0) },
    guard(actorId, 'wallet.read', 'funds_check', async ({ gatewayBalance }) => {
      const ledger = (await allDocs('ledger')).filter((e) => e.status === 'completed' && mode(e) === 'real');
      const byMember = {};
      for (const e of ledger) {
        const k = e.email || e.uid || e.id;
        byMember[k] = (byMember[k] || 0) + (Number(e.amount) || 0);
      }
      const walletTotal = money(Object.values(byMember).filter((v) => v > 0).reduce((a, v) => a + v, 0));
      const active = (await allDocs('contributions')).filter((x) => isReal(x) && x.status === 'active');
      const targets = Object.fromEntries((await all('planSettings')).map((p) => [p.id, Number(p.target) || 0]));
      const planCapital = money(active.reduce((a, m) => a + (m.amount || 0), 0));
      const tOf = (m) => (m.t !== null && m.t !== '' && Number.isFinite(Number(m.t)) ? Number(m.t) : targets[m.plan] || 0);
      const planGains = money(active.reduce((a, m) => a + (m.amount || 0) * tOf(m), 0));
      const waiting = (await all('withdrawals')).filter((w) => w.status === 'requested');
      const withdrawals = money(waiting.reduce((a, w) => a + (w.amount || 0), 0));
      const totalOwed = money(walletTotal + planCapital + planGains + withdrawals);
      return {
        estimate: true,
        gatewayBalance,
        owed: { walletBalances: walletTotal, activePlanCapital: planCapital, planTargetGains: planGains, withdrawalsWaiting: withdrawals },
        totalOwed,
        headroom: money(gatewayBalance - totalOwed),
        covered: gatewayBalance >= totalOwed,
        assumptions: [
          'Only real-mode money is counted; demo balances are ignored.',
          'Withdrawals waiting may already be deducted from wallet balances, so the total can be slightly overstated (the safe side).',
          'Compare once against your gateway statement before relying on it.',
        ],
      };
    })
  );

  // Write tools that mirror each tab of the admin page (see adminOps.js)
  registerAdminOps({ server, z, actorId, db, guard, all, allDocs });

  return server;
}
