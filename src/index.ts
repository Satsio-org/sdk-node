// Client for the Satsio external trading API (/api/v1/ext). Public market
// data needs no key; every other call is signed with an API key and secret.

import { createHmac } from "node:crypto";
import { APIError, SatsioError } from "./errors.ts";
import type {
  AccountType,
  Balance,
  Deposit,
  DepositAddress,
  DepositStatus,
  FeeRate,
  Kline,
  KlinesParams,
  Market,
  MoneyInput,
  OpenOrderFilter,
  Order,
  OrderBook,
  OrderFilter,
  Page,
  PlaceOrderRequest,
  PublicTrade,
  RateLimit,
  SpotBalance,
  StreamEvent,
  Ticker,
  TimeInput,
  Trade,
  TradeFilter,
  WalletBalance,
  WalletFilter,
  Withdrawal,
  WithdrawalStatus,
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
    return this.#list("/markets");
  }

  /** One trading pair. Unlike in markets(), its 24h values are always null; use ticker() for those. */
  async market(symbol: string): Promise<Market> {
    return this.#do("GET", "/markets/" + encodeURIComponent(needSymbol(symbol)));
  }

  /** One market's ticker. */
  async ticker(symbol: string): Promise<Ticker> {
    return this.#do("GET", "/ticker", { symbol: needSymbol(symbol) });
  }

  /** The ticker of every listed market, sorted by symbol. */
  async tickers(): Promise<Ticker[]> {
    return this.#list("/ticker");
  }

  /** An order book snapshot with up to limit levels per side (1 to 500). 0 uses the server default, 50. */
  async depth(symbol: string, limit = 0): Promise<OrderBook> {
    return this.#do("GET", "/depth", { symbol: needSymbol(symbol), limit: limit ? String(limit) : undefined });
  }

  /** The latest trades in a market. */
  async recentTrades(symbol: string): Promise<PublicTrade[]> {
    return this.#list("/trades/recent/" + encodeURIComponent(needSymbol(symbol)));
  }

  /** Candles, oldest first. No candles in the range gives []. */
  async klines(p: KlinesParams): Promise<Kline[]> {
    const rows = await this.#list<any>("/klines", {
      symbol: needSymbol(p.symbol),
      resolution: p.resolution,
      from: unix(p.from),
      to: unix(p.to),
      limit: p.limit && p.limit > 0 ? String(p.limit) : undefined,
    });
    // String(): a whole number sent as a JSON number is parsed as a number.
    return rows.map((k) => ({
      time: new Date(k.time * 1000),
      open: String(k.open),
      high: String(k.high),
      low: String(k.low),
      close: String(k.close),
      volume: String(k.volume),
    }));
  }

  // ---- account (read) ----

  /** The account's balances. With accountType, only that wallet's: the other one is null in each balance. */
  async balances(): Promise<Balance[]>;
  async balances(accountType?: AccountType): Promise<WalletBalance[]>;
  async balances(accountType?: AccountType): Promise<WalletBalance[]> {
    return this.#list("/account/balances", { account_type: accountType }, true);
  }

  /** One asset's balance, e.g. "BTC". An unknown asset gives a 404 APIError. */
  async balance(asset: string): Promise<Balance> {
    return this.#do("GET", "/account/balances/" + encodeURIComponent(needAsset(asset)), undefined, undefined, true);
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

  /** Cancel one order; returns it as CANCELED. The engine finds orders by market and ID, so symbol is required. */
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

  /** One order by ID, open or closed. If the account has no such order: an APIError with ErrorCode.ORDER_NOT_FOUND. */
  async order(symbol: string, orderId: number): Promise<Order> {
    const q = { symbol: needSymbol(symbol) };
    return this.#do("GET", "/orders/" + needId(orderId), q, undefined, true);
  }

  /** Open orders. */
  async openOrders(f: OpenOrderFilter = {}): Promise<Page<Order>> {
    return this.#page("/orders/open", orderQuery(f));
  }

  /** The caller's orders, open and closed, newest first. Set f.status to narrow it, e.g. "closed" or "FILLED". */
  async orderHistory(f: OrderFilter = {}): Promise<Page<Order>> {
    return this.#page("/orders/history", orderQuery(f));
  }

  /** The caller's fills. */
  async myTrades(f: TradeFilter = {}): Promise<Page<Trade>> {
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

  /** The caller's address for deposits of asset (a ticker, e.g. "USDT") on network. If its memo is not null, deposits must carry it. */
  async depositAddress(asset: string, network: string): Promise<DepositAddress> {
    needAsset(asset);
    if (!network) throw new SatsioError("satsio: network is required");
    return this.#do("GET", "/deposit/address", { asset, network }, undefined, true);
  }

  /** Deposits, newest first. */
  async depositHistory(f: WalletFilter<DepositStatus> = {}): Promise<Page<Deposit>> {
    return this.#page("/deposit/history", walletQuery(f));
  }

  /** Withdrawals, newest first. */
  async withdrawHistory(f: WalletFilter<WithdrawalStatus> = {}): Promise<Page<Withdrawal>> {
    return this.#page("/withdraw/history", walletQuery(f));
  }

  /** The current fee for a withdrawal. */
  async estimateWithdraw(r: WithdrawEstimateRequest): Promise<WithdrawEstimate> {
    const body: Record<string, unknown> = { asset: needAsset(r.asset), network: r.network, amount: money(r.amount) };
    if (r.to_address) body.to_address = r.to_address;
    return this.#do("POST", "/withdraw/estimate", undefined, body, true);
  }

  /**
   * Send funds to an address. After a timeout, check withdrawHistory() before
   * resending, and resend only with the same client_withdraw_id: the server
   * refuses a duplicate, but a new ID can pay out twice.
   */
  async withdraw(r: WithdrawRequest): Promise<WithdrawResult> {
    const id = r.client_withdraw_id ?? "";
    if (id.length < 1 || id.length > 64) throw new SatsioError("satsio: client_withdraw_id must be 1 to 64 characters");
    const body: Record<string, unknown> = {
      asset: needAsset(r.asset),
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
   * The caller's orders in one market, or in every market without symbol.
   * First a snapshot of the open orders, then an update with the whole order
   * each time one is placed, filled or closed. Keep them by order_id: FILLED
   * and CANCELED mean the order is closed.
   */
  async streamOrders(symbol?: string, opts: StreamOptions = {}): Promise<Stream<StreamEvent<Order>>> {
    // "" is refused, not read as every market: it is more likely a mistake.
    const q = { symbol: symbol === undefined ? undefined : needSymbol(symbol) };
    return this.#stream(BASE_PATH + "/stream/orders", q, stateEvent<Order>, true, opts);
  }

  /**
   * The caller's spot balances. First a snapshot of every asset, then an
   * update with the asset's whole balance each time it changes, including
   * when placing or closing an order moves funds in or out of frozen.
   */
  async streamBalances(opts: StreamOptions = {}): Promise<Stream<StreamEvent<SpotBalance>>> {
    return this.#stream(BASE_PATH + "/stream/balances", undefined, stateEvent<SpotBalance>, true, opts);
  }

  /**
   * A market's order book. Needs no API key. Every event is the whole top of
   * the book, not a change: replace your copy with it. The first event is the
   * book as it is when the stream opens; after that, at most one comes about
   * every 100 ms while the book changes. Asks are lowest first, bids highest
   * first. Compare sequence only within one connection.
   *
   * limit is the levels per side: 5, 10, 20, 50, 100 or 500. 0 means 50.
   */
  async streamDepth(symbol: string, limit = 0, opts: StreamOptions = {}): Promise<Stream<OrderBook>> {
    const q = { symbol: needSymbol(symbol), limit: limit ? String(limit) : undefined };
    return this.#stream(BASE_PATH + "/stream/depth", q, bookEvent, false, opts);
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

  /** Read a {"data": [...]} reply. */
  async #list<T>(path: string, q?: Query, signed = false): Promise<T[]> {
    const { data } = await this.#do("GET", path, q, undefined, signed);
    if (!Array.isArray(data)) throw new SatsioError(`satsio: decode GET ${BASE_PATH + path}: no data list in the reply`);
    return data;
  }

  /** Read a {"data": [...], "pagination": {...}} reply. Every route reports a 1-based page. */
  async #page<T>(path: string, q: Query): Promise<Page<T>> {
    const v = await this.#do("GET", path, q, undefined, true);
    const p = v.pagination ?? {};
    return { items: v.data ?? [], page: p.page ?? 0, limit: p.limit ?? 0, total_count: p.total_count ?? 0, total_pages: p.total_pages ?? 0 };
  }

  async #stream<T>(path: string, q: Query | undefined, decode: Decode<T>, signed: boolean, opts: StreamOptions): Promise<Stream<T>> {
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
    return new Stream<T>(resp.body, ac, decode, idleMs);
  }
}

/** Turns one event's name and parsed data into what the stream yields; undefined skips an event of an unknown name. */
type Decode<T> = (event: string, msg: any) => T | undefined;

/** An orders or balances event: the snapshot is {"data": [...]}, an update is one item. */
function stateEvent<T>(event: string, msg: any): StreamEvent<T> | undefined {
  if (event === "snapshot") {
    if (!Array.isArray(msg?.data)) throw new Error("snapshot has no data list");
    return { event, data: msg.data };
  }
  if (event === "update") {
    if (!msg || typeof msg !== "object") throw new Error("update is not an object");
    return { event, data: msg };
  }
  return undefined;
}

/** A depth event: always a snapshot, the whole book. */
function bookEvent(event: string, msg: any): OrderBook | undefined {
  if (event !== "snapshot") return undefined;
  if (!msg || typeof msg !== "object") throw new Error("snapshot is not an object");
  return msg;
}

/** Longest stream line, in characters. A snapshot is one line with every open order or asset, so it can be long. */
const MAX_LINE = 16 << 20;

/**
 * Live events (Server-Sent Events). Iterate it once with for await; leaving
 * the loop closes it:
 *
 *     const s = await client.streamOrders("BTC_USDT");
 *     for await (const e of s) { ... }
 *
 * The loop ends without an error when the server ends the stream. It does so
 * if this client falls behind, within 30 s of the key being deleted or losing
 * the read permission, and on restarts. Reconnect: the new stream starts with
 * a snapshot that replaces what you have. A broken or silent connection
 * throws SatsioError. close() from elsewhere ends the loop without an error.
 */
export class Stream<T> implements AsyncIterable<T> {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #ac: AbortController;
  #decode: Decode<T>;
  #idleMs: number;
  #closed = false;
  #text = new TextDecoder();

  constructor(body: ReadableStream<Uint8Array>, ac: AbortController, decode: Decode<T>, idleMs: number) {
    this.#reader = body.getReader();
    this.#ac = ac;
    this.#decode = decode;
    this.#idleMs = idleMs;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    let buf = "";
    let scanned = 0; // how much of buf is known to hold no newline
    let event = ""; // from the "event:" line, which comes before "data:"
    try {
      for (;;) {
        const nl = buf.indexOf("\n", scanned);
        if (nl < 0) {
          if (buf.length > MAX_LINE) throw new SatsioError("satsio: stream: line longer than 16 MB");
          scanned = buf.length;
          const chunk = await this.#read();
          if (chunk === undefined) return;
          buf += chunk;
          continue;
        }
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        scanned = 0;
        if (line === "") event = ""; // the end of an event
        else if (line.startsWith("event: ")) event = line.slice(7);
        if (!line.startsWith("data: ")) continue; // the above, or a comment
        let v: T | undefined;
        try {
          v = this.#decode(event, parse(line.slice(6)));
        } catch (e) {
          throw new SatsioError(`satsio: bad stream event: ${errText(e)}`, { cause: e });
        }
        if (v !== undefined) yield v;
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

function needAsset(asset: string): string {
  if (!asset) throw new SatsioError("satsio: asset is required, e.g. BTC");
  return asset;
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
  return { symbol: f.symbol, side: f.side, type: f.type, status: f.status, from: rfc3339(f.from), to: rfc3339(f.to), ...pageQuery(f.page, f.limit) };
}

function walletQuery(f: WalletFilter): Query {
  return { asset: f.asset, network: f.network, status: f.status, from: rfc3339(f.from), to: rfc3339(f.to), ...pageQuery(f.page, f.limit) };
}
