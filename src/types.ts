// Types the API returns. Field names are the API's own (snake_case).
//
// Every price, amount and fee is a Money: the exact decimal string the API
// sent, e.g. "0.00099". It is never a JS number, because 0.1 as a float is
// not exactly 0.1. Pass it to the decimal library you use, such as decimal.js.

/** An exact decimal string, e.g. "65000.5". */
export type Money = string;

/**
 * A Money the API may leave out: "" or null when there is no value yet, e.g.
 * the last price of a market that has not traded. Both are falsy, so
 * `if (m.last_price)` checks for a value.
 */
export type MaybeMoney = string | null;

/** Money you pass in: a decimal string, a bigint, or a decimal object such as decimal.js, big.js or bignumber.js. Not a JS number. */
export type MoneyInput = string | bigint | (object & { toFixed(): string }); // object: a number has toFixed too

/** A time you pass in: a Date, or Unix seconds. */
export type TimeInput = Date | number;

/** Order or trade side. Replies are upper-cased by the SDK. */
export type Side = "BUY" | "SELL";
/** Stop types only appear on orders placed on the website. */
export type OrderType = "LIMIT" | "MARKET" | "STOP-LIMIT" | "STOP-MARKET";
export type OrderStatus = "NEW" | "PARTIALLY_FILLED" | "PENDING_CANCEL" | "FILLED" | "CANCELED";

/** A trading pair and its order rules. */
export interface Market {
  symbol: string; // e.g. BTC_USDT
  base: string;
  quote: string;
  amount_precision: number;
  price_precision: number;
  fee_precision: number;
  min_amount: Money;
  min_total: Money; // smallest price × amount allowed
  max_amount: Money; // limit orders; "0" means no limit
  max_market_amount: Money; // market orders; "0" means no limit
  /** false means new orders are refused; open ones can still be cancelled. */
  is_active: boolean;
  last_price: MaybeMoney;
  change_24h: MaybeMoney; // percent: "5.00" means +5%
  base_volume_24h: MaybeMoney;
  quote_volume_24h: MaybeMoney;
}

/** A market's 24-hour (and 7-day) statistics. Price and volume fields are empty until the market has traded. */
export interface Ticker {
  symbol: string;
  base: string;
  quote: string;
  last_price: MaybeMoney;
  last_amount: MaybeMoney;
  last_side: Side | ""; // taker side of the last trade; "" if none
  change_24h: MaybeMoney; // percent
  high_24h: MaybeMoney;
  low_24h: MaybeMoney;
  base_volume_24h: MaybeMoney;
  quote_volume_24h: MaybeMoney;
  change_7d: MaybeMoney; // percent
  base_volume_7d: MaybeMoney;
  bid_count: number;
  ask_count: number;
}

/** One price in the order book and the total amount at it. */
export interface PriceLevel {
  price: Money;
  amount: Money;
}

/** A depth snapshot. Asks are lowest first, bids highest first. */
export interface OrderBook {
  symbol: string;
  sequence?: number; // not set on depth stream events
  asks: PriceLevel[];
  bids: PriceLevel[];
}

/** A trade in a market. */
export interface PublicTrade {
  price: Money;
  amount: Money;
  quote_amount: Money;
  symbol: string;
  side: Side; // taker side
  timestamp: number; // Unix microseconds
}

/** One candle. time is when it opens. */
export interface Kline {
  time: Date;
  open: Money;
  high: Money;
  low: Money;
  close: Money;
  volume: Money;
}

/** One asset's balance in the funding wallet (deposits and withdrawals) and the spot wallet (trading). */
export interface Balance {
  asset: string; // ticker, e.g. BTC
  asset_id: string; // UUID; pass it to estimateWithdraw and withdraw
  balance_precision: number;
  funding_wallet: { balance: Money };
  spot_wallet: {
    available: Money;
    frozen: Money; // locked in open orders
    total: Money;
  };
}

/** The caller's fee rate in one market. Rates are fractions: "0.00099" means 0.099%. A negative rate is a rebate. */
export interface FeeRate {
  symbol: string;
  maker_fee: Money;
  taker_fee: Money;
}

/** The key's use of one of its limits in the current window. */
export interface RateLimit {
  name: string; // "requests", "orders" or "history"
  limit: number;
  window_seconds: number;
  used: number;
}

/**
 * One of the caller's orders. Which fields are set depends on the call:
 * created_at is missing in cancelOrder's reply and in stream events, price is
 * empty for a market order, and post_only is only set in placeOrder's reply.
 */
export interface Order {
  order_id: number;
  symbol: string;
  side: Side;
  type?: OrderType; // missing on a stream event if the engine did not send it
  status: OrderStatus;
  amount: MaybeMoney;
  filled_amount: Money;
  price: MaybeMoney;
  /** In the quote asset: price × amount, or for a market order what it has spent. In streamOrders events, the quote amount filled so far. */
  total: MaybeMoney;
  post_only?: boolean;
  created_at?: string; // RFC 3339
}

