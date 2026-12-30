// Runs the LND adapter and the journal against real LND nodes on a private regtest network. No real money is involved.
// Usage: node lnd-regtest.mjs <lnd binary> <new directory>. Needs bitcoind in the PATH and takes about five minutes.
// Everything listens on 127.0.0.1 only. The result is written to lnd-regtest.json in the new directory.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createJournal, reopenJournal } from './qsr-checkout-journal/journal.mjs';
import { fixtureProfile } from './qsr-checkout-journal/fixture-profiles.mjs';
import { createLndFixtureObserver, lndFixturePaymentId } from './qsr-checkout-profiles/lnd-lookup.mjs';
import { checkLndFixtureRefundInvoice, createLndFixturePayoutObserver, trackPath } from './qsr-checkout-profiles/lnd-payout.mjs';

const [lndBinary, directory] = process.argv.slice(2);
if (!lndBinary || !directory) throw new Error('Usage: node lnd-regtest.mjs <lnd binary> <new directory>');
const root = resolve(directory);
mkdirSync(root); // Fails when it exists, so a run never touches older data.

const price = 500_000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64');
const started = Date.now();
const processes = new Map();
const isRunning = (child) => child.exitCode === null && child.signalCode === null;
const say = (...words) => console.log(`${((Date.now() - started) / 1_000).toFixed(1).padStart(6)}s`, ...words);

/** An answer that can change while a program starts or a payment is under way. Any other error ends the run. */
class NotReady extends Error {}
async function until(label, check, limitMs = 90_000) {
  const end = Date.now() + limitMs;
  let last;
  while (Date.now() < end) {
    for (const [name, child] of processes) if (!isRunning(child)) throw new Error(`${name} stopped: ${child.failure ?? `see ${name}.log`}`);
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      if (!(error instanceof NotReady || error.message === 'fetch failed')) throw error;
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`Timed out: ${label}`, { cause: last });
}

async function freePorts(count) {
  const servers = Array.from({ length: count }, () => createServer());
  const ports = await Promise.all(servers.map((server) => new Promise((done, fail) => {
    server.once('error', fail).listen(0, '127.0.0.1', () => done(server.address().port));
  })));
  await Promise.all(servers.map((server) => new Promise((done) => { server.close(done); })));
  return ports;
}

const [rpcPort, blockPort, txPort, ...lndPorts] = await freePorts(12);
function start(name, command, args) {
  const log = openSync(join(root, `${name}.log`), 'a');
  const child = spawn(command, args, { stdio: ['ignore', log, log] });
  child.exited = new Promise((done) => {
    child.once('exit', done).once('error', (error) => { child.failure = error.message; done(); });
  });
  processes.set(name, child);
}
async function stop(name) {
  const child = processes.get(name);
  assert.ok(isRunning(child), `${name} is not running`);
  child.kill('SIGINT');
  const limit = setTimeout(() => child.kill('SIGKILL'), 60_000);
  await child.exited;
  clearTimeout(limit);
  processes.delete(name);
}

// Bitcoin
const rpcAuth = { user: 'regtest', password: randomBytes(16).toString('hex') };
async function chain(method, params = [], wallet = '') {
  const response = await fetch(`http://127.0.0.1:${rpcPort}/${wallet && `wallet/${wallet}`}`, {
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`${rpcAuth.user}:${rpcAuth.password}`).toString('base64')}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  const { result, error } = await response.json();
  if (error) throw new NotReady(`${method}: ${error.message}`);
  return result;
}
// Only the first block pays the wallet. It would otherwise write to the disk for every block, which takes a minute.
const mine = (blocks) => chain('generatetodescriptor', [blocks, 'raw(51)']);

