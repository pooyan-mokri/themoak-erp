import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prisma, resetDatabase, form } from '../helpers/db';
import { beforeQuery } from '../helpers/hooks';
import { setTestRole } from '../stubs/auth';
import { cancelOrder, createOrder } from '@/actions/sales';
import { returnOrderItem } from '@/actions/order-return';
import { saveSnappPaySettings } from '@/actions/snapppay';
import { getSetting, saveSetting } from '@/actions/settings';
import { updateProduct } from '@/actions/product';
import {
  cancelMoadianInvoice,
  getMoadianOverview,
  getMoadianSettingsForm,
  refreshMoadianStatus,
  saveMoadianCredentialsAction,
  saveMoadianSettings,
  sendMoadianInvoices,
  testMoadianConnection,
} from '@/actions/moadian';
import { loadInvoiceData } from '@/lib/invoice-data';
import { SNAPPPAY_DEFAULTS } from '@/lib/snapppay';
import { MOADIAN_DEFAULTS, type MoadianSettings } from '@/lib/moadian/settings';
import { MOADIAN_CREDENTIALS_KEY } from '@/lib/moadian/store';
import { generateTaxId, verhoeffDigit, verhoeffValid } from '@/lib/moadian/taxid';
import { decryptJwe, encryptJwe, loadCredentials, signJws, verifyJws } from '@/lib/moadian/crypto';
import { buildMoadianInvoice, type MoadianInvoicePayload } from '@/lib/moadian/invoice';
import { openAccount, stockIn } from './world';

console.error = () => {};
process.env.AUTH_SECRET ||= 'moadian-test-secret-0123456789abcdef';

const PRICE = 10_000_000;
const MEMORY_ID = 'A1B2C3';
const SELLER_ID = '14003778990';
const GOODS_ID = '2720000114542';

// ------------------------------------------------------------ signing material

