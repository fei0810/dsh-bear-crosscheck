import { open, readFile, rename, rm, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const PAID_SEARCH_UNIT_PRICE_FEN = 5;
const PAID_SEARCH_TOOLS = new Set(['exa_paid', 'parallel_paid']);
const paidBudgetContext = new AsyncLocalStorage();
const envRuntimes = new Map();

function budgetError(code, message, cause) {
  return Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });
}

export function validatePaidLedger(ledger) {
  const unlimited = ledger?.spending_mode === 'unlimited' && ledger.limit_fen === null;
  const bounded = ledger?.spending_mode !== 'unlimited' && Number.isSafeInteger(ledger?.limit_fen) && ledger.limit_fen >= 0;
  if (ledger?.payment_source !== 'balance' || !(unlimited || bounded) || !Array.isArray(ledger.transactions))
    throw new Error('Invalid authorized paid tool ledger');
  return ledger;
}

async function withLedgerLock(path, fn) {
  const lock = path + '.lock';
  let handle;
  for (let attempt = 0; attempt < 200; attempt++) {
    try { handle = await open(lock, 'wx', 0o600); break; }
    catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(r => setTimeout(r, 10)); }
  }
  if (!handle) throw budgetError('BEAR_PAID_LEDGER_LOCKED', 'Shared paid budget is locked');
  try {
    return await fn();
  } finally {
    await handle.close();
    await rm(lock, { force: true });
  }
}

function recalculate(ledger) {
  ledger.reserved_fen = ledger.transactions.reduce((sum, row) => sum + row.reserved_fen, 0);
  ledger.remaining_fen = ledger.limit_fen === null ? null : ledger.limit_fen - ledger.reserved_fen;
  ledger.confirmed_amount_cny = (ledger.transactions.reduce((sum, row) => sum + (row.actual_amount_cny === null || row.actual_amount_cny === undefined ? 0 : Math.round(Number(row.actual_amount_cny) * 100)), 0) / 100).toFixed(2);
}