// LND
const nodes = Object.fromEntries(['payer', 'provider', 'hop'].map((name, index) => {
  const [peer, rpc, rest] = lndPorts.slice(3 * index);
  return [name, { peer, rpc, rest, dir: join(root, name) }];
}));
const macaroonFile = (name) => join(nodes[name].dir, 'data/chain/bitcoin/regtest/admin.macaroon');
async function startNode(name, ...extra) {
  const { peer, rpc, rest, dir } = nodes[name];
  start(name, resolve(lndBinary), [
    `--lnddir=${dir}`, `--alias=${name}`, '--noseedbackup', '--nobootstrap', '--no-rest-tls',
    `--listen=127.0.0.1:${peer}`, `--rpclisten=127.0.0.1:${rpc}`, `--restlisten=127.0.0.1:${rest}`,
    '--bitcoin.regtest', '--bitcoin.node=bitcoind', '--bitcoin.defaultchanconfs=1', '--bitcoin.timelockdelta=24', '--trickledelay=50',
    `--bitcoind.rpchost=127.0.0.1:${rpcPort}`, `--bitcoind.rpcuser=${rpcAuth.user}`, `--bitcoind.rpcpass=${rpcAuth.password}`,
    `--bitcoind.zmqpubrawblock=tcp://127.0.0.1:${blockPort}`, `--bitcoind.zmqpubrawtx=tcp://127.0.0.1:${txPort}`, ...extra,
  ]);
  const info = await until(`${name} is ready`, async () => {
    const state = existsSync(macaroonFile(name)) && await call(name, 'GET', '/v1/getinfo');
    return state.synced_to_chain && state;
  });
  nodes[name].key = info.identity_pubkey;
}
async function request(name, method, path, body, macaroon = readFileSync(macaroonFile(name)).toString('hex'), signal) {
  return fetch(`http://127.0.0.1:${nodes[name].rest}${path}`, {
    method, signal, headers: { 'Grpc-Metadata-macaroon': macaroon }, body: body && JSON.stringify(body),
  });
}
async function call(...args) {
  const response = await request(...args);
  const body = await response.json();
  if (!response.ok) throw new NotReady(`${args.slice(0, 3).join(' ')}: ${response.status} ${body.message}`);
  return body;
}
// Payment calls answer with a stream. An open payment never ends it, so `first` takes one message and leaves.
async function payments(name, method, path, body, { first = false } = {}) {
  const controller = new AbortController();
  const response = await request(name, method, path, body, undefined, controller.signal);
  const messages = [];
  let text = '';
  for await (const chunk of response.body) {
    text += Buffer.from(chunk).toString();
    const lines = text.split('\n');
    text = lines.pop();
    for (const line of lines) if (line) messages.push(JSON.parse(line));
    if (first && messages.length > 0) break;
  }
  controller.abort();
  if (text.trim()) messages.push(JSON.parse(text));
  const { result, error = messages.at(-1) } = messages.at(-1);
  return result ? { http: response.status, status: result.status, failureReason: result.failure_reason, payment: result }
    : { http: response.status, code: error.code, message: error.message.replace(/ Valid until .*/, '') };
}

function newSecret() {
  const preimage = randomBytes(32);
  return { preimage: preimage.toString('hex'), hash: createHash('sha256').update(preimage).digest('hex') };
}
async function addInvoice(name, { hash, preimage }, { hold = false, expiry = 600, amount = price } = {}) {
  const terms = { value_msat: String(amount), expiry: String(expiry), cltv_expiry: '24' };
  return hold ? call(name, 'POST', '/v2/invoices/hodl', { ...terms, hash: b64(hash) })
    : call(name, 'POST', '/v1/invoices', { ...terms, r_preimage: b64(preimage) });
}
const settle = ({ preimage }, name = 'provider') => call(name, 'POST', '/v2/invoices/settle', { preimage: b64(preimage) });
const cancel = ({ hash }, name = 'provider') => call(name, 'POST', '/v2/invoices/cancel', { payment_hash: b64(hash) });
const send = (name, invoice, fields = {}) => payments(name, 'POST', '/v2/router/send', {
  payment_request: invoice.payment_request, timeout_seconds: 30, fee_limit_msat: '100000', no_inflight_updates: true, ...fields,
});
const track = (name, { hash }) => payments(name, 'GET', trackPath(hash), undefined, { first: true });

/** Start a payment that is awaited later. A run that fails before that must still stop every program. */
function inBackground(promise) {
  promise.catch(() => {});
  return promise;
}

// Send one part over a fixed path. `total` is what the payer promises for all parts together. Without an invoice the
// payment carries its own preimage.
async function sendPart(path, secret, invoice, amount, total, from = 'payer') {
  const { channels } = await call(from, 'GET', '/v1/channels');
  const { route } = await call(from, 'POST', '/v2/router/route', {
    amt_msat: String(amount), final_cltv_delta: 24, ...invoice && { payment_addr: invoice.payment_addr },
    outgoing_chan_id: channels.find((channel) => channel.remote_pubkey === nodes[path[0]].key).chan_id,
    hop_pubkeys: path.map((name) => b64(nodes[name].key)),
  });
  if (invoice) route.hops.at(-1).mpp_record = { payment_addr: invoice.payment_addr, total_amt_msat: String(total) };
  else route.hops.at(-1).custom_records = { 5482373484: b64(secret.preimage) };
  const result = await call(from, 'POST', '/v2/router/route/send', { payment_hash: b64(secret.hash), route });
  return result.failure?.code ?? result.status;
}
const connect = (from, to) => call(from, 'POST', '/v1/peers', {
  addr: { pubkey: nodes[to].key, host: `127.0.0.1:${nodes[to].peer}` }, perm: true,
}).catch((error) => { if (!error.message.includes('already connected')) throw error; });
/** A node that has just started fails a payment for good while its channel is not active, and it can be slow to reconnect. */
async function reconnect(name, others) {
  for (const other of others) await connect(name, other);
  await until(`the channels of ${name} are active`, async () =>
    (await call(name, 'GET', '/v1/channels')).channels.filter((channel) => channel.active).length === others.length);
}
const direct = ['provider'];
const viaHop = ['hop', 'provider'];

