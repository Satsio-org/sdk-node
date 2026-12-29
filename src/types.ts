// Types the API returns. Field names are the API's own (snake_case).
//
// Every price, amount and fee is a Money: the exact decimal string the API
// sent, e.g. "0.00099". It is never a JS number, because 0.1 as a float is
// not exactly 0.1. Pass it to the decimal library you use, such as decimal.js.

/** An exact decimal string, e.g. "65000.5". */
export type Money = string;

/**
 * A Money that is null when there is no value, e.g. the last price of a
 * market that has not traded.
 */
export type MaybeMoney = Money | null;

/** Money you pass in: a decimal string, a bigint, or a decimal object such as decimal.js, big.js or bignumber.js. Not a JS number. */
export type MoneyInput = string | bigint | (object & { toFixed(): string }); // object: a number has toFixed too

/** A time you pass in: a Date, or Unix seconds. */
export type TimeInput = Date | number;

/** Order or trade side. Replies are upper-cased by the SDK. */
export type Side = "BUY" | "SELL";
export type OrderType = "LIMIT" | "MARKET";
export type OrderStatus = "NEW" | "PARTIALLY_FILLED" | "FILLED" | "CANCELED";
export type DepositStatus = "PENDING" | "CONFIRMED";
export type WithdrawalStatus = "PENDING" | "SUCCESSFUL" | "FAILED";
/** The funding wallet holds deposits and withdrawals; the spot wallet is for trading. */
export type AccountType = "FUNDING" | "SPOT";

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

/** A market's 24-hour (and 7-day) statistics. Price and volume fields are null until the market has traded. */
export interface Ticker {
  symbol: string;
  base: string;
  quote: string;
  last_price: MaybeMoney;
  last_amount: MaybeMoney;
  last_side: Side | null; // taker side of the last trade; null if none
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
  /** Grows as the book changes. On a stream, compare it only within one connection: it can be lower after a reconnect. */
  sequence: number;
  asks: PriceLevel[];
  bids: PriceLevel[];
}

/** A trade in a market. */
export interface PublicTrade {
  trade_id: number;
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
  asset_id: string; // UUID; requests take the ticker, not this
  balance_precision: number;
  funding_wallet: { balance: Money };
  spot_wallet: {
    available: Money;
    frozen: Money; // locked in open orders
    total: Money;
  };
}

/** A balance from balances(accountType): the wallet that was not asked for is null. */
export interface WalletBalance extends Omit<Balance, "funding_wallet" | "spot_wallet"> {
  funding_wallet: Balance["funding_wallet"] | null;
  spot_wallet: Balance["spot_wallet"] | null;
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

/** One of the caller's orders, the same in every reply and stream event. */
export interface Order {
  order_id: number;
  symbol: string;
  side: Side;
  type: OrderType;
  status: OrderStatus;
  amount: MaybeMoney;
  filled_amount: Money;
  price: MaybeMoney;
  quote_amount: MaybeMoney; // price × amount; null for a market order
  filled_quote_amount: Money; // the quote amount filled so far, before fees
  post_only: boolean;
  created_at: string; // RFC 3339
}

/** One of the caller's fills. */
export interface Trade {
  trade_id: number;
  order_id: number;
  symbol: string;
  side: Side;
  price: Money;
  amount: Money;
  quote_amount: Money; // price × amount, before the fee
  fee: Money; // quote asset
  quote_amount_after_fee: Money; // buy: quote_amount + fee; sell: quote_amount − fee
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

/** The caller's address for deposits of one asset on one network. */
export interface DepositAddress {
  asset: string;
  network: string;
  address: string;
  /** Send it with the deposit. null when the network needs none. */
  memo: string | null;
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
  status: DepositStatus;
  amount: Money;
  created_at: string; // RFC 3339
  explorer_url: string | null;
}

/** One outgoing transfer. */
export interface Withdrawal {
  id: string; // WithdrawResult.id
  asset: string;
  network: string;
  to_address: string;
  amount: Money;
  fee: Money;
  net_amount: Money; // what the address receives
  tx_hash: string | null;
  status: WithdrawalStatus;
  memo: string | null;
  created_at: string; // RFC 3339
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
  id: string; // Withdrawal.id in withdrawHistory
  status: string;
}

/** One asset's spot balance, as streamBalances sends it. */
export interface SpotBalance {
  asset: string; // ticker, e.g. BTC
  spot_wallet: Balance["spot_wallet"];
}

/**
 * A streamOrders or streamBalances event. A snapshot is the current state and
 * replaces everything you have; an update is the new value of one item.
 */
export type StreamEvent<T> = { event: "snapshot"; data: T[] } | { event: "update"; data: T };

// ---- requests ----

/** A new order. The server checks the market's rules (precision, minimum and maximum amount); see Market. */
export interface PlaceOrderRequest {
  symbol: string;
  side: Side;
  type: OrderType;
  /** In the base asset, e.g. BTC; with by_total, in the quote asset. */
  amount: MoneyInput;
  /** Required for LIMIT, ignored for MARKET. */
  price?: MoneyInput;
  /** Refuse the order if it would trade at once (maker only). */
  post_only?: boolean;
  by_total?: boolean;
}

/** Narrows orderHistory. */
export interface OrderFilter {
  symbol?: string;
  side?: Side;
  type?: OrderType;
  status?: OrderStatus | "open" | "closed";
  from?: TimeInput; // second precision; from alone is open-ended
  to?: TimeInput;
  page?: number; // 1-based
  limit?: number; // 1 to 100; default 50
}

/** Narrows openOrders. */
export interface OpenOrderFilter extends Omit<OrderFilter, "status"> {
  status?: "open" | "NEW" | "PARTIALLY_FILLED"; // default "open", which is both
}

/** Narrows myTrades. */
export interface TradeFilter {
  symbol?: string;
  side?: Side;
  order_id?: number;
  from?: TimeInput; // second precision; from alone is open-ended
  to?: TimeInput;
  page?: number;
  limit?: number; // 1 to 100; default 50
}

/** Narrows depositHistory (S is DepositStatus) and withdrawHistory (S is WithdrawalStatus). */
export interface WalletFilter<S extends string = string> {
  asset?: string;
  network?: string; // withdrawHistory only
  status?: S;
  from?: TimeInput;
  to?: TimeInput;
  page?: number;
  limit?: number; // 1 to 100; default 50
}

export interface KlinesParams {
  symbol: string;
  /** Minutes "1", "5", "15", "30", "60", "240", "720", or "D", "1D", "1W". "1M" is accepted but has no candles. Anything else is a 400. */
  resolution: string;
  from: TimeInput; // must be before to; second precision
  to: TimeInput;
  limit?: number; // keep only the last limit candles of the range
}

export interface WithdrawEstimateRequest {
  asset: string; // ticker, e.g. USDT
  network: string;
  amount: MoneyInput;
  to_address?: string;
}

/** Sends funds out. Needs a key with the withdraw permission and an IP allowlist. */
export interface WithdrawRequest {
  asset: string; // ticker, e.g. USDT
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
   * Your own ID, 1 to 64 characters. Once a request passes validation, the
   * account checks and the daily limit, its ID is used for 24 hours, even if
   * the withdrawal is then refused or fails, and sending it again is refused
   * (isDuplicateWithdraw). A request refused before that leaves the ID unused.
   *
   * After a timeout, check withdrawHistory() first. Resend only with the same
   * ID: a new one can pay out twice.
   */
  client_withdraw_id: string;
}
