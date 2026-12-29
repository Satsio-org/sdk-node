# Satsio Node.js SDK

A TypeScript client for the Satsio external trading API (`/api/v1/ext`). It
signs requests for you, returns typed replies, and reads the live order,
balance and order book streams.

The full API reference is at `https://api.satsio.com/api/v1/ext/docs`.

```bash
npm install @satsio/sdk
```

Node 22.18 or newer. No dependencies: it uses Node's own `fetch` and `crypto`.

Every price, amount and fee is a **string** with the exact decimal the API
sent, such as `"0.00099"`. It is never a JS `number`, because `0.1` as a float
is not exactly 0.1. Pass these strings to the decimal library you use. Money
you send can be a string, a `bigint`, or a decimal object such as decimal.js,
big.js or bignumber.js (anything with `toFixed()`). A `number` is refused.

## Quick start

```ts
import { Client, DEFAULT_URL } from "@satsio/sdk";

const c = new Client(DEFAULT_URL, {
  apiKey: process.env.SATSIO_KEY,
  apiSecret: process.env.SATSIO_SECRET,
});

// Fix any gap between your clock and the server's (see "Signing").
await c.syncTime();

const book = await c.depth("BTC_USDT", 10);

const order = await c.placeOrder({
  symbol: "BTC_USDT",
  side: "BUY",
  type: "LIMIT",
  amount: "0.01",
  price: "60000",
  post_only: true,
});

await c.cancelOrder("BTC_USDT", order.order_id);
```

For public market data only, leave out `apiKey` and `apiSecret`.

Field names in requests and replies are the API's own, in snake_case.

## API keys

Create keys on the website. The secret is shown only once. A key has any of
three permissions:

| Permission | Methods |
|---|---|
| `read` | `balances`, `balance`, `fees`, `rateLimits`, `order`, `openOrders`, `orderHistory`, `myTrades`, deposit and withdrawal history, `estimateWithdraw`, `streamOrders`, `streamBalances` |
| `trade` | `placeOrder`, `cancelOrder`, `cancelOpenOrders`, `cancelAllOrders` |
| `withdraw` | `withdraw`. Works only for a key that has an IP allowlist. |

Market data (`markets`, `ticker`, `depth`, `recentTrades`, `klines`,
`serverTime`, `streamDepth`) needs no key.

## Methods

| Area | Methods |
|---|---|
| Market data | `serverTime`, `markets`, `market`, `ticker`, `tickers`, `depth`, `recentTrades`, `klines` |
| Account | `balances`, `balance`, `fees`, `rateLimits` |
| Orders | `placeOrder`, `cancelOrder`, `cancelOpenOrders`, `cancelAllOrders`, `order`, `openOrders`, `orderHistory`, `myTrades` |
| Wallet | `depositAddress`, `depositHistory`, `estimateWithdraw`, `withdraw`, `withdrawHistory` |
| Streams | `streamOrders`, `streamBalances`, `streamDepth` (order book, no key needed) |

Every method returns a promise. REST calls time out after `timeoutMs`
(default 10000), set on `Client`.

`order` finds open and closed orders by ID. `balances("FUNDING")` or
`balances("SPOT")` reads one wallet; the other is then `null` in each balance.

An order's `quote_amount` is its price × amount, `null` for a market order.
`filled_quote_amount` is the quote amount filled so far, before fees.

Times you pass, such as `from` and `to` in filters, are a `Date` or Unix
seconds.

## Signing

The SDK signs every private request for you. The server rejects a request
whose timestamp is more than 5 s old or more than 1 s in the future.

- Call `syncTime()` at start-up. Call it again if calls fail with
  `ErrorCode.TIMESTAMP_INVALID`.
- On a slow network, allow more time with the `recvWindowMs` option (at most
  60000).

To sign requests yourself, `sign()` builds the `X-SIGNATURE` value.

## Errors

Everything the SDK throws is a `SatsioError`. A reply that is not 2xx is an
`APIError`, a subclass, with the HTTP `status`, the API's `code`, its
`apiMessage` and the `requestId`. `ErrorCode` names the codes you may want to
handle.

```ts
import { APIError, isRateLimited } from "@satsio/sdk";

try {
  await c.balances();
} catch (e) {
  if (isRateLimited(e)) await new Promise((r) => setTimeout(r, e.retryAfterMs));
  else if (e instanceof APIError) console.log(e.code, e.apiMessage, e.requestId);
  else throw e;
}
```

The SDK does not retry anything itself, because only you know when a retry is
safe:

- **Orders:** `placeOrder` has no client order ID yet. After a timeout, check
  `openOrders` before you send the order again, or you may place it twice.