/** A throwaway self-signed certificate, made with openssl for this run only. */
let certificatePem = '';
let privateKeyPem = '';
let otherKeyPem = '';
before(() => {
  const dir = mkdtempSync(join(tmpdir(), 'moadian-test-'));
  try {
    const make = (name: string) =>
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30',
        '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`),
        '-subj', `/O=TEST ONLY/CN=themoak-erp test/serialNumber=${SELLER_ID}`,
      ], { stdio: 'ignore' });
    make('taxpayer');
    make('other');
    certificatePem = readFileSync(join(dir, 'taxpayer.crt'), 'utf8');
    privateKeyPem = readFileSync(join(dir, 'taxpayer.key'), 'utf8');
    otherKeyPem = readFileSync(join(dir, 'other.key'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ the tax organization, mocked

/**
 * Checks what a real service checks: single-use nonces, the exact JWS header,
 * the signature against the certificate's own key, the JWE to its key, and the
 * invoice's arithmetic and tax id.
 */
class MockMoadian {
  server!: Server;
  baseUrl = '';
  serverKey: { publicKey: KeyObject; privateKey: KeyObject } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  nonces = new Map<string, boolean>();
  invoices = new Map<string, MoadianInvoicePayload>();
  refuse = new Map<string, Array<{ code: string; message: string }>>();
  failSubmit = false;
  problems: string[] = [];

  async start() {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address() as { port: number };
    this.baseUrl = `http://127.0.0.1:${address.port}/requestsmanager`;
  }

  stop() {
    this.server?.close();
  }

  reset() {
    this.nonces.clear();
    this.invoices.clear();
    this.refuse.clear();
    this.failSubmit = false;
    this.problems = [];
  }

  private send(res: any, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private checkHeader(header: Record<string, any>, where: string) {
    const keys = Object.keys(header).sort().join(',');
    if (keys !== 'alg,crit,sigT,x5c') this.problems.push(`${where}: header keys ${keys}`);
    if (header.alg !== 'RS256') this.problems.push(`${where}: alg ${header.alg}`);
    if (JSON.stringify(header.crit) !== '["sigT"]') this.problems.push(`${where}: crit`);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(header.sigT)) this.problems.push(`${where}: sigT ${header.sigT}`);
  }

  private authorized(req: any): boolean {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!token) return false;
    const { header, payload, valid } = verifyJws(token);
    this.checkHeader(header, 'token');
    const { nonce, clientId } = JSON.parse(payload);
    if (!valid || clientId !== MEMORY_ID || this.nonces.get(nonce) !== false) return false;
    this.nonces.set(nonce, true); // single use
    return true;
  }

  private checkInvoice(invoice: MoadianInvoicePayload) {
    const h = invoice.header;
    const serial = parseInt(h.inno, 16);
    if (generateTaxId(MEMORY_ID, serial, new Date(h.indatim)) !== h.taxid) this.problems.push(`taxid ${h.taxid}`);
    let tvam = 0;
    let tbill = 0;
    for (const item of invoice.body) {
      if (!/^\d{13}$/.test(item.sstid)) this.problems.push(`sstid ${item.sstid}`);
      if (Math.abs(item.am * item.fee - item.prdis) > 1) this.problems.push(`prdis ${item.prdis} ≠ ${item.am} × ${item.fee}`);
      if (item.adis !== item.prdis - item.dis) this.problems.push('adis');
      if (item.vam !== Math.round((item.adis * item.vra) / 100)) this.problems.push('vam');
      if (item.tsstam !== item.adis + item.vam) this.problems.push('tsstam');
      tvam += item.vam;
      tbill += item.tsstam;
    }
    if (h.tvam !== tvam || h.tbill !== tbill || h.tadis !== h.tprdis - h.tdis) this.problems.push('header totals');
    if (h.ins === 3 && !h.irtaxid) this.problems.push('cancellation without irtaxid');
  }

  private async handle(req: any, res: any) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname.replace('/requestsmanager/api/v2/', '');
    if (path === 'nonce') {
      const nonce = `${randomUUID()}-${Date.now()}`;
      this.nonces.set(nonce, false);
      return this.send(res, 200, { nonce, expDate: new Date(Date.now() + 60_000).toISOString() });
    }
    if (!this.authorized(req)) return this.send(res, 401, { errors: [{ code: '4102', message: 'توکن نامعتبر' }] });
    if (path === 'server-information') {
      const key = this.serverKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      return this.send(res, 200, { serverTime: Date.now(), publicKeys: [{ id: 'key-1', key, algorithm: 'RSA', purpose: 1 }] });
    }
    if (path === 'fiscal-information') {
      return this.send(res, 200, { nameTrade: 'فروشگاه آزمایشی', fiscalStatus: 'ACTIVE' });
    }
    if (path === 'invoice' && req.method === 'POST') {
      if (this.failSubmit) return this.send(res, 503, { errors: [{ code: '5000', message: 'سرویس در دسترس نیست' }] });
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const packets = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = [];
      for (const packet of packets) {
        const { header, plaintext } = decryptJwe(packet.payload, this.serverKey.privateKey);
        if (header.kid !== 'key-1' || header.alg !== 'RSA-OAEP-256' || header.enc !== 'A256GCM') this.problems.push('jwe header');
        const jws = verifyJws(plaintext);
        if (!jws.valid) this.problems.push('invoice signature');
        this.checkHeader(jws.header, 'invoice');
        if (packet.header.fiscalId !== MEMORY_ID) this.problems.push('fiscalId');
        const invoice = JSON.parse(jws.payload);
        this.checkInvoice(invoice);
        this.invoices.set(packet.header.requestTraceId, invoice);
        result.push({ uid: packet.header.requestTraceId, referenceNumber: `ref-${packet.header.requestTraceId.slice(0, 8)}`, packetType: 'INVOICE.V01' });
      }
      return this.send(res, 200, { timestamp: Date.now(), result });
    }
    if (path === 'inquiry-by-uid') {
      if (url.searchParams.get('fiscalId') !== MEMORY_ID) this.problems.push('inquiry fiscalId');
      const rows = url.searchParams.getAll('uidList').map((uid) => {
        const invoice = this.invoices.get(uid);
        if (!invoice) return { uid, status: 'NOT_FOUND', data: {} };
        const errors = this.refuse.get(invoice.header.taxid) ?? [];
        return {
          uid,
          referenceNumber: `ref-${uid.slice(0, 8)}`,
          status: errors.length ? 'FAILED' : 'SUCCESS',
          data: { error: errors, warning: [], success: !errors.length },
        };
      });
      return this.send(res, 200, rows);
    }
    this.send(res, 404, { errors: [{ code: '4100', message: 'not found' }] });
  }
}

const tax = new MockMoadian();
before(async () => {
  await tax.start();
  process.env.MOADIAN_BASE_URL = tax.baseUrl;
});
after(async () => {
  tax.stop();
  delete process.env.MOADIAN_BASE_URL;
  await prisma.$disconnect();
});

beforeEach(async () => {
  beforeQuery.fn = null;
  setTestRole('ADMIN');
  tax.reset();
  await resetDatabase();
});

// ------------------------------------------------------------ the shop

async function shop(options: { goodsId?: string | null; moadian?: Partial<MoadianSettings>; snapp?: Partial<typeof SNAPPPAY_DEFAULTS> } = {}) {
  const store = await prisma.warehouse.create({ data: { name: 'مشاهیر' } });
  const frame = await prisma.product.create({
    data: { name: 'PANJ - Blue', sku: 'PANJ/BLUE', costPrice: 4_000_000, sellPrice: PRICE, taxGoodsId: options.goodsId === undefined ? GOODS_ID : options.goodsId },
  });
  await stockIn(frame.id, store.id, 10);
  const customer = await prisma.customer.create({ data: { name: 'سارا' } });
  const saman = await openAccount('بانک سامان');
  const till = await openAccount('صندوق', { type: 'CASH' });
  const snapp = await saveSnappPaySettings({ ...SNAPPPAY_DEFAULTS, commissionRate: 11, customerPaysFee: false, ...options.snapp, enabled: true, settlementAccountId: saman.id });
  assert.equal(snapp.success, true, snapp.message);
  const cert = await saveMoadianCredentialsAction({ certificate: certificatePem, privateKey: privateKeyPem });
  assert.equal(cert.success, true, cert.message);
  const saved = await saveMoadianSettings({ ...MOADIAN_DEFAULTS, enabled: true, memoryId: MEMORY_ID, sellerId: SELLER_ID, ...options.moadian });
  assert.equal(saved.success, true, saved.message);
  return { store, frame, customer, till };
}
type Shop = Awaited<ReturnType<typeof shop>>;

async function sell(s: Shop, quantity: number, snappPayAmount: number, extra: Record<string, unknown> = {}) {
  const result = await createOrder({
    customerId: s.customer.id,
    items: [{ productId: s.frame.id, quantity, price: PRICE }],
    paymentMethod: 'CASH',
    accountId: s.till.id,
    totalAmount: PRICE * quantity,
    warehouseId: s.store.id,
    snappPayAmount,
    snappPayTrackingCode: 'SP-123',
    saleDate: '2026-12-03T08:00:00.000Z',
    ...extra,
  } as any);
  assert.equal(result.success, true, result.message);
  return prisma.order.findFirstOrThrow({ orderBy: { createdAt: 'desc' }, include: { items: true } });
}

const rowOf = (orderId: string) => getMoadianOverview().then((o) => o.orders.find((row) => row.orderId === orderId)!);

// ------------------------------------------------------------ pure parts

test('Verhoeff check digits and the 22-character tax id', () => {
  assert.equal(verhoeffDigit('236'), 3);
  assert.equal(verhoeffDigit('12345'), 1);
  assert.equal(verhoeffValid('2363'), true);
  assert.equal(verhoeffValid('2364'), false);
  const issued = new Date('2026-12-03T08:00:00Z');
  const taxId = generateTaxId('a1b2c3', 255, issued);
  assert.equal(taxId.length, 22);
  assert.equal(taxId.slice(0, 6), 'A1B2C3');
  assert.equal(taxId.slice(6, 11), Math.floor(issued.getTime() / 86_400_000).toString(16).toUpperCase().padStart(5, '0'));
  assert.equal(taxId.slice(11, 21), '00000000FF');
  // The check digit is over memoryId with letters as char codes, the day to 6 digits, the serial to 12.
  const control = `A1B2C3`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0))) + String(Math.floor(issued.getTime() / 86_400_000)).padStart(6, '0') + '000000000255';
  assert.equal(verhoeffValid(control + taxId.slice(21)), true);
  assert.throws(() => generateTaxId('ABC', 1, issued));
});