// The part of a lookup that the adapter reads, and what explains it. LND also returns the preimage, even of an unpaid
// invoice. It is dropped here at once and must never reach a log or a customer.
const invoiceFields = ['r_hash', 'value_msat', 'amt_paid_msat', 'state', 'preimage_released', 'creation_date', 'expiry',
  'settle_date', 'is_keysend', 'is_amp'];
const htlcFields = ['state', 'amt_msat', 'accept_time', 'resolve_time'];
const paymentFields = ['payment_hash', 'value_msat', 'status', 'failure_reason', 'payment_preimage'];
const reducePayment = (payment) => ({
  ...pick(payment, paymentFields),
  htlcs: payment.htlcs.map(({ status, route }) => ({ status, route: pick(route, ['total_amt_msat', 'total_fees_msat']) })),
});
const pick = (source, fields) => Object.fromEntries(fields.map((field) => {
  assert.notEqual(source[field], undefined, `LND reported no ${field}`);
  return [field, source[field]];
}));

// The readers ask for one answer after the other and cannot wait. So the answers are fetched first and handed over then.
const domain = { network: fixtureProfile.network, issuer: fixtureProfile.receiver };
const point = ({ channel_point }) => ({ channel_point });
/** The channels of the provider that are closing or closed. */
async function channelAnswers() {
  const pending = await call('provider', 'GET', '/v1/channels/pending');
  const { channels } = await call('provider', 'GET', '/v1/channels/closed');
  const reduce = (list) => list.map(({ channel }) => ({ channel: point(channel) }));
  return {
    '/v1/channels/pending': { ...domain, pending: {
      waiting_close_channels: reduce(pending.waiting_close_channels),
      pending_force_closing_channels: reduce(pending.pending_force_closing_channels),
    } },
    '/v1/channels/closed': { ...domain, closed: { channels: channels.map(point) } },
  };
}
const fromAnswers = (answers) => ({ method, path }) => {
  assert.equal(method, 'GET');
  assert.ok(path in answers, `Unexpected lookup ${path}`);
  return answers[path];
};
/** What LND says about a payment, or null if it does not know one. */
async function paymentAnswer(secret) {
  const answer = await track('provider', secret);
  if (!answer.payment && answer.message !== "payment isn't initiated") throw new Error(`Lookup failed: ${answer.message}`);
  return answer.payment ? { ...domain, payment: reducePayment(answer.payment) } : null;
}
/** Check a refund invoice as an operator has to before the approval. */
async function checkRefundInvoice({ hash }, { payment_request: paymentRequest }, owedMsat, limits = {}) {
  const { payment_hash, num_msat, timestamp, expiry, features } = await call('provider', 'GET', `/v1/payreq/${paymentRequest}`);
  return checkLndFixtureRefundInvoice({
    paymentRequest, owedMsat, clock: Date.now, ...limits, readFixtureLookup: fromAnswers({
      [`/v1/payreq/${paymentRequest}`]: { ...domain, decoded: { payment_hash, num_msat, timestamp, expiry, features } },
      [trackPath(payment_hash)]: await paymentAnswer({ hash: payment_hash ?? hash }), ...await channelAnswers(),
    }),
  });
}

