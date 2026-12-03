import { randomUUID } from 'node:crypto';
import { canonicalJson, encryptJwe, signJws, type ServerKey, type SigningCredentials } from './crypto';

/**
 * HTTP access to the Moadian v2 API (RC_TICS). Every authenticated call signs
 * a fresh nonce: a token is single-use.
 */

export type MoadianEnvironment = 'SANDBOX' | 'PRODUCTION';

export const MOADIAN_BASE_URLS: Record<MoadianEnvironment, string> = {
  SANDBOX: 'https://sandboxrc.tax.gov.ir/requestsmanager',
  PRODUCTION: 'https://tp.tax.gov.ir/requestsmanager',
};

/** MOADIAN_BASE_URL overrides both (a local mock in tests). */
export function moadianBaseUrl(environment: MoadianEnvironment): string {
  return process.env.MOADIAN_BASE_URL || MOADIAN_BASE_URLS[environment];
}

export class MoadianError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly errors: Array<{ code: string; message: string }> = [],
  ) {
    super(message);
  }
}

export type SubmitResult = { uid: string; referenceNumber: string | null };

export type InquiryResult = {
  uid: string | null;
  referenceNumber: string | null;
  /** SUCCESS, FAILED, IN_PROGRESS, NOT_FOUND (or a value newer than this list). */
  status: string | null;
  errors: Array<{ code: string; message: string }>;
  warnings: Array<{ code: string; message: string }>;
};

type Options = {
  environment: MoadianEnvironment;
  memoryId: string;
  credentials: SigningCredentials;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export class MoadianClient {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private serverKeys: ServerKey[] | null = null;

  constructor(private readonly options: Options) {
    this.base = moadianBaseUrl(options.environment).replace(/\/+$/, '') + '/api/v2/';
    this.doFetch = options.fetch ?? fetch;
  }

  private async call(method: 'GET' | 'POST', path: string, init: { query?: Array<[string, string]>; body?: unknown; auth?: boolean } = {}) {
    const url = new URL(this.base + path);
    for (const [key, value] of init.query ?? []) url.searchParams.append(key, value);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.auth !== false) headers.Authorization = `Bearer ${await this.token()}`;
    let response: Response;
    try {
      response = await this.doFetch(url, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
        cache: 'no-store',
      });
    } catch (error) {
      throw new MoadianError(`ارتباط با سامانهٔ مودیان برقرار نشد (${(error as Error).message}).`);
    }
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON: reported below with the status.
    }
    if (!response.ok) {
      const errors = readErrors(json?.errors);
      const detail = errors.length ? errors.map((e) => `${e.code}: ${e.message}`).join('، ') : text.slice(0, 200);
      throw new MoadianError(`سامانهٔ مودیان خطا داد (${response.status})${detail ? `: ${detail}` : ''}`, response.status, errors);
    }
    return json;
  }

  async nonce(): Promise<{ nonce: string; expDate: string }> {
    const json = await this.call('GET', 'nonce', { query: [['timeToLive', '30']], auth: false });
    if (!json?.nonce) throw new MoadianError('پاسخ nonce از سامانهٔ مودیان نامعتبر است.');
    return json;
  }

  private async token(): Promise<string> {
    const { nonce } = await this.nonce();
    return signJws(JSON.stringify({ nonce, clientId: this.options.memoryId }), this.options.credentials);
  }

  async serverInformation(): Promise<{ serverTime: number; publicKeys: ServerKey[] }> {
    const json = await this.call('GET', 'server-information');
    const publicKeys = Array.isArray(json?.publicKeys)
      ? json.publicKeys.filter((k: any) => k?.id && k?.key).map((k: any) => ({ id: String(k.id), key: String(k.key) }))
      : [];
    return { serverTime: Number(json?.serverTime ?? 0), publicKeys };
  }

  async fiscalInformation(): Promise<Record<string, unknown>> {
    return (await this.call('GET', 'fiscal-information', { query: [['memoryId', this.options.memoryId]] })) ?? {};
  }

  private async encryptionKey(): Promise<ServerKey> {
    if (!this.serverKeys) this.serverKeys = (await this.serverInformation()).publicKeys;
    const key = this.serverKeys[0];
    if (!key) throw new MoadianError('سامانهٔ مودیان کلید رمزگذاری برنگرداند.');
    return key;
  }

  /** Signs, encrypts and submits invoices; each gets its uid (requestTraceId). */
  async submit(invoices: Array<{ uid?: string; invoice: unknown }>): Promise<SubmitResult[]> {
    const key = await this.encryptionKey();
    const packets = invoices.map(({ uid, invoice }) => ({
      payload: encryptJwe(signJws(canonicalJson(invoice), this.options.credentials), key),
      header: { requestTraceId: uid ?? randomUUID(), fiscalId: this.options.memoryId },
    }));
    const json = await this.call('POST', 'invoice', { body: packets });
    const results: any[] = Array.isArray(json?.result) ? json.result : [];
    return packets.map((packet) => {
      const row = results.find((r) => r?.uid === packet.header.requestTraceId);
      return { uid: packet.header.requestTraceId, referenceNumber: row?.referenceNumber ?? null };
    });
  }

  async inquiryByUid(uids: string[]): Promise<InquiryResult[]> {
    if (!uids.length) return [];
    const query: Array<[string, string]> = [['fiscalId', this.options.memoryId], ...uids.map((uid) => ['uidList', uid] as [string, string])];
    const json = await this.call('GET', 'inquiry-by-uid', { query });
    const rows: any[] = Array.isArray(json) ? json : Array.isArray(json?.result) ? json.result : [];
    return rows.map((row) => ({
      uid: row?.uid ?? null,
      referenceNumber: row?.referenceNumber ?? null,
      status: row?.status ?? null,
      errors: readErrors(row?.data?.error),
      warnings: readErrors(row?.data?.warning),
    }));
  }
}

function readErrors(list: unknown): Array<{ code: string; message: string }> {
  if (!Array.isArray(list)) return [];
  return list
    .filter((e) => e && typeof e === 'object')
    .map((e: any) => ({ code: String(e.code ?? ''), message: String(e.message ?? '') }));
}