- **Withdrawals:** `withdraw` needs a `client_withdraw_id` you choose. After a
  timeout, check `withdrawHistory` first. If you do resend, use the **same**
  ID, so that the server refuses a duplicate (`isDuplicateWithdraw`). A new ID
  can pay out twice.
- **Fee changes:** if the fee changed since `estimateWithdraw`, the server
  refuses with `ErrorCode.WITHDRAW_FEE_CHANGED`, and `err.details` holds
  `expected_fee` and `current_fee`. Estimate again, then retry with a **new**
  `client_withdraw_id`; the old one is used up.

A `client_withdraw_id` stays used for 24 hours once the request has passed
validation, the account checks and the daily limit, even if the withdrawal is
then refused or fails. A request refused before that (a bad request, an amount
outside the asset's limits, a restricted account,
`ErrorCode.WITHDRAW_DAILY_LIMIT` or `ErrorCode.WITHDRAW_CHECK_UNAVAILABLE`)
leaves the ID unused.

## Withdrawals

```ts
const est = await c.estimateWithdraw({ asset: "USDT", network: "TRON", amount });
const res = await c.withdraw({
  asset: "USDT", network: "TRON", to_address: to, amount,
  expected_fee: est.fee, client_withdraw_id: "payout-2026-11-16-001",
});
// res.id is the withdrawal's id in withdrawHistory
```

For deposits, `depositAddress("USDT", "TRON")` gives the address. If its `memo`
is not `null`, the deposit must carry it.

## Lists

`openOrders`, `orderHistory`, `myTrades`, `depositHistory` and
`withdrawHistory` return a `Page<T>` with `items`, `page`, `limit`,
`total_count` and `total_pages`. Pages start at 1. A page holds 50 items by
default, at most 100. `from` without `to` is open-ended.

`orderHistory` takes a `status` of `"open"`, `"closed"` or one order status.
`openOrders` takes `"open"` (the default), `"NEW"` or `"PARTIALLY_FILLED"`.

## Streams

```ts
import type { Order } from "@satsio/sdk";

const open = new Map<number, Order>();
const s = await c.streamOrders("BTC_USDT"); // every market without a symbol
for await (const e of s) {
  if (e.event === "snapshot") {
    // The open orders now. Replaces everything you have.
    open.clear();
    for (const o of e.data) open.set(o.order_id, o);
  } else if (e.data.status === "FILLED" || e.data.status === "CANCELED") {
    open.delete(e.data.order_id);
  } else {
    open.set(e.data.order_id, e.data);
  }
}
// The loop ended without an error: the server ended the stream. Reconnect.
```

`streamOrders` and `streamBalances` send a `snapshot` first, whose `data` is a
list, then an `update` for each change, whose `data` is one whole item. A
change made while you connect can be in the snapshot and come again as an
update, so replace items by key as above.

`streamBalances` works the same way, with one `SpotBalance` per asset. It also
sends an update when placing or closing an order moves funds between
`available` and `frozen`.

Leaving the loop (`break`, `return` or an error) closes the stream.
`s.close()` from elsewhere ends the loop without an error.

The server ends a stream when your loop falls behind, within 30 s of the key
being deleted or losing `read`, and when it restarts. The SDK does not
reconnect for you. After you reconnect, the new snapshot replaces the old
state, so there is no need to read the REST API again.

Each server allows 20 order and balance streams per user, over all keys, and
100 order book streams per IP. Opening more gives a 429 (`isRateLimited`).

The server sends a keepalive every 30 s. If no data comes for
`idleTimeoutMs` (default 90000), the loop throws, so a dead connection does
not hang forever: `c.streamOrders("BTC_USDT", { idleTimeoutMs: 60_000 })`.

### Order book

`streamDepth` streams a market's order book and needs no key. Each event is
the whole top of the book, up to `limit` levels per side (5, 10, 20, 50, 100
or 500). So replace your copy with each event; there is nothing to merge.
The first event is the current book, so a reconnect needs no extra resync.

```ts
for await (const book of await c.streamDepth("BTC_USDT", 20)) {
  // asks lowest first, bids highest first
  if (book.bids.length && book.asks.length) console.log(`bid ${book.bids[0].price} ask ${book.asks[0].price}`);
}
```

Events come at most about every 100 ms. Compare `sequence` only within one
connection: it can be lower after a reconnect.

## Values that may be missing

Some fields are `null` when there is no value. For example, a market's
`last_price` is `null` until the market has traded.

## Development

```bash
npm install
npm test          # node --test, runs the .ts files directly
npm run typecheck
npm run build     # writes dist/
```

The tests run against local fake servers that check signatures the way the
API does.

To release a new version, see [RELEASING.md](RELEASING.md).