test('the JWS carries exactly alg, crit, sigT and x5c, and the JWE opens with the server key', () => {
  const credentials = loadCredentials(certificatePem, privateKeyPem);
  const jws = signJws('{"a":1}', credentials, new Date('2026-12-03T08:00:00.123Z'));
  const verified = verifyJws(jws);
  assert.equal(verified.valid, true);
  assert.deepEqual(Object.keys(verified.header).sort(), ['alg', 'crit', 'sigT', 'x5c']);
  assert.equal(verified.header.sigT, '2026-12-03T08:00:00Z');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwe = encryptJwe(jws, { id: 'k', key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') });
  assert.equal(jwe.split('.').length, 5);
  assert.equal(decryptJwe(jwe, privateKey).plaintext, jws);
  assert.throws(() => loadCredentials(certificatePem, otherKeyPem), /هم‌خوان/);
});

test('the invoice in Rial: all Snapp Pay is one line with VAT; a mixed order splits each line by the Snapp Pay share', () => {
  const options = { memoryId: MEMORY_ID, sellerId: SELLER_ID };
  const issuedAt = new Date('2026-12-03T08:00:00Z');
  const whole = buildMoadianInvoice(
    { orderNumber: 1, issuedAt, lines: [{ name: 'PANJ', quantity: 1, unitPrice: PRICE, goodsId: GOODS_ID }], discount: 0, snappBase: PRICE, vatRate: 10 },
    options,
    1,
  );
  assert.equal(whole.body.length, 1);
  assert.equal(whole.header.tadis, 100_000_000);
  assert.equal(whole.header.tvam, 10_000_000);
  assert.equal(whole.header.tbill, 110_000_000);
  assert.equal(whole.header.inty, 2);
  assert.equal(whole.header.ins, 1);

  // Two lines, 25M Toman, a 1M discount, 12M paid with Snapp Pay.
  const mixed = buildMoadianInvoice(
    {
      orderNumber: 2,
      issuedAt,
      lines: [
        { name: 'A', quantity: 2, unitPrice: PRICE, goodsId: GOODS_ID },
        { name: 'B', quantity: 1, unitPrice: 5_000_000, goodsId: GOODS_ID },
      ],
      discount: 1_000_000,
      snappBase: 12_000_000,
      vatRate: 10,
    },
    options,
    2,
  );
  assert.equal(mixed.header.tprdis, 250_000_000);
  assert.equal(mixed.header.tdis, 10_000_000);
  assert.equal(mixed.header.tadis, 240_000_000);
  const taxed = mixed.body.filter((item) => item.vra === 10);
  assert.equal(taxed.reduce((sum, item) => sum + item.adis, 0), 120_000_000);
  assert.equal(mixed.header.tvam, 12_000_000);
  assert.equal(mixed.header.tbill, 252_000_000);
  assert.equal(mixed.body.length, 4);
  for (const item of mixed.body) assert.ok(Math.abs(item.am * item.fee - item.prdis) <= 1);
  // Each product's units add back up across its two parts.
  assert.equal(mixed.body.filter((i) => i.sstt === 'A').reduce((s, i) => s + i.am, 0), 2);
});

test('the fee the customer paid is in the Snapp Pay parts\' price, with VAT on it, and the lines still add up', () => {
  const options = { memoryId: MEMORY_ID, sellerId: SELLER_ID };
  const issuedAt = new Date('2026-12-03T08:00:00Z');
  // 10M with Snapp Pay; the customer pays the 1,535,356 fee and VAT on both.
  const whole = buildMoadianInvoice(
    { orderNumber: 1, issuedAt, lines: [{ name: 'PANJ', quantity: 1, unitPrice: PRICE, goodsId: GOODS_ID }], discount: 0, snappBase: PRICE, snappFee: 1_535_356, vatRate: 10 },
    options,
    1,
  );
  assert.equal(whole.body.length, 1);
  assert.equal(whole.body[0].fee, 115_353_560);
  assert.equal(whole.header.tadis, 115_353_560);
  assert.equal(whole.header.tvam, 11_535_356);
  assert.equal(whole.header.tbill, 126_888_916);

  // The mixed order above, 12M of it with Snapp Pay and its 1,842,428 fee.
  const mixed = buildMoadianInvoice(
    {
      orderNumber: 2,
      issuedAt,
      lines: [
        { name: 'A', quantity: 2, unitPrice: PRICE, goodsId: GOODS_ID },
        { name: 'B', quantity: 1, unitPrice: 5_000_000, goodsId: GOODS_ID },
      ],
      discount: 1_000_000,
      snappBase: 12_000_000,
      snappFee: 1_842_428,
      vatRate: 10,
    },
    options,
    2,
  );
  const taxed = mixed.body.filter((item) => item.vra === 10);
  assert.equal(taxed.reduce((sum, item) => sum + item.adis, 0), 138_424_280);
  assert.equal(mixed.body.filter((item) => item.vra === 0).reduce((sum, item) => sum + item.adis, 0), 120_000_000);
  // VAT is rounded per line: within a Rial a line of the order's 1,384,243 Toman.
  assert.ok(Math.abs(mixed.header.tvam - 13_842_430) <= mixed.body.length);
  for (const item of mixed.body) {
    assert.ok(Math.abs(item.am * item.fee - item.prdis) <= 1);
    assert.ok(item.dis >= 0 && item.dis <= item.prdis);
    assert.equal(item.adis, item.prdis - item.dis);
    assert.equal(item.tsstam, item.adis + item.vam);
  }
  assert.equal(mixed.header.tprdis, mixed.body.reduce((s, i) => s + i.prdis, 0));
  assert.equal(mixed.header.tdis, mixed.body.reduce((s, i) => s + i.dis, 0));
  assert.equal(mixed.header.tadis, mixed.header.tprdis - mixed.header.tdis);
  assert.equal(mixed.header.tbill, mixed.header.tadis + mixed.header.tvam);
});

// ------------------------------------------------------------ sending

test('a Snapp Pay sale is signed, encrypted, sent, accepted, and its tax id shows on the invoice', async () => {
  const s = await shop();
  const order = await sell(s, 1, PRICE);
  const before = await rowOf(order.id);
  assert.equal(before.canSend, true);
  assert.deepEqual(before.current, { total: 110_000_000, vat: 10_000_000 });

  const sent = await sendMoadianInvoices([order.id]);
  assert.equal(sent.success, true, sent.message);
  assert.deepEqual(tax.problems, []);
  assert.equal(tax.invoices.size, 1);
  const row = await prisma.moadianInvoice.findFirstOrThrow();
  assert.equal(row.status, 'IN_PROGRESS');
  assert.equal(row.serial, 1);
  assert.equal(row.environment, 'SANDBOX');
  assert.ok(row.referenceNumber);
  const invoice = [...tax.invoices.values()][0];
  assert.equal(invoice.header.taxid, row.taxId);
  assert.equal(invoice.header.tins, SELLER_ID);
  assert.equal(invoice.header.tbill, 110_000_000);
  assert.equal(invoice.body[0].sstid, GOODS_ID);

  // Sent once: not again.
  assert.equal((await rowOf(order.id)).canSend, false);
  const again = await sendMoadianInvoices([order.id]);
  assert.equal(again.success, false);
  assert.equal(tax.invoices.size, 1);

  const checked = await refreshMoadianStatus();
  assert.equal(checked.success, true, checked.message);
  assert.equal((await prisma.moadianInvoice.findFirstOrThrow()).status, 'SUCCESS');
  assert.equal((await loadInvoiceData(order.id))!.moadianTaxId, row.taxId);
  assert.equal((await rowOf(order.id)).canCancel, true);
});

test('a refused invoice keeps its errors and the order can be sent again under a new serial', async () => {
  const s = await shop();
  const order = await sell(s, 1, PRICE);
  await sendMoadianInvoices([order.id]);
  const first = await prisma.moadianInvoice.findFirstOrThrow();
  tax.refuse.set(first.taxId, [{ code: '0103502', message: 'واحد اندازه‌گیری مجاز نیست' }]);
  await refreshMoadianStatus();
  const row = await rowOf(order.id);
  assert.equal(row.original?.status, 'FAILED');
  assert.equal(row.original?.errors[0].code, '0103502');
  assert.equal(row.canSend, true);
  const resent = await sendMoadianInvoices([order.id]);
  assert.equal(resent.success, true, resent.message);
  const second = await prisma.moadianInvoice.findFirstOrThrow({ where: { serial: 2 } });
  assert.notEqual(second.taxId, first.taxId);
  assert.deepEqual(tax.problems, []);
});

test('a failed send keeps the invoice and its tax id, and the retry sends the very same one', async () => {
  const s = await shop();
  const order = await sell(s, 1, PRICE);
  tax.failSubmit = true;
  const failed = await sendMoadianInvoices([order.id]);
  assert.equal(failed.success, false);
  const row = await prisma.moadianInvoice.findFirstOrThrow();
  assert.equal(row.status, 'SEND_ERROR');
  assert.equal((await rowOf(order.id)).canSend, true);
  tax.failSubmit = false;
  const retried = await sendMoadianInvoices([order.id]);
  assert.equal(retried.success, true, retried.message);
  assert.equal(await prisma.moadianInvoice.count(), 1);
  const after = await prisma.moadianInvoice.findFirstOrThrow();
  assert.equal(after.taxId, row.taxId);
  assert.equal(after.status, 'IN_PROGRESS');
  assert.equal(tax.invoices.has(row.uid), true);
});

test('a mixed payment reports VAT only on the Snapp Pay share, and the totals are the order\'s', async () => {
  const s = await shop();
  // 20M: 12M Snapp Pay, 8M at the till.
  const order = await sell(s, 2, 12_000_000, { paidAmount: 8_000_000 });
  const sent = await sendMoadianInvoices([order.id]);
  assert.equal(sent.success, true, sent.message);
  const invoice = [...tax.invoices.values()][0];
  assert.equal(invoice.header.tadis, 200_000_000);
  assert.equal(invoice.header.tvam, 12_000_000);
  assert.equal(invoice.header.tbill, 212_000_000);
  assert.deepEqual(tax.problems, []);
});

test('a sale where the customer paid Snapp Pay\'s deductions is sent with the fee and VAT on it', async () => {
  const s = await shop({ snapp: { customerPaysFee: true } });
  const order = await sell(s, 1, PRICE);
  assert.deepEqual((await rowOf(order.id)).current, { total: 126_888_916, vat: 11_535_356 });
  const sent = await sendMoadianInvoices([order.id]);
  assert.equal(sent.success, true, sent.message);
  assert.deepEqual(tax.problems, []);
  const invoice = [...tax.invoices.values()][0];
  assert.equal(invoice.header.tadis, 115_353_560);
  assert.equal(invoice.header.tvam, 11_535_356);
  assert.equal(invoice.header.tbill, 126_888_916);
});

test('a product without a tax goods id is not sent, unless a default is set', async () => {
  const s = await shop({ goodsId: null });
  const order = await sell(s, 1, PRICE);
  const row = await rowOf(order.id);
  assert.equal(row.canSend, false);
  assert.match(row.problem ?? '', /شناسهٔ مالیاتی/);
  const refused = await sendMoadianInvoices([order.id]);
  assert.equal(refused.success, false);
  assert.equal(await prisma.moadianInvoice.count(), 0);

  // Persian digits are accepted on the product.
  const fa = '۲۷۲۰۰۰۰۱۱۴۵۴۲';
  const updated = await updateProduct(
    s.frame.id,
    null as any,
    form({ name: 'PANJ - Blue', sku: 'PANJ/BLUE', productType: 'SALEABLE', costPrice: '4000000', sellPrice: String(PRICE), taxGoodsId: fa }),
  );
  assert.equal(updated.success, true, updated.message);
  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: s.frame.id } })).taxGoodsId, GOODS_ID);
  const bad = await updateProduct(
    s.frame.id,
    null as any,
    form({ name: 'PANJ - Blue', sku: 'PANJ/BLUE', productType: 'SALEABLE', costPrice: '4000000', sellPrice: String(PRICE), taxGoodsId: '123' }),
  );
  assert.equal(bad.success, undefined);
  assert.equal((await rowOf(order.id)).canSend, true);
});