// One shared ledger, including earlier paid probes. Reservations are never
// released on timeout/unknown settlement. No automatic paid retries.
async function update(path, fn) {
  return await withLedgerLock(path, async () => {
    const ledger = validatePaidLedger(JSON.parse(await readFile(path, 'utf8')));
    const result = fn(ledger);
    recalculate(ledger);
    await writeFile(path + '.pending', JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
    await rename(path + '.pending', path);
    return result;
  });
}

function budgetFen(budgetCny) {
  const value = Number(budgetCny);
  if (!Number.isFinite(value) || value < 0) throw budgetError('BEAR_PAID_BUDGET_INVALID', 'budget_cny must be a finite non-negative number');
  // Floor to whole fen so a fractional configured budget can never authorize
  // more than the user's stated amount through rounding.
  return Math.floor(value * 100 + 1e-9);
}

async function ensurePaidLedger(path, budgetCny) {
  if (typeof path !== 'string' || !path.trim()) throw budgetError('BEAR_PAID_BUDGET_UNCONFIGURED', 'A paid budget ledger path is required');
  const limit = budgetFen(budgetCny);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  return await withLedgerLock(path, async () => {
    let ledger;
    try {
      ledger = validatePaidLedger(JSON.parse(await readFile(path, 'utf8')));
      if (ledger.spending_mode === 'unlimited') throw budgetError('BEAR_PAID_LEDGER_INVALID', 'The plugin paid ledger must be bounded');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      ledger = {
        schema_version: 1,
        payment_source: 'balance',
        spending_mode: 'bounded',
        limit_fen: limit,
        reserved_fen: 0,
        remaining_fen: limit,
        confirmed_amount_cny: '0.00',
        transactions: [],
        created_at: new Date().toISOString(),
      };
    }
    // A private plugin ledger may be tightened by a later configuration, but
    // never silently increased. Cross-run reservations therefore stay authoritative.
    const effectiveLimit = Math.min(ledger.limit_fen, limit);
    if (ledger.limit_fen !== effectiveLimit) {
      ledger.limit_fen = effectiveLimit;
      recalculate(ledger);
      ledger.updated_at = new Date().toISOString();
    }
    const serialized = JSON.stringify(ledger, null, 2) + '\n';
    let existing = '';
    try { existing = await readFile(path, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (existing !== serialized) {
      await writeFile(path + '.pending', serialized, { mode: 0o600 });
      await rename(path + '.pending', path);
    }
    return ledger;
  });
}

export async function reservePaid(path, { request_id, tool, quantity, unit_price_fen = PAID_SEARCH_UNIT_PRICE_FEN, counts_as_search = true }) {
  if (!path || !Number.isSafeInteger(quantity) || quantity < 1 || unit_price_fen !== PAID_SEARCH_UNIT_PRICE_FEN) throw new Error('Verified paid quantity and shared budget required');
  return update(path, ledger => {
    const total = ledger.transactions.reduce((sum, row) => sum + row.reserved_fen, 0), cost = quantity * unit_price_fen;
    if (ledger.limit_fen !== null && total + cost > ledger.limit_fen) throw budgetError('BEAR_PAID_BUDGET_EXHAUSTED', 'Authorized shared paid tool budget exhausted');
    if (ledger.transactions.some(row => row.request_id === request_id)) throw budgetError('BEAR_PAID_DUPLICATE_DISPATCH', 'Duplicate paid dispatch');
    ledger.transactions.push({ request_id, tool, quantity, unit_price_fen, reserved_fen: cost,
      actual_amount_cny: null, state: 'reserved_before_dispatch', started_at: new Date().toISOString(), counts_as_search: Boolean(counts_as_search) });
    return cost;
  });
}

export async function settlePaid(path, requestId, { amount, state, token = null, evidence = null }) {
  return update(path, ledger => {
    const row = ledger.transactions.find(row => row.request_id === requestId);
    if (!row) throw new Error('Missing paid reservation');
    row.state = state; row.parse_token = token; row.finished_at = new Date().toISOString();
    if (amount !== null && amount !== undefined && Number.isFinite(Number(amount)) && Number(amount) >= 0) {
      const fen = Math.round(Number(amount) * 100);
      row.actual_amount_cny = (fen / 100).toFixed(2); row.amount_evidence = evidence;
      // Never silently free uncertain reservations or hide a price violation.
      if (fen > row.reserved_fen) { row.price_contract_violation = true; row.reserved_fen = fen; }
    }
  });
}

function denialFor(error) {
  if (error?.code === 'BEAR_PAID_SEARCH_LIMIT') return { reason_code: 'paid_search_limit_reached', status: 'paid_search_limit_reached' };
  if (error?.code === 'BEAR_PAID_BUDGET_EXHAUSTED') return { reason_code: 'budget_exhausted', status: 'paid_budget_exhausted' };
  if (error?.code === 'BEAR_PAID_BUDGET_UNCONFIGURED') return { reason_code: 'paid_budget_unconfigured', status: 'paid_budget_unconfigured' };
  return { reason_code: 'paid_ledger_error', status: 'paid_ledger_error' };
}

/**
 * Create an injectable paid-runtime. The ledger is shared and cumulative; the
 * search counter is per runtime/fork, matching max_searches_per_run semantics.
 */
export function createPaidRuntime({ ledgerPath = null, budgetCny = 0, maxSearchesPerRun = 40 } = {}) {
  const limit = budgetFen(budgetCny);
  if (!Number.isSafeInteger(maxSearchesPerRun) || maxSearchesPerRun < 0) throw budgetError('BEAR_PAID_SEARCH_LIMIT_INVALID', 'max_searches_per_run must be a non-negative safe integer');
  let searchesReserved = 0;
  let pendingSearches = 0;
  let queue = Promise.resolve();

  const snapshot = async () => {
    const ledger = await ensurePaidLedger(ledgerPath, budgetCny);
    return {
      budget_cny: Number((ledger.limit_fen / 100).toFixed(2)),
      limit_fen: ledger.limit_fen,
      reserved_fen: ledger.reserved_fen,
      remaining_fen: ledger.remaining_fen,
      confirmed_amount_cny: ledger.confirmed_amount_cny,
      searches_reserved: searchesReserved,
      pending_searches: pendingSearches,
      max_searches_per_run: maxSearchesPerRun,
      transaction_count: ledger.transactions.length,
    };
  };

  /** 无写入副作用的只读状态查询：绝不提前创建零额度账本。 */
  const readStatus = async () => {
    let ledger = null;
    if (ledgerPath) {
      try {
        ledger = validatePaidLedger(JSON.parse(await readFile(ledgerPath, 'utf8')));
      } catch (err) {
        if (err?.code !== 'ENOENT') ledger = null;
      }
    }
    const effectiveLimit = ledger ? Math.min(ledger.limit_fen, limit) : limit;
    const reservedFen = ledger?.reserved_fen ?? 0;
    const remainingFen = Math.max(0, effectiveLimit - reservedFen);
    return {
      configured: Boolean(ledgerPath && effectiveLimit > 0),
      budget_cny: Number((effectiveLimit / 100).toFixed(2)),
      limit_fen: effectiveLimit,
      reserved_fen: reservedFen,
      remaining_fen: remainingFen,
      confirmed_amount_cny: ledger?.confirmed_amount_cny ?? '0.00',
      searches_reserved: searchesReserved,
      pending_searches: pendingSearches,
      max_searches_per_run: maxSearchesPerRun,
    };
  };

  const reserve = ({ tool, requestId = randomUUID(), quantity = 1, countsAsSearch = true } = {}) => {
    if (typeof tool !== 'string' || !tool.trim()) return Promise.reject(budgetError('BEAR_PAID_TOOL_INVALID', 'A paid tool name is required'));
    const countSearch = Boolean(countsAsSearch);
    if (limit < PAID_SEARCH_UNIT_PRICE_FEN * quantity) return Promise.reject(budgetError('BEAR_PAID_BUDGET_EXHAUSTED', 'Authorized shared paid tool budget exhausted'));
    if (countSearch && searchesReserved + pendingSearches >= maxSearchesPerRun) return Promise.reject(budgetError('BEAR_PAID_SEARCH_LIMIT', 'Per-run paid search limit reached'));
    if (countSearch) pendingSearches += 1;
    const operation = queue.then(async () => {
      if (countSearch && searchesReserved >= maxSearchesPerRun) throw budgetError('BEAR_PAID_SEARCH_LIMIT', 'Per-run paid search limit reached');
      await ensurePaidLedger(ledgerPath, budgetCny);
      const reservedFen = await reservePaid(ledgerPath, { request_id: requestId, tool, quantity, counts_as_search: countSearch });
      if (countSearch) searchesReserved += 1;
      return { request_id: requestId, tool, reserved_fen: reservedFen, counts_as_search: countSearch };
    });
    queue = operation.catch(() => {});
    return operation.finally(() => { if (countSearch) pendingSearches = Math.max(0, pendingSearches - 1); });
  };

  const preflight = async (providers = []) => {
    const paid = [...new Set((Array.isArray(providers) ? providers : []).filter(p => PAID_SEARCH_TOOLS.has(p)))];
    if (!paid.length) return { allowed: true, reason_code: null, paid_providers: [] };
    if (!ledgerPath) return { allowed: false, reason_code: 'paid_budget_unconfigured', paid_providers: paid };
    if (limit < PAID_SEARCH_UNIT_PRICE_FEN) return { allowed: false, reason_code: 'budget_exhausted', paid_providers: paid };
    if (searchesReserved + pendingSearches >= maxSearchesPerRun) return { allowed: false, reason_code: 'paid_search_limit_reached', paid_providers: paid };
    try {
      const state = await snapshot();
      if (state.remaining_fen !== null && state.remaining_fen < PAID_SEARCH_UNIT_PRICE_FEN) return { allowed: false, reason_code: 'budget_exhausted', paid_providers: paid };
      return { allowed: true, reason_code: null, paid_providers: paid };
    } catch (error) {
      return { allowed: false, reason_code: denialFor(error).reason_code, paid_providers: paid };
    }
  };

  return {
    ledgerPath,
    budgetCny,
    maxSearchesPerRun,
    reserve,
    preflight,
    snapshot,
    readStatus,
    fork: () => createPaidRuntime({ ledgerPath, budgetCny, maxSearchesPerRun }),
    settle: async (reservationOrId, details) => {
      const id = typeof reservationOrId === 'string' ? reservationOrId : reservationOrId?.request_id;
      if (!id) throw budgetError('BEAR_PAID_RESERVATION_INVALID', 'A paid reservation is required');
      await ensurePaidLedger(ledgerPath, budgetCny);
      return settlePaid(ledgerPath, id, details);
    },
  };
}

export function withPaidRuntime(runtime, fn) {
  return paidBudgetContext.run(runtime, fn);
}

export function currentPaidRuntime() {
  return paidBudgetContext.getStore() ?? null;
}

function envPaidRuntime() {
  const raw = process.env.BEAR_PAID_BUDGET_CNY;
  if (raw === undefined || raw === '') return null;
  const budgetCny = Number(raw);
  const ledgerPath = process.env.BEAR_PAID_LEDGER_PATH ?? null;
  const rawMax = process.env.BEAR_MAX_PAID_SEARCHES_PER_RUN ?? process.env.BEAR_EXA_MAX_SEARCHES ?? process.env.BEAR_PARALLEL_MAX_SEARCHES ?? '40';
  const maxSearchesPerRun = Number(rawMax);
  const key = JSON.stringify([ledgerPath, budgetCny, maxSearchesPerRun]);
  if (!envRuntimes.has(key)) envRuntimes.set(key, createPaidRuntime({ ledgerPath, budgetCny, maxSearchesPerRun }));
  return envRuntimes.get(key);
}

export async function reservePaidSearch({ tool, requestId, quantity = 1, countsAsSearch = true } = {}) {
  try {
    const runtime = currentPaidRuntime() ?? envPaidRuntime();
    if (!runtime) return { allowed: true, enforced: false, reservation: null };
    const reservation = await runtime.reserve({ tool, requestId, quantity, countsAsSearch });
    return { allowed: true, enforced: true, reservation };
  } catch (error) {
    return { allowed: false, enforced: true, ...denialFor(error), message: String(error?.message ?? error) };
  }
}

export async function settlePaidSearch(reservation, details = {}) {
  if (!reservation?.request_id) return { ok: true, settled: false };
  try {
    const runtime = currentPaidRuntime() ?? envPaidRuntime();
    if (!runtime) return { ok: false, settled: false, error: 'Paid runtime is no longer available' };
    await runtime.settle(reservation.request_id, details);
    return { ok: true, settled: true };
  } catch (error) {
    return { ok: false, settled: false, error: String(error?.message ?? error) };
  }
}

export function paidSearchDenial(result) {
  return {
    status: result?.status ?? 'paid_budget_exhausted',
    reason_code: result?.reason_code ?? 'budget_exhausted',
    results: [],
  };
}