const cases = {};
/** Create the invoice first and the order second, so that a stop in between leaves only an invoice nobody knows. */
async function openCase(name, { quoteLifetimeMs = 600_000, invoice: terms, withoutInvoice = false } = {}) {
  const secret = newSecret();
  const invoice = withoutInvoice ? null : await addInvoice('provider', secret, terms);
  let now = Date.now();
  const policy = {
    inventoryUnits: 10, allocationUnits: 10, priceMsat: price, quoteLifetimeMs, maxUnpaidQuotes: 1, maxReservedUnits: 10,
  };
  const path = join(root, `${name}.sqlite`);
  writeFileSync(path, ''); // The journal only opens a file that its caller created.
  let journal = createJournal(path, { clock: () => now, policy });
  const orderId = `fixture-regtest-${name}`;
  const order = journal.quote({ orderId, paymentId: lndFixturePaymentId(secret.hash), beneficiary: 'fixture-regtest-beneficiary' });
  const record = { paymentHash: secret.hash, quoteLifetimeMs, createdAt: order.createdAt, observations: [] };
  cases[name] = record;
  let known;
  /** Ask LND for the invoice, and let `read` use the observer that answers from it. */
  async function lookUp(read) {
    const response = await request('provider', 'GET', `/v1/invoice/${secret.hash}`);
    const body = await response.json();
    now = Date.now();
    // Status and code alone are not enough, because LND also answers an unknown path with HTTP 404 and code 5.
    const missing = response.status === 404 && ['unable to locate invoice', 'there are no existing invoices'].includes(body.message);
    if (!missing && !response.ok) throw new Error(`Lookup failed: ${response.status} ${body.message}`);
    const invoice = missing ? null
      : { ...pick(body, invoiceFields), htlcs: body.htlcs.map((htlc) => pick(htlc, htlcFields)) };
    const { orderId: _, ...outcome } = read(createLndFixtureObserver({
      journal, readFixtureLookup: fromAnswers({ [`/v1/invoice/${secret.hash}`]: invoice && { ...domain, invoice } }),
    }));
    return { invoice, outcome };
  }
  async function observe() {
    const { invoice, outcome } = await lookUp((observer) => observer.observeOrder(orderId));
    const facts = JSON.stringify([invoice, outcome]);
    if (facts !== known) {
      known = facts;
      record.observations.push({ at: now, invoice, outcome });
      say(name.padEnd(20), (invoice?.state ?? 'no invoice').padEnd(14),
        (invoice?.htlcs.map((htlc) => `${htlc.state} ${htlc.amt_msat}`).join(', ') ?? '').padEnd(42), Object.values(outcome).join(' '));
    }
    return { invoice, outcome };
  }

  /** Approve one refund to a new invoice of the customer, and return how to send and observe it. */
  async function approveRefund(terms = {}) {
    const { liability: reason, paidMsat: amountMsat, paymentId } = journal.readOrder(orderId);
    const refund = newSecret();
    const refundInvoice = await addInvoice('payer', refund, { ...terms, amount: amountMsat });
    const { status: checked, payoutId, refundInvoice: fitting } = await checkRefundInvoice(
      refund, refundInvoice, amountMsat, { minLifetimeMs: 0 }); // The trial cannot wait for five minutes.
    assert.equal(checked, 'refund-ready');
    record.payouts ??= [];
    const number = record.payouts.length + 1;
    const approval = {
      orderId, paymentId, amountMsat, network: fixtureProfile.network, provider: fixtureProfile.receiver, reason,
      approvalId: `fixture-approval-${number}`, destination: `fixture-refund-invoice-${number}`, payoutId, refundInvoice: fitting,
    };
    assert.equal(journal.beginCompensation(approval).executionAuthorized, true);
    const { expiresAt: invoiceExpiresAt, closedChannels } = fitting;
    const payout = { paymentHash: refund.hash, amountMsat, reason, invoiceExpiresAt, closedChannels, observations: [] };
    record.payouts.push(payout);
    // A new process that knows nothing but the journal.
    const restart = () => {
      journal.close();
      journal = reopenJournal(path, { clock: () => now });
    };
    return {
      secret: refund,
      send(fields) {
        restart();
        const { paymentRequest } = journal.readPayoutStatus(orderId, payoutId).refundInvoice;
        return send('provider', { payment_request: paymentRequest }, fields);
      },
      sendParts: (parts) => parts.map(([path, amount]) =>
        inBackground(sendPart(path, refund, refundInvoice, amount, amountMsat, 'provider'))),
      /** What the customer's own node says about this refund. */
      async askCustomer() {
        const { state, htlcs } = await call('payer', 'GET', `/v1/invoice/${refund.hash}`);
        const collected = htlcs.filter((htlc) => htlc.state === 'SETTLED').reduce((sum, htlc) => sum + Number(htlc.amt_msat), 0);
        payout.customer = { state, collectedMsat: collected };
        return payout.customer;
      },
      async observe() {
        now = Date.now();
        const answer = await paymentAnswer(refund);
        const payment = answer?.payment ?? null;
        const channels = await channelAnswers();
        const answers = { [trackPath(refund.hash)]: answer, ...channels };
        restart();
        const { status } = createLndFixturePayoutObserver({ journal, clock: () => now, readFixtureLookup: fromAnswers(answers) })
          .observePayout({ orderId, payoutId });
        const last = payout.observations.at(-1);
        if (last?.outcome === status && last.payment?.failure_reason === payment?.failure_reason) return status;
        payout.observations.push({ at: now, payment, channels, outcome: status });
        say(`${name} refund ${number}`.padEnd(35), (payment ? `${payment.status} ${payment.failure_reason}` : 'no payment').padEnd(42), status);
        return status;
      },
    };
  }
  return {
    secret, invoice, observe, approveRefund,
    findLaterPayment: () => lookUp((observer) => observer.findLaterPayment(orderId)),
    recordLaterPayment: () => lookUp((observer) => observer.recordLaterPayment(orderId)),
    when: (state, limitMs) => until(`${name} is ${state}`, async () => (await observe()).invoice.state === state, limitMs),
  };
}