test('after a return the accepted invoice is out of date: it is cancelled (ins 3) and the order sent again', async () => {
  const s = await shop();
  const order = await sell(s, 2, 2 * PRICE);
  await sendMoadianInvoices([order.id]);
  await refreshMoadianStatus();
  const original = await prisma.moadianInvoice.findFirstOrThrow();

  const returned = await returnOrderItem(
    null,
    form({ orderId: order.id, orderItemId: order.items[0].id, quantity: '1', accountId: s.till.id, warehouseId: s.store.id }),
  );
  assert.equal(returned.success, true, returned.message);
  const changed = await rowOf(order.id);
  assert.equal(changed.outdated, true);
  assert.equal(changed.canSend, false);

  const cancelled = await cancelMoadianInvoice(original.id);
  assert.equal(cancelled.success, true, cancelled.message);
  const cancel = await prisma.moadianInvoice.findFirstOrThrow({ where: { kind: 'CANCEL' } });
  const sentCancel = tax.invoices.get(cancel.uid)!;
  assert.equal(sentCancel.header.ins, 3);
  assert.equal(sentCancel.header.irtaxid, original.taxId);
  assert.equal(sentCancel.header.indatim, storedTotal(original).indatim);
  assert.equal((await cancelMoadianInvoice(original.id)).success, false);
  await refreshMoadianStatus();
  assert.equal((await loadInvoiceData(order.id))!.moadianTaxId, null);

  const row = await rowOf(order.id);
  assert.equal(row.canSend, true);
  assert.deepEqual(row.current, { total: 110_000_000, vat: 10_000_000 });
  const resent = await sendMoadianInvoices([order.id]);
  assert.equal(resent.success, true, resent.message);
  assert.equal(await prisma.moadianInvoice.count(), 3);
  assert.deepEqual(tax.problems, []);
});

