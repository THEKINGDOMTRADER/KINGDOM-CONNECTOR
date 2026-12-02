import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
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
          pick(l, ['id', 'product', 'tier', 'status', 'licenseKey', 'ticketId', 'platform', 'accounts', 'mt5AccountNumber', 'tradingViewUsername', 'maxSlots', 'instruments', 'vps', 'expiryDate', 'createdAt'])),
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

  return server;
}
