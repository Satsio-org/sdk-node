// Client for the Satsio external trading API (/api/v1/ext). Public market
// data needs no key; every other call is signed with an API key and secret.

import { createHmac } from "node:crypto";
import { APIError, SatsioError } from "./errors.ts";
import type {
  Balance,
  BalanceUpdate,
  Deposit,
  DepositAddress,
  FeeRate,
  Kline,
  KlinesParams,
  Market,
  MoneyInput,
  Order,
  OrderBook,
  OrderFilter,
  Page,
  PlaceOrderRequest,
  PublicTrade,
  RateLimit,
  Ticker,
  TimeInput,
  Trade,
  TradeFilter,
  WalletFilter,
  Withdrawal,
  WithdrawEstimate,
  WithdrawEstimateRequest,
  WithdrawRequest,
  WithdrawResult,
} from "./types.ts";

export * from "./errors.ts";
export type * from "./types.ts";

/** The Satsio API root to pass to Client. */
export const DEFAULT_URL = "https://api.satsio.com/api/v1";

const BASE_PATH = "/ext"; // the external API, under the API root

type Query = Record<string, string | undefined>;

/**
 * The X-SIGNATURE value for a request:
 * hex(HMAC-SHA256(secret, timestamp + method + requestURI + body)).
 * requestURI is the path with its query string, exactly as sent, e.g.
 * /api/v1/ext/orders/open?symbol=BTC_USDT. body is the raw text sent.
 */
export function sign(secret: string, timestamp: string, method: string, requestURI: string, body = ""): string {
  return createHmac("sha256", secret)
    .update(timestamp + method + requestURI)
    .update(body)
    .digest("hex");
}

export interface ClientOptions {
  /** Key and secret used to sign private calls. Leave both out for public market data only. */
  apiKey?: string;
  apiSecret?: string;
  /** Extra headers added to every request. They cannot replace the signing headers. */
  headers?: Record<string, string>;
  /** How old, in ms, a signed request may be when it reaches the server (X-RECV-WINDOW). Default is the server's, 5000; at most 60000. */
  recvWindowMs?: number;
  /** Timeout of REST calls, and of opening a stream, in ms. Default 10000. */
  timeoutMs?: number;
}

export interface StreamOptions {
  /**
   * Most ms to wait for any data. The server sends a keepalive every 30 s,
   * so a longer silence means the connection is dead. Default 90000; 0 waits
   * forever.
   */
  idleTimeoutMs?: number;
}

/** Calls the external API. One client can serve many calls at once. */
export class Client {
  #base: string; // scheme and host, plus any path prefix; no trailing slash
  #key: string;
  #secret: string;
  #headers: Record<string, string>;
  #recvWindowMs: number;
  #timeoutMs: number;
  #offsetMs = 0; // server clock minus local clock, set by syncTime