function storedTotal(row: { payload: unknown }) {
  return (row.payload as MoadianInvoicePayload).header;
}

test('a cancelled sale is not sent; one cancelled after it was accepted can only be cancelled in Moadian', async () => {
  const s = await shop();
  const order = await sell(s, 1, PRICE);
  await sendMoadianInvoices([order.id]);
  await refreshMoadianStatus();
  assert.equal((await cancelOrder(order.id)).success, true);
  const row = await rowOf(order.id);
  assert.equal(row.canSend, false);
  assert.equal(row.outdated, true);
  assert.equal(row.canCancel, true);

  const other = await sell(s, 1, PRICE);
  await cancelOrder(other.id);
  assert.equal((await rowOf(other.id)).canSend, false);
  assert.equal((await sendMoadianInvoices([other.id])).success, false);
});

// ------------------------------------------------------------ settings and access

test('the connection test signs a token and reads the fiscal memory', async () => {
  await shop();
  const result = await testMoadianConnection();
  assert.equal(result.success, true, result.message);
  assert.match(result.message, /فروشگاه آزمایشی/);
  assert.deepEqual(tax.problems, []);
});

test('the key is stored encrypted, never served, and only through its own page', async () => {
  await shop();
  const stored = await prisma.systemSetting.findUniqueOrThrow({ where: { key: MOADIAN_CREDENTIALS_KEY } });
  assert.doesNotMatch(stored.value, /PRIVATE KEY/);
  assert.doesNotMatch(stored.value, /BEGIN CERTIFICATE/);
  const formData = await getMoadianSettingsForm();
  assert.equal(formData.certificate?.serialNumber, SELLER_ID);
  assert.doesNotMatch(JSON.stringify(formData), /PRIVATE KEY/);
  assert.equal(await getSetting(MOADIAN_CREDENTIALS_KEY), undefined);
  assert.equal(await getSetting('moadian'), undefined);
  assert.equal((await saveSetting(MOADIAN_CREDENTIALS_KEY, { x: 1 })).success, false);
  assert.equal((await saveSetting('moadian', { enabled: true })).success, false);

  const mismatched = await saveMoadianCredentialsAction({ certificate: certificatePem, privateKey: otherKeyPem });
  assert.equal(mismatched.success, false);
});

test('settings are refused when invalid, and enabling needs a certificate', async () => {
  const bad = await saveMoadianSettings({ ...MOADIAN_DEFAULTS, memoryId: 'ABC' });
  assert.equal(bad.success, false);
  const badGoods = await saveMoadianSettings({ ...MOADIAN_DEFAULTS, defaultGoodsId: '12' });
  assert.equal(badGoods.success, false);
  const noCert = await saveMoadianSettings({ ...MOADIAN_DEFAULTS, enabled: true, memoryId: MEMORY_ID, sellerId: SELLER_ID });
  assert.equal(noCert.success, false);
});

test('only finance.manage sends; only settings.manage changes the settings', async () => {
  const s = await shop();
  const order = await sell(s, 1, PRICE);
  setTestRole('SALES');
  assert.equal((await sendMoadianInvoices([order.id])).success, false);
  assert.equal((await saveMoadianSettings({ ...MOADIAN_DEFAULTS })).success, false);
  assert.equal((await saveMoadianCredentialsAction({ certificate: certificatePem, privateKey: privateKeyPem })).success, false);
  await assert.rejects(() => getMoadianOverview());
  setTestRole('ADMIN');
  assert.equal(await prisma.moadianInvoice.count(), 0);
});
