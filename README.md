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
| `read` | `balances`, `fees`, `rateLimits`, `order`, `openOrders`, `orderHistory`, `myTrades`, deposit and withdrawal history, `estimateWithdraw`, `streamOrders`, `streamBalances` |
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

`order` finds an open order by its ID. A filled or cancelled order may give a
404, so look those up with `orderHistory`. `balance` gives an `APIError` for
an asset the account does not hold; `balances` lists every asset it holds. Times you pass, such as `from` and `to` in
filters, are a `Date` or Unix seconds.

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
`apiMessage` and the `requestId`.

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
  timeout, resend with the **same** ID. If the first request went through,
  the second is refused (`isDuplicateWithdraw`), so it never pays out twice.
- **Fee changes:** if the fee changed since `estimateWithdraw`, the server
  refuses with `ErrorCode.WITHDRAW_FEE_CHANGED`, and `err.details` holds the
  new fee. Estimate again, then retry with a **new** `client_withdraw_id`. The
  server has already used up the old one, so the old ID would get a 409.

## Withdrawals

`estimateWithdraw` and `withdraw` take the asset's UUID, not its ticker. Get
it from `balances`:

```ts
const usdt = (await c.balances()).find((b) => b.asset === "USDT")!;
const est = await c.estimateWithdraw({ asset_id: usdt.asset_id, network: "TRON", amount });
const res = await c.withdraw({
  asset_id: usdt.asset_id, network: "TRON", to_address: to, amount,
  expected_fee: est.fee, client_withdraw_id: "payout-2026-11-16-001",
});
```

## Lists

`openOrders`, `orderHistory`, `myTrades`, `depositHistory` and
`withdrawHistory` return a `Page<T>` with `items`, `page`, `limit`,
`total_count` and `total_pages`. Pages start at 1. A page holds at most 100
items.

## Streams

```ts
const s = await c.streamOrders("BTC_USDT"); // or c.streamBalances()
for await (const o of s) {
  console.log(`order ${o.order_id} is ${o.status}`);
}
// The loop ended without an error: the server ended the stream. Reconnect.
```

`streamBalances` sends an event when a trade, deposit or withdrawal changes a
balance. Placing or cancelling an order sends none, though it moves funds
between `available` and `frozen`: read `balances` for that.

In `streamOrders` events, `total` is the quote amount filled so far. In REST
replies it is the order's value: price × amount, or for a market order what
it has spent.

Leaving the loop (`break`, `return` or an error) closes the stream.
`s.close()` from elsewhere ends the loop without an error.

The server ends a stream within 30 s of its key being changed or deleted, and
when it restarts. The SDK does not reconnect for you. After you reconnect,
read the REST API for anything you missed.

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

Updates come at most about every 100 ms. Unlike `depth`, the stream's
`OrderBook` has no `sequence`.

## Values that may be missing

Some money fields are `""` or `null` when there is no value yet. For example,
a market's `last_price` is empty until the market has traded. Both are
falsy, so check with `if (m.last_price)`.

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