  /** baseURL is the API root, normally DEFAULT_URL. The client calls the external API under it, at baseURL + "/ext". */
  constructor(baseURL: string = DEFAULT_URL, opts: ClientOptions = {}) {
    let u: URL | undefined;
    try {
      u = new URL(baseURL);
    } catch {}
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) {
      throw new SatsioError(`satsio: base URL must be like ${DEFAULT_URL}, got ${JSON.stringify(baseURL)}`);
    }
    const w = opts.recvWindowMs ?? 0;
    if (w !== 0 && !(w >= 1 && w <= 60_000)) {
      throw new SatsioError(`satsio: recvWindowMs must be 1 to 60000, got ${w}`);
    }
    const t = opts.timeoutMs ?? 10_000;
    if (!(Number.isFinite(t) && t > 0)) throw new SatsioError(`satsio: timeoutMs must be more than 0, got ${t}`);
    if (!opts.apiKey !== !opts.apiSecret) throw new SatsioError("satsio: apiKey and apiSecret must both be set");
    this.#base = baseURL.replace(/\/+$/, "");
    this.#key = opts.apiKey ?? "";
    this.#secret = opts.apiSecret ?? "";
    this.#headers = { ...opts.headers };
    this.#recvWindowMs = w;
    this.#timeoutMs = t;
  }

  /**
   * Read the server clock (GET /time) and correct the timestamps of later
   * signed requests by the difference. Call it at start-up, and again if
   * calls fail with ErrorCode.TIMESTAMP_INVALID.
   */
  async syncTime(): Promise<void> {
    const start = Date.now();
    const server = await this.serverTime();
    const end = Date.now();
    // Assume the server read its clock halfway through the round trip.
    this.#offsetMs = server.getTime() - Math.round((start + end) / 2);
  }

  // ---- market data (no key) ----

  /** The server clock. */
  async serverTime(): Promise<Date> {
    const v = await this.#do("GET", "/time");
    return new Date(v.server_time);
  }

  /** All trading pairs, including disabled ones (is_active false). */
  async markets(): Promise<Market[]> {
    return this.#do("GET", "/markets");
  }

  /** One trading pair. Unlike markets(), the server leaves its price and volume fields empty; use ticker() for those. */
  async market(symbol: string): Promise<Market> {
    return this.#do("GET", "/markets/" + encodeURIComponent(needSymbol(symbol)));
  }

  /** One market's ticker. */
  async ticker(symbol: string): Promise<Ticker> {
    return (await this.#do("GET", "/ticker", { symbol: needSymbol(symbol) })).data;
  }

  /** The ticker of every listed market, keyed by symbol. */
  async tickers(): Promise<Record<string, Ticker>> {
    return (await this.#do("GET", "/ticker")).data;
  }

  /** An order book snapshot with up to limit levels per side (1 to 500). 0 uses the server default, 50. */
  async depth(symbol: string, limit = 0): Promise<OrderBook> {
    return this.#do("GET", "/depth", { symbol: needSymbol(symbol), limit: limit ? String(limit) : undefined });
  }

  /** The latest trades in a market. */
  async recentTrades(symbol: string): Promise<PublicTrade[]> {
    return (await this.#do("GET", "/trades/recent/" + encodeURIComponent(needSymbol(symbol)))).data;
  }

  /** Candles, oldest first. No candles in the range gives []. */
  async klines(p: KlinesParams): Promise<Kline[]> {
    const q = {
      symbol: needSymbol(p.symbol),
      resolution: p.resolution,
      from: unix(p.from),
      to: unix(p.to),
      countback: p.countback && p.countback > 0 ? String(p.countback) : undefined,
    };
    // TradingView's format: one array per field.
    const v = await this.#do("GET", "/klines", q);
    if (v.s === "no_data") return [];
    const t: number[] = v.t ?? [];
    const cols = ["o", "h", "l", "c", "v"].map((k) => v[k] ?? []);
    if (v.s !== "ok" || cols.some((c) => c.length !== t.length)) {
      throw new SatsioError(`satsio: bad klines response (s=${JSON.stringify(v.s)}, ${t.length} times)`);
    }
    const [o, h, l, c, vol] = cols.map((col) => col.map(String));
    return t.map((sec, i) => ({ time: new Date(sec * 1000), open: o[i], high: h[i], low: l[i], close: c[i], volume: vol[i] }));
  }

  // ---- account (read) ----

  /** Every asset the account holds in either wallet. */
  async balances(): Promise<Balance[]> {
    return (await this.#do("GET", "/account/balances", undefined, undefined, true)).data;
  }

  /** One asset's balance, e.g. "BTC". An asset the account does not hold gives an APIError; balances() lists every asset it holds. */
  async balance(asset: string): Promise<Balance> {
    if (!asset) throw new SatsioError("satsio: asset is required, e.g. BTC");
    return (await this.#do("GET", "/account/balances/" + encodeURIComponent(asset), undefined, undefined, true)).data;
  }

  /** The caller's fee rates for symbol, or for every market. */
  async fees(symbol?: string): Promise<FeeRate[]> {
    return this.#do("GET", "/account/fees", { symbol }, undefined, true);
  }

  /** The key's current use of each of its rate limits. */
  async rateLimits(): Promise<RateLimit[]> {
    return this.#do("GET", "/account/rate-limit", undefined, undefined, true);
  }

  // ---- orders (trade to write, read to read) ----

  /**
   * Place a LIMIT or MARKET order. Not safe to resend after a timeout: the
   * API has no client order ID yet, so check openOrders() first.
   */
  async placeOrder(r: PlaceOrderRequest): Promise<Order> {
    const body: Record<string, unknown> = {
      symbol: needSymbol(r.symbol),
      side: r.side,
      type: r.type,
      amount: money(r.amount),
    };
    const price = r.price === undefined ? "0" : money(r.price);
    if (price !== "0") body.price = price;
    if (r.post_only) body.post_only = true;
    if (r.by_total) body.by_total = true;
    return this.#do("POST", "/orders", undefined, body, true);
  }

  /** Cancel one order. The engine finds orders by market and ID, so symbol is required. */
  async cancelOrder(symbol: string, orderId: number): Promise<Order> {
    const q = { symbol: needSymbol(symbol) };
    return this.#do("DELETE", "/orders/" + needId(orderId), q, undefined, true);
  }

  /** Cancel all open orders in one market; returns how many. */
  async cancelOpenOrders(symbol: string): Promise<number> {
    const v = await this.#do("DELETE", "/orders/open", { symbol: needSymbol(symbol) }, undefined, true);
    return v.orders_cancelled ?? 0;
  }

  /** Cancel all open orders in every market; returns how many. If it fails part way, calling it again is safe. */
  async cancelAllOrders(): Promise<number> {
    return (await this.#do("DELETE", "/orders/all", undefined, undefined, true)).orders_cancelled ?? 0;
  }

  /**
   * One order by ID. An open order is always found. A closed one may give a
   * 404 APIError: to look up filled and cancelled orders, use orderHistory().
   */
  async order(symbol: string, orderId: number): Promise<Order> {
    const q = { symbol: needSymbol(symbol) };
    return this.#do("GET", "/orders/" + needId(orderId), q, undefined, true);
  }

  /** Open orders. */
  async openOrders(f: OrderFilter = {}): Promise<Page<Order>> {
    return this.#page("/orders/open", orderQuery(f));
  }

  /** The caller's orders, open and closed, newest first. Set f.status to narrow it, e.g. "FILLED" or "CANCELED". */
  async orderHistory(f: OrderFilter = {}): Promise<Page<Order>> {
    return this.#page("/orders/history", orderQuery(f));
  }

  /** The caller's fills. */
  async myTrades(f: TradeFilter = {}): Promise<Page<Trade>> {
    // This route takes RFC 3339 times, not Unix seconds.
    return this.#page("/trades/my", {
      symbol: f.symbol,
      side: f.side,
      order_id: f.order_id ? String(f.order_id) : undefined,
      from: rfc3339(f.from),
      to: rfc3339(f.to),
      ...pageQuery(f.page, f.limit),
    });
  }

  // ---- wallet ----

  /** The caller's deposit address on a network. */
  async depositAddress(network: string): Promise<DepositAddress> {
    if (!network) throw new SatsioError("satsio: network is required");
    return this.#do("GET", "/deposit/address/" + encodeURIComponent(network), undefined, undefined, true);
  }

  /** Deposits, newest first. */
  async depositHistory(f: WalletFilter = {}): Promise<Page<Deposit>> {
    return this.#page("/deposit/history", walletQuery(f));
  }

  /** Withdrawals, newest first. */
  async withdrawHistory(f: WalletFilter = {}): Promise<Page<Withdrawal>> {
    return this.#page("/withdraw/history", walletQuery(f));
  }

  /** The current fee for a withdrawal. */
  async estimateWithdraw(r: WithdrawEstimateRequest): Promise<WithdrawEstimate> {
    const body: Record<string, unknown> = { asset_id: r.asset_id, network: r.network, amount: money(r.amount) };
    if (r.to_address) body.to_address = r.to_address;
    return this.#do("POST", "/withdraw/estimate", undefined, body, true);
  }

  /** Send funds to an address. Unlike placeOrder it is safe to resend with the same client_withdraw_id: a duplicate is refused, never paid twice. */
  async withdraw(r: WithdrawRequest): Promise<WithdrawResult> {
    const id = r.client_withdraw_id ?? "";
    if (id.length < 1 || id.length > 64) throw new SatsioError("satsio: client_withdraw_id must be 1 to 64 characters");
    const body: Record<string, unknown> = {
      asset_id: r.asset_id,
      network: r.network,
      to_address: r.to_address,
      amount: money(r.amount),
      expected_fee: money(r.expected_fee),
    };
    if (r.memo) body.memo = r.memo;
    body.client_withdraw_id = id;
    return this.#do("POST", "/withdraw", undefined, body, true);
  }

  // ---- streams ----

  /**
   * Updates to the caller's orders in one market: new, filled, partly filled
   * and cancelled. Each event is an Order without created_at and post_only;
   * type is missing if the server did not send it. In events, total is the
   * quote amount filled so far, not the order's value as in REST replies.
   */
  async streamOrders(symbol: string, opts: StreamOptions = {}): Promise<Stream<Order>> {
    return this.#stream(BASE_PATH + "/stream/orders", { symbol: needSymbol(symbol) }, "order", true, opts);
  }

  /**
   * Changes to the caller's spot balances from trades, deposits and
   * withdrawals. Placing or cancelling an order sends no event, though it
   * moves funds between available and frozen: read balances() for that.
   */
  async streamBalances(opts: StreamOptions = {}): Promise<Stream<BalanceUpdate>> {
    return this.#stream(BASE_PATH + "/stream/balances", undefined, "balance", true, opts);
  }

  /**
   * A market's order book. Needs no API key. Every event is the whole top of
   * the book, not a change: replace your copy with it. The first event is the
   * book as it is when the stream opens; after that, at most one comes about
   * every 100 ms while the book changes. Asks are lowest first, bids highest
   * first; sequence is not set.
   *
   * limit is the levels per side: 5, 10, 20, 50, 100 or 500. 0 means 50.
   */
  async streamDepth(symbol: string, limit = 0, opts: StreamOptions = {}): Promise<Stream<OrderBook>> {
    const q = { symbol: needSymbol(symbol), limit: limit ? String(limit) : undefined };
    return this.#stream(BASE_PATH + "/stream/depth", q, "", false, opts);
  }

  // ---- plumbing ----

  /** Send one request to the external API (/ext + path) and return the parsed 2xx JSON body ({} if empty). */
  async #do(method: string, path: string, query?: Query, body?: unknown, signed = false): Promise<any> {
    path = BASE_PATH + path;
    const resp = await this.#send(method, path, query, body, signed, AbortSignal.timeout(this.#timeoutMs));
    let text: string;
    try {
      text = await resp.text();
    } catch (e) {
      throw new SatsioError(`satsio: read response: ${errText(e)}`, { cause: e });
    }
    if (resp.status < 200 || resp.status > 299) throw new APIError(resp.status, text, resp.headers);
    if (!text.trim()) return {};
    try {
      return parse(text);
    } catch (e) {
      if (text.trimStart().startsWith("<")) throw htmlError(method, path, resp);
      throw new SatsioError(`satsio: decode ${method} ${path}: ${errText(e)}`, { cause: e });
    }
  }

  /** Build, sign and send a request to path under the API root (e.g. "/ext/time"). Returns the response, 2xx or not. */
  async #send(method: string, path: string, query: Query | undefined, body: unknown, signed: boolean, signal: AbortSignal): Promise<Response> {
    if (signed && !this.#key) throw new SatsioError("satsio: this call needs an API key; pass apiKey and apiSecret");
    const u = new URL(this.#base + path);
    const q = Object.entries(query ?? {}).filter((e): e is [string, string] => !!e[1]);
    q.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    u.search = new URLSearchParams(q).toString();
    // Encode once: the signed text must be the sent text.
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const h = new Headers(this.#headers);
    h.set("Accept", "application/json");
    if (raw !== undefined) h.set("Content-Type", "application/json");
    if (signed) {
      const ts = String(Date.now() + this.#offsetMs);
      h.set("X-API-KEY", this.#key);
      h.set("X-TIMESTAMP", ts);
      // pathname + search is exactly what fetch writes on the request line.
      h.set("X-SIGNATURE", sign(this.#secret, ts, method, u.pathname + u.search, raw));
      if (this.#recvWindowMs) h.set("X-RECV-WINDOW", String(this.#recvWindowMs));
    }
    try {
      // A signed request is not followed to another URL: its signing headers
      // would go along, and its signature only fits the URL it was made for.
      return await fetch(u, { method, headers: h, body: raw, signal, redirect: signed ? "error" : "follow" });
    } catch (e) {
      if (e instanceof SatsioError) throw e; // our own abort reason, already worded
      throw new SatsioError(`satsio: ${method} ${path}: ${errText(e)}`, { cause: e });
    }
  }

  /** Read a {"data": [...], "pagination": {...}} reply. Every route reports a 1-based page. */
  async #page<T>(path: string, q: Query): Promise<Page<T>> {
    const v = await this.#do("GET", path, q, undefined, true);
    const p = v.pagination ?? {};
    return { items: v.data ?? [], page: p.page ?? 0, limit: p.limit ?? 0, total_count: p.total_count ?? 0, total_pages: p.total_pages ?? 0 };
  }

  async #stream<T>(path: string, q: Query | undefined, key: string, signed: boolean, opts: StreamOptions): Promise<Stream<T>> {
    const idleMs = opts.idleTimeoutMs ?? 90_000;
    if (!(Number.isFinite(idleMs) && idleMs >= 0)) throw new SatsioError(`satsio: idleTimeoutMs must be 0 or more, got ${idleMs}`);
    const ac = new AbortController();
    // Not AbortSignal.timeout: that would also cut the body off later.
    const timer = setTimeout(() => ac.abort(new SatsioError(`satsio: open stream: no reply in ${this.#timeoutMs} ms`)), this.#timeoutMs);
    let resp: Response;
    try {
      resp = await this.#send("GET", path, q, undefined, signed, ac.signal);
    } finally {
      clearTimeout(timer);
    }
    if (resp.status !== 200) {
      const text = await resp.text().catch(() => "");
      throw new APIError(resp.status, text.slice(0, 64 << 10), resp.headers);
    }
    if ((resp.headers.get("Content-Type") ?? "").startsWith("text/html") || !resp.body) {
      ac.abort();
      throw htmlError("GET", path, resp);
    }
    return new Stream<T>(resp.body, ac, key, idleMs);
  }
}

/**
 * Live events (Server-Sent Events). Iterate it once with for await; leaving
 * the loop closes it:
 *
 *     const s = await client.streamOrders("BTC_USDT");
 *     for await (const order of s) { ... }
 *
 * The loop ends without an error when the server ends the stream, which it
 * does within 30 s of the key being deleted or changed, and on restarts:
 * reconnect, and read the REST API for anything missed meanwhile. A broken
 * or silent connection throws SatsioError. close() from elsewhere ends the
 * loop without an error.
 */
export class Stream<T> implements AsyncIterable<T> {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #ac: AbortController;
  #key: string; // the event's payload field, e.g. "order"; "" if the whole message is the event
  #idleMs: number;
  #closed = false;
  #text = new TextDecoder();

  constructor(body: ReadableStream<Uint8Array>, ac: AbortController, key: string, idleMs: number) {
    this.#reader = body.getReader();
    this.#ac = ac;
    this.#key = key;
    this.#idleMs = idleMs;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    let buf = "";
    try {
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) {
          if (buf.length > 1 << 20) throw new SatsioError("satsio: stream: line longer than 1 MB");
          const chunk = await this.#read();
          if (chunk === undefined) return;
          buf += chunk;
          continue;
        }
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data: ")) continue; // blank line between events, or a comment
        let msg: any;
        try {
          msg = parse(line.slice(6));
        } catch (e) {
          throw new SatsioError(`satsio: bad stream event: ${errText(e)}`, { cause: e });
        }
        if (this.#key) {
          if (!msg || typeof msg !== "object") throw new SatsioError(`satsio: bad stream event: ${line.slice(6)}`);
          if (!(this.#key in msg)) continue; // an event of another type
          msg = msg[this.#key];
        }
        yield msg as T;
      }
    } finally {
      this.close();
    }
  }

  /** End the stream. Safe to call at any time; a waiting loop ends without an error. */
  close(): void {
    this.#closed = true;
    this.#ac.abort();
  }

  /** The next chunk of text, or undefined when the stream has ended. */
  async #read(): Promise<string | undefined> {
    const timer = this.#idleMs
      ? setTimeout(() => this.#ac.abort(new SatsioError(`satsio: stream: no data for ${this.#idleMs} ms`)), this.#idleMs)
      : undefined;
    try {
      const { done, value } = await this.#reader.read();
      return done ? undefined : this.#text.decode(value, { stream: true });
    } catch (e) {
      if (this.#closed) return undefined;
      if (e instanceof SatsioError) throw e;
      throw new SatsioError(`satsio: stream: ${errText(e)}`, { cause: e });
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Parse API JSON. Sides are upper-cased: some routes pass the stored value
 * through as is. A number that is not a safe integer keeps its exact text, so
 * money sent as a JSON number is never rounded to a float.
 */
function parse(text: string): any {
  return JSON.parse(text, (k: string, v: unknown, ctx?: { source?: string }) => {
    if ((k === "side" || k === "last_side") && typeof v === "string") return v.toUpperCase();
    if (typeof v === "number" && !Number.isSafeInteger(v) && ctx?.source !== undefined) return ctx.source;
    return v;
  });
}

/** An HTML page where JSON was expected, e.g. from a wrong base URL. */
function htmlError(method: string, path: string, resp: Response): SatsioError {
  const host = resp.url ? new URL(resp.url).host : "?";
  return new SatsioError(
    `satsio: ${method} ${path}: got an HTML page, not JSON (HTTP ${resp.status} from ${host}); check the base URL`,
  );
}

function errText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  return e.cause instanceof Error ? `${e.message}: ${e.cause.message}` : e.message;
}

function needSymbol(symbol: string): string {
  if (!symbol) throw new SatsioError("satsio: symbol is required, e.g. BTC_USDT");
  return symbol;
}

function needId(id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) throw new SatsioError("satsio: order ID is required");
  return String(id);
}

/** Money as the API wants it: a plain decimal string, no exponent, no trailing zeros. */
function money(v: MoneyInput): string {
  let s: string | undefined;
  if (typeof v === "string") s = v.trim();
  else if (typeof v === "bigint") s = v.toString();
  else if (v && typeof v === "object" && typeof v.toFixed === "function") s = v.toFixed();
  if (s === undefined) {
    throw new SatsioError(`satsio: pass money as a decimal string, bigint or decimal object, not ${typeof v}`);
  }
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new SatsioError(`satsio: bad number ${JSON.stringify(s)}`);
  const int = m[2].replace(/^0+(?=\d)/, "");
  const frac = (m[3] ?? "").replace(/0+$/, "");
  const out = frac ? `${int}.${frac}` : int;
  return out === "0" ? "0" : m[1] + out;
}

function unix(t: TimeInput | undefined): string | undefined {
  if (t === undefined) return undefined;
  return String(Math.floor(t instanceof Date ? t.getTime() / 1000 : t));
}

function rfc3339(t: TimeInput | undefined): string | undefined {
  if (t === undefined) return undefined;
  return new Date(t instanceof Date ? t.getTime() : t * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Every list route counts pages from 1, and reads a missing page as 1. */
function pageQuery(page?: number, limit?: number): Query {
  return { page: page && page > 1 ? String(page) : undefined, limit: limit && limit > 0 ? String(limit) : undefined };
}

function orderQuery(f: OrderFilter): Query {
  return { symbol: f.symbol, side: f.side, type: f.type, status: f.status, from: unix(f.from), to: unix(f.to), ...pageQuery(f.page, f.limit) };
}

function walletQuery(f: WalletFilter): Query {
  return { asset: f.asset, network: f.network, status: f.status, from: rfc3339(f.from), to: rfc3339(f.to), ...pageQuery(f.page, f.limit) };
}