async function setUp() {
  mkdirSync(join(root, 'bitcoind'));
  start('bitcoind', 'bitcoind', [
    '-regtest', `-datadir=${join(root, 'bitcoind')}`, '-server', '-listen=0', '-txindex=1', '-fallbackfee=0.0002',
    '-rpcbind=127.0.0.1', '-rpcallowip=127.0.0.1', `-rpcport=${rpcPort}`, `-rpcuser=${rpcAuth.user}`,
    `-rpcpassword=${rpcAuth.password}`, `-zmqpubrawblock=tcp://127.0.0.1:${blockPort}`, `-zmqpubrawtx=tcp://127.0.0.1:${txPort}`,
  ]);
  await until('bitcoind is ready', () => chain('getblockchaininfo'));
  await chain('createwallet', ['miner']);
  await chain('generatetoaddress', [1, await chain('getnewaddress', [], 'miner')], 'miner');
  await mine(100);
  await Promise.all(Object.keys(nodes).map((name) => startNode(name)));
  for (const name of ['payer', 'hop']) {
    const { address } = await call(name, 'GET', '/v1/newaddress');
    for (let output = 0; output < 2; output += 1) await chain('sendtoaddress', [address, 1], 'miner');
  }
  await mine(1);
  for (const [from, to] of [['payer', 'provider'], ['payer', 'hop'], ['hop', 'provider']]) {
    await connect(from, to);
    await until('a channel opens', () => call(from, 'POST', '/v1/channels', {
      node_pubkey: b64(nodes[to].key), local_funding_amount: '2000000', push_sat: '800000', min_confs: 1,
    }));
  }
  await mine(6);
  // A channel can be known before its nodes are. LND then refuses the payment address of an invoice, because it does not know yet
  // that the receiver supports one.
  await until('every node knows every channel and every node', async () => (await Promise.all(Object.keys(nodes).map((name) =>
    call(name, 'GET', '/v1/graph')))).every(({ edges, nodes: known }) =>
    edges.filter((edge) => edge.node1_policy && edge.node2_policy).length === 3 &&
    known.filter(({ features }) => features[14] || features[15]).length === 3));
  say('network ready');
}

async function customerPayments() {
  const paid = async (name, amounts, options) => {
    const order = await openCase(name, options);
    await order.observe();
    const total = amounts.reduce((sum, amount) => sum + amount, 0);
    const results = await Promise.all(amounts.map((amount, index) =>
      sendPart(index === 0 ? direct : viaHop, order.secret, order.invoice, amount, total)));
    cases[name].payer = results;
    return order;
  };
  await (await openCase('no-invoice', { withoutInvoice: true })).observe();
  const exact = await paid('exact', [500_000]);
  await exact.when('SETTLED');
  // Somebody else pays the same invoice again. The observer no longer looks at it.
  const again = async (send) => {
    const result = await send();
    await sleep(3_000);
    return { result, ...pick(await call('provider', 'GET', `/v1/invoice/${exact.secret.hash}`), ['state', 'amt_paid_msat']) };
  };
  cases.exact.paidAgain = {
    ordinary: await again(() => sendPart(direct, exact.secret, exact.invoice, price, price, 'hop')),
    // Whoever has the preimage can send it along, as in a payment without an invoice. LND was not told to accept those.
    withPreimage: await again(() => sendPart(direct, exact.secret, null, price, null, 'hop')),
    // The journal's own check finds it, and then records it as owed.
    check: await exact.findLaterPayment(),
    recorded: (await exact.recordLaterPayment()).outcome,
  };
  await (await paid('two-parts', [200_000, 300_000])).when('SETTLED');
  await (await paid('below-price', [499_999])).observe();
  await (await paid('excess', [750_000])).when('SETTLED');
  const claimant = await paid('above-double', [1_500_000]);
  await claimant.when('SETTLED');
  const late = await paid('after-quote-expiry', [500_000], { quoteLifetimeMs: 1 });
  await late.when('SETTLED');

  await Promise.all([
    (async () => {
      const order = await openCase('unpaid', { invoice: { expiry: 4 } });
      await order.observe();
      await order.when('CANCELED');
      const { creation_date: created, expiry } = cases.unpaid.observations.at(-1).invoice;
      cases.unpaid.canceledAfterExpiryMs = cases.unpaid.observations.at(-1).at - 1_000 * (Number(created) + Number(expiry));
      cases.unpaid.payer = [await sendPart(direct, order.secret, order.invoice, price, price)];
    })(),
    (async () => {
      const order = await openCase('one-part-missing', { invoice: { expiry: 30 } });
      const part = inBackground(sendPart(direct, order.secret, order.invoice, 200_000, price));
      await until('the part arrives', async () => (await order.observe()).invoice.htlcs.length === 1);
      await order.when('CANCELED');
      cases['one-part-missing'].payer = [await part];
    })(),
    (async () => {
      const order = await openCase('hold-canceled', { invoice: { hold: true } });
      const payment = inBackground(send('payer', order.invoice));
      await order.when('ACCEPTED');
      await cancel(order.secret);
      await order.when('CANCELED');
      cases['hold-canceled'].payer = [(await payment).status];
    })(),
  ]);

  const settleDelayMs = [];
  for (let round = 0; round < 10; round += 1) {
    const secret = newSecret();
    const invoice = await addInvoice('provider', secret);
    assert.equal((await send('payer', invoice)).status, 'SUCCEEDED');
    const paidAt = Date.now();
    await until('LND reports the payment', async () => (await call('provider', 'GET', `/v1/invoice/${secret.hash}`)).state === 'SETTLED');
    settleDelayMs.push(Date.now() - paidAt);
  }
  return { settleDelayMs, claimant, late };
}