/** One of the caller's fills. */
export interface Trade {
  trade_id: number;
  order_id: number;
  symbol: string;
  side: Side;
  price: Money;
  filled_amount: Money;
  total: Money; // quote asset, before fee
  fee: Money; // quote asset
  total_after_fee: Money; // buy: total + fee; sell: total − fee
  created_at: string; // RFC 3339
}

/** One page of a list. Pages start at 1. */
export interface Page<T> {
  items: T[];
  page: number;
  limit: number;
  total_count: number;
  total_pages: number;
}

/** The caller's address for deposits on one network. */
export interface DepositAddress {
  address: string;
  network: string;
}

/** One incoming transfer. Nullable fields are null until known. */
export interface Deposit {
  id: string;
  asset: string;
  network: string;
  block_number: number | null;
  from_address: string | null;
  to_address: string | null;
  tx_hash: string | null;
  status: string; // upper case
  amount: Money;
  created_at: string; // as the blockchain service sends it
  explorer_url: string | null;
}

/** One outgoing transfer. */
export interface Withdrawal {
  id: string; // the trackId withdraw returned
  asset: string;
  network: string;
  to_address: string;
  amount: Money;
  fee: Money;
  net_amount: Money; // what the address receives
  tx_hash: string | null;
  status: string; // upper case
  memo: string | null;
  error: string | null;
  created_at: string;
  explorer_url: string | null;
}

/** The fee the withdrawal would cost now. */
export interface WithdrawEstimate {
  asset: string;
  network: string;
  amount: Money;
  fee: Money;
  net_amount: Money;
}

/** The new withdrawal's ID and first status. */
export interface WithdrawResult {
  trackId: string; // Withdrawal.id in withdrawHistory
  status: string;
}

/** A change to one asset's spot balance. */
export interface BalanceUpdate {
  asset: string; // ticker, e.g. BTC
  available: Money;
  frozen: Money;
  total: Money;
}

// ---- requests ----

/** A new order. The server checks the market's rules (precision, minimum and maximum amount); see Market. */
export interface PlaceOrderRequest {
  symbol: string;
  side: Side;
  type: "LIMIT" | "MARKET";
  /** In the base asset, e.g. BTC; with by_total, in the quote asset. */
  amount: MoneyInput;
  /** Required for LIMIT, ignored for MARKET. */
  price?: MoneyInput;
  /** Refuse the order if it would trade at once (maker only). */
  post_only?: boolean;
  by_total?: boolean;
}

/** Narrows openOrders and orderHistory. */
export interface OrderFilter {
  symbol?: string;
  side?: Side;
  type?: OrderType;
  status?: OrderStatus; // orderHistory only
  from?: TimeInput; // second precision; from alone means the 24 h after it
  to?: TimeInput;
  page?: number; // 1-based
  limit?: number; // 1 to 100; default is the server's
}

/** Narrows myTrades. */
export interface TradeFilter {
  symbol?: string;
  side?: Side;
  order_id?: number;
  from?: TimeInput; // from alone means the 24 h after it
  to?: TimeInput;
  page?: number;
  limit?: number; // 1 to 100; default 100
}

/** Narrows depositHistory and withdrawHistory. */
export interface WalletFilter {
  asset?: string;
  network?: string; // withdrawHistory only
  status?: string;
  from?: TimeInput;
  to?: TimeInput;
  page?: number;
  limit?: number; // 1 to 100; default 10
}

export interface KlinesParams {
  symbol: string;
  /** Minutes "1", "5", "15", "30", "60", "240", "720", or "1D", "2D", "3D", "1W", "1M". The server reads anything else as "1". */
  resolution: string;
  from: TimeInput; // must be before to; second precision
  to: TimeInput;
  countback?: number; // at most this many candles, newest last
}

export interface WithdrawEstimateRequest {
  asset_id: string; // the asset's UUID, as in Balance.asset_id
  network: string;
  amount: MoneyInput;
  to_address?: string;
}

/** Sends funds out. Needs a key with the withdraw permission and an IP allowlist. */
export interface WithdrawRequest {
  asset_id: string; // the asset's UUID, as in Balance.asset_id
  network: string;
  to_address: string;
  amount: MoneyInput;
  /**
   * WithdrawEstimate.fee. If the fee has changed since, the server refuses
   * with ErrorCode.WITHDRAW_FEE_CHANGED and the ID is used up: estimate again
   * and send with a new client_withdraw_id.
   */
  expected_fee: MoneyInput;
  memo?: string; // for networks that need one
  /**
   * Your own ID, 1 to 64 characters. The same ID within 24 hours is refused
   * (isDuplicateWithdraw), so a resent request cannot pay out twice. Reuse it
   * only when retrying after no reply (a timeout); any refusal from the server
   * needs a new ID.
   */
  client_withdraw_id: string;
}