/** A credential that can only look up one invoice, and what it still reveals. */
async function lookupCredential() {
  const { macaroon } = await call('provider', 'POST', '/v1/macaroon', {
    permissions: [{ entity: 'uri', action: '/lnrpc.Lightning/LookupInvoice' }],
  });
  const secret = newSecret();
  const invoice = await addInvoice('provider', secret);
  const lookup = await request('provider', 'GET', `/v1/invoice/${secret.hash}`, undefined, macaroon);
  const refused = await request('provider', 'POST', '/v2/router/send', { payment_request: invoice.payment_request, timeout_seconds: 5 }, macaroon);
  const answer = async (response) => {
    const { error, ...rest } = await response.json();
    const { code, message } = error ?? rest;
    return { http: response.status, code, message };
  };
  return {
    lookup: lookup.status, showsPreimageOfUnpaidInvoice: (await lookup.json()).r_preimage === b64(secret.preimage),
    payment: await answer(refused), refundLookup: await answer(await request('provider', 'GET', trackPath(secret.hash), undefined, macaroon)),
    unknownPath: await answer(await request('provider', 'GET', `/v1/invoices/${secret.hash}`)),
  };
}

/** Refund invoices that must not be approved, as LND decodes them. */
async function refundInvoiceChecks() {
  const out = {};
  const check = async (name, secret, invoice, owedMsat = price) => {
    out[name] = (await checkRefundInvoice(secret, invoice, owedMsat)).status;
  };
  const fresh = async (terms) => { const secret = newSecret(); return [secret, await addInvoice('payer', secret, terms)]; };
  await check('fitting', ...await fresh());
  await check('asksForMore', ...await fresh({ amount: 2 * price }));
  await check('asksForNoAmount', ...await fresh({ amount: 0 }));
  const short = await fresh({ expiry: 1 });
  await sleep(2_100);
  await check('expired', ...short);
  await check('livesForAYear', ...await fresh({ expiry: 31_536_000 }));
  const paid = await fresh();
  await send('provider', paid[1]);
  await check('paidBefore', ...paid);
  await check('reusableAmp', {}, await call('payer', 'POST', '/v1/invoices', { value_msat: String(price), is_amp: true }));
  say('refund invoices', JSON.stringify(out));
  return out;
}

/** Refunds go from the provider to an invoice of the customer. */
async function refunds() {
  const out = {};
  const make = async (terms) => { const secret = newSecret(); return { secret, invoice: await addInvoice('payer', secret, terms) }; };
  const steps = async (name, refund, ...actions) => {
    out[name] = {};
    for (const [step, action] of actions) {
      const { payment: _, ...result } = await (action ?? (() => track('provider', refund.secret)))();
      out[name][step] = result;
    }
    say(`refund ${name}`, Object.values(out[name]).map((result) => result?.status ?? result?.message).join(' > '));
  };
  const again = (refund) => () => send('provider', refund.invoice);
  const paid = await make();
  const retried = await make();
  const refused = await make();
  const expired = await make({ expiry: 1 });
  await cancel(refused.secret, 'payer');
  await sleep(2_500);
  await Promise.all([
    steps('paid', paid, ['before'], ['send', again(paid)], ['after'], ['sendAgain', again(paid)],
      ['afterDelete', async () => {
        await call('provider', 'DELETE', `/v1/payment?payment_hash=${encodeURIComponent(trackPath(paid.secret.hash).split('/').at(-1))}`);
        return track('provider', paid.secret);
      }]),
    steps('invoice-expired', expired, ['send', again(expired)], ['after']),
    steps('invoice-canceled', refused, ['send', again(refused)], ['after']),
    // The first attempt may use no existing channel. The second one is what an operator must never do.
    steps('failed-then-paid', retried, ['send', () => send('provider', retried.invoice, { outgoing_chan_ids: ['1'] })], ['after'],
      ['sendAgain', again(retried)], ['afterSecond']),
    ...['settle', 'cancel'].map(async (end) => {
      const held = await make({ hold: true });
      const payment = inBackground(send('provider', held.invoice, { timeout_seconds: 2 }));
      await until('the refund is held', async () => (await call('payer', 'GET', `/v1/invoice/${held.secret.hash}`)).state === 'ACCEPTED');
      await sleep(4_000);
      await steps(`timeout-then-${end}`, held, ['afterTimeout'], ['sendAgain', again(held)],
        ['send', async () => { await (end === 'settle' ? settle : cancel)(held.secret, 'payer'); return payment; }], ['after'],
        // LND writes the time limit into a finished payment a moment later.
        ['later', async () => { await sleep(5_000); return track('provider', held.secret); }]);
    }),
  ]);

  // The provider's node stops while a refund is on its way.
  const open = await make({ hold: true });
  const interrupted = send('provider', open.invoice).catch(() => {});
  await until('the refund is held', async () => (await call('payer', 'GET', `/v1/invoice/${open.secret.hash}`)).state === 'ACCEPTED');
  await stop('provider');
  await interrupted;
  await startNode('provider');
  await reconnect('provider', ['payer', 'hop']);
  await steps('provider-restarted', open, ['afterRestart'], ['sendAgain', again(open)], ['later', async () => {
    await settle(open.secret, 'payer');
    return until('the refund ends', async () => {
      const result = await track('provider', open.secret);
      return result.status !== 'IN_FLIGHT' && result;
    });
  }]);
  return out;
}

/** The first refund of a claim fails, because the customer canceled its invoice. */
async function refundFails(order) {
  const first = await order.approveRefund({ expiry: 5 });
  await first.observe();
  await cancel(first.secret, 'payer');
  await first.send();
  await first.observe();
  return first;
}

/** Once its invoice can no longer be paid, a second refund starts. It runs into its time limit and still succeeds. */
async function refundSucceeds(order, first) {
  await until('the failed refund is closed', async () => (await first.observe()) === 'payout-failed');
  const second = await order.approveRefund({ hold: true });
  const payment = inBackground(second.send({ timeout_seconds: 2 }));
  await until('the refund is held', async () => (await call('payer', 'GET', `/v1/invoice/${second.secret.hash}`)).state === 'ACCEPTED');
  await sleep(4_000);
  await second.observe();
  await settle(second.secret, 'payer');
  await payment;
  await sleep(5_000);
  await second.observe();
}

/** Close a channel without its other side, as a node does after its peer has been gone for too long. */
async function forceClose(from, to) {
  const { channels } = await call(from, 'GET', '/v1/channels');
  const [txid, index] = channels.find((channel) => channel.remote_pubkey === nodes[to].key).channel_point.split(':');
  const closing = new AbortController();
  request(from, 'DELETE', `/v1/channels/${txid}/${index}?force=true`, undefined, undefined, closing.signal).catch(() => {});
  await until('the closing transaction is sent', async () =>
    (await chain('gettxspendingprevout', [[{ txid, vout: Number(index) }]]))[0].spendingtxid);
  closing.abort();
  await mine(1);
  say(`${from} closed its channel with ${to}`);
}
/** Mine blocks until `check` holds. Returns how many it took, with the one that closed the channel. */
async function mineUntil(check) {
  let blocks = 1;
  for (; !await check(); blocks += 1) {
    assert.ok(blocks < 20, 'No final state after 20 blocks');
    await mine(1);
    await sleep(1_500);
  }
  return blocks;
}

/**
 * Release the preimage while the payer is gone, then let the payer close the channel. A refund of an older claim is on its
 * way over the same channel and over the other one. The customer collects it while the provider is gone.
 */
async function lostChannel(claimant) {
  const orders = {};
  const refund = await claimant.approveRefund({ hold: true });
  refund.sendParts([[['payer'], 200_000], [['hop', 'payer'], 300_000]]);
  await until('the refund arrives', async () => (await refund.askCustomer()).state === 'ACCEPTED');
  await refund.observe();
  for (const [name, parts] of Object.entries({
    'part-lost': [[direct, 200_000], [viaHop, 300_000]],
    'part-lost-price-kept': [[direct, 100_000], [viaHop, 500_000]],
    'all-lost': [[direct, 250_000], [direct, 250_000]], // Too small for an own output in the closing transaction.
    'claimed-on-chain': [[direct, 500_000]],
  })) {
    // On the real chain the blocks take far longer than a quote. So the quotes end first here as well.
    const order = await openCase(name, { quoteLifetimeMs: 10_000, invoice: { hold: true } });
    const total = parts.reduce((sum, [, amount]) => sum + amount, 0);
    for (const [path, amount] of parts) sendPart(path, order.secret, order.invoice, amount, total).catch(() => {}); // The payer stops.
    await order.when('ACCEPTED');
    orders[name] = order;
  }
  const observeAll = async () => { for (const order of Object.values(orders)) await order.observe(); };
  await stop('payer');
  for (const order of Object.values(orders)) await settle(order.secret);
  await until('the other channel pays', async () => {
    await observeAll();
    return ['part-lost', 'part-lost-price-kept'].every((name) =>
      cases[name].observations.at(-1).invoice.htlcs.some((htlc) => htlc.state === 'SETTLED'));
  });
  say('released, payer gone. Restart with the option that shows PENDING_SETTLE');
  await stop('provider');
  await startNode('provider', '--invoices.usestatuspendingsettle');
  await observeAll();
  await stop('provider');

  await startNode('payer');
  await connect('payer', 'hop');
  await settle(refund.secret, 'payer');
  await until('one part of the refund is collected', async () => (await refund.askCustomer()).collectedMsat === 300_000);
  await forceClose('payer', 'provider');
  await startNode('provider');
  await reconnect('provider', ['hop']);
  const blocks = await mineUntil(async () => {
    await observeAll();
    return Object.keys(orders).every((name) => cases[name].observations.at(-1).invoice.state !== 'ACCEPTED');
  });
  await mineUntil(async () => await refund.observe() !== 'payout-in-flight' && (await refund.askCustomer()).state !== 'ACCEPTED');
  return { orders, blocks };
}

/** The customer collects a refund, but the provider's node never learns the preimage, and its channel closes. */
async function lostReceipt(claimant) {
  const refund = await claimant.approveRefund({ hold: true, expiry: 30 });
  inBackground(refund.send());
  await until('the refund arrives', async () => (await refund.askCustomer()).state === 'ACCEPTED');
  await refund.observe();
  await stop('provider');
  await settle(refund.secret, 'payer');
  await until('the customer collects the refund', async () => (await refund.askCustomer()).state === 'SETTLED');
  await stop('hop');
  await startNode('provider');
  await forceClose('provider', 'hop');
  await mineUntil(async () => await refund.observe() !== 'payout-in-flight');
  return refund;
}

/** LND can delete canceled invoices. That must never hide money that it kept. */
async function cleanUp(orders) {
  await stop('provider');
  await startNode('provider', '--invoices.usestatuspendingsettle', '--gc-canceled-invoices-on-startup', '--gc-canceled-invoices-on-the-fly');
  const later = newSecret();
  await addInvoice('provider', later);
  await cancel(later);
  const lookups = { unpaid: cases.unpaid.paymentHash, 'canceled-later': later.hash };
  for (const [name, { secret }] of Object.entries(orders)) lookups[name] = secret.hash;
  const out = {};
  for (const [name, hash] of Object.entries(lookups)) {
    const response = await request('provider', 'GET', `/v1/invoice/${hash}`);
    const body = await response.json();
    out[name] = response.ok ? { state: body.state, amt_paid_msat: body.amt_paid_msat, htlcs: body.htlcs.map((htlc) => htlc.state) }
      : { http: response.status, code: body.code, message: body.message };
  }
  return out;
}

try {
  await setUp();
  const { settleDelayMs, claimant, late } = await customerPayments();
  const failed = await refundFails(claimant);
  const credential = await lookupCredential();
  const refundInvoices = await refundInvoiceChecks();
  const refundResults = await refunds();
  await refundSucceeds(claimant, failed);
  const { orders, blocks } = await lostChannel(late);
  // What was kept of a payment that lost a part goes back over the channel that is left.
  const kept = await orders['part-lost-price-kept'].approveRefund();
  await kept.send();
  await kept.observe();
  const lost = await lostReceipt(orders['part-lost']);
  const afterCleanUp = await cleanUp(orders);
  // Even after the invoice has expired, the failure must not open the claim, because a channel closed.
  await until('the invoice of the lost refund is closed', async () => await lost.observe() !== 'payout-failed-waiting', 120_000);
  const { version } = await call('provider', 'GET', '/v1/getinfo');
  const { subversion } = await chain('getnetworkinfo');
  writeFileSync(join(root, 'lnd-regtest.json'), JSON.stringify({
    schema: 1, network: 'regtest', lnd: version, bitcoind: subversion, date: new Date().toISOString().slice(0, 10), priceMsat: price,
    settleDelayMs, credential, blocksUntilFinal: blocks, afterCleanUp, refundInvoices, refunds: refundResults, cases,
  }, null, 1) + '\n');
  say('done');
} finally {
  const running = [...processes.keys()].filter((name) => isRunning(processes.get(name)));
  await Promise.all(running.filter((name) => name !== 'bitcoind').map(stop));
  if (running.includes('bitcoind')) await stop('bitcoind');
}
