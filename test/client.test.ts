// Fake servers check signatures the way backend middleware/apikey.go does.
// Reply bodies copy the backend's handlers, as in sdk-go's tests.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { APIError, Client, ErrorCode, isDuplicateWithdraw, isRateLimited, SatsioError, sign } from "../src/index.ts";

const KEY = "test-key";
const SECRET = "test-secret";
const P = "/api/v1/ext";

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
const servers: ReturnType<typeof createServer>[] = [];
after(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));

/** Start a server and return its API root. */
async function serve(h: Handler): Promise<string> {
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => h(req, body, res));
  });
  servers.push(srv);
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1`;
}

async function client(h: Handler, opts = {}): Promise<Client> {
  return new Client(await serve(h), { apiKey: KEY, apiSecret: SECRET, ...opts });
}

/** HMAC over X-TIMESTAMP + method + original URL + body. */
function verify(req: IncomingMessage, body: string): boolean {
  const want = createHmac("sha256", SECRET)
    .update(String(req.headers["x-timestamp"]) + req.method + req.url + body)
    .digest("hex");
  return req.headers["x-api-key"] === KEY && req.headers["x-signature"] === want;
}

type Call = { method: string; uri: string; body: string };

/** Replies routes["METHOD uri"]; checks signatures when signed, and that public calls are unsigned otherwise. */
function route(routes: Record<string, string>, signed: boolean, calls?: Call[]): Handler {
  return (req, body, res) => {
    if (signed) assert.ok(verify(req, body), `bad signature on ${req.method} ${req.url}`);
    else assert.equal(req.headers["x-signature"], undefined, `public call ${req.url} was signed`);
    calls?.push({ method: req.method!, uri: req.url!, body });
    const reply = routes[`${req.method} ${req.url}`];
    if (reply === undefined) {
      res.writeHead(404).end();
      assert.fail(`unexpected request ${req.method} ${req.url}`);
    }
    res.end(reply);
  };
}

function reply(status: number, body: string, headers: Record<string, string> = {}): Handler {
  return (_req, _body, res) => res.writeHead(status, headers).end(body);
}

// Vectors made with: printf '%s' "$msg" | openssl dgst -sha256 -hmac test-secret
test("sign", () => {
  assert.equal(
    sign(SECRET, "1700000000000", "GET", "/api/v1/ext/orders/open?symbol=BTC_USDT"),
    "85d0d11319804b669e4616bc1ae1df1c4ef17332c8c5f91ad80807d16d1e84dd",
  );
  assert.equal(
    sign(SECRET, "1700000000000", "POST", "/api/v1/ext/orders", '{"amount":"1"}'),
    "9c6a349c71a8cc548a454faa1ed59259c75319ae321b9911ea7ce1a88b94779a",
  );
});

test("signed request passes the server check, with escaped query and extra headers", async () => {
  let seen: IncomingMessage | undefined;
  const c = await client(
    (req, body, res) => {
      assert.ok(verify(req, body));
      seen = req;
      res.end('{"orders_cancelled":2}');
    },
    { recvWindowMs: 10_000, headers: { "X-Extra": "yes", "x-api-key": "cannot-replace" } },
  );
  // A symbol that needs escaping, so the signed URI must match the sent one.
  assert.equal(await c.cancelOpenOrders("a b&c"), 2);
  assert.equal(seen!.url, `${P}/orders/open?symbol=a+b%26c`);
  assert.equal(seen!.headers["x-recv-window"], "10000");
  assert.equal(seen!.headers["x-extra"], "yes");
});

test("constructor checks its options", () => {
  assert.throws(() => new Client("ftp://x"), SatsioError);
  assert.throws(() => new Client("not a url"), SatsioError);
  assert.throws(() => new Client("http://x", { apiKey: "k" }), /must both be set/);
  assert.throws(() => new Client("http://x", { recvWindowMs: 60_001 }), /recvWindowMs/);
  for (const timeoutMs of [0, -1, NaN]) assert.throws(() => new Client("http://x", { timeoutMs }), /timeoutMs/);
});

test("a signed request is not followed to another URL", async () => {
  const c = await client((_req, _body, res) => res.writeHead(302, { Location: "http://127.0.0.1:1/elsewhere" }).end());
  await assert.rejects(c.balances(), (e) => (assert.ok(e instanceof SatsioError), assert.match(e.message, /redirect/), true));
});

test("signed call without a key fails before sending", async () => {
  const c = new Client(await serve(() => assert.fail("request sent")));
  await assert.rejects(c.balances(), /needs an API key/);
});

test("API errors", async () => {
  const cases: [Handler, (e: APIError) => void][] = [
    [
      reply(401, '{"error_code":3202,"message":"bad signature","request_id":"r1"}'),
      (e) => {
        assert.equal(e.status, 401);
        assert.equal(e.code, ErrorCode.SIGNATURE_INVALID);
        assert.equal(e.apiMessage, "bad signature");
        assert.equal(e.message, "satsio: http 401 code 3202: bad signature (request_id r1)");
      },
    ],
    [reply(409, '{"error_code":5006,"message":"dup"}'), (e) => assert.ok(isDuplicateWithdraw(e))],
    [
      reply(429, '{"error_code":1001,"message":"slow down"}', { "Retry-After": "7" }),
      (e) => {
        assert.ok(isRateLimited(e));
        assert.equal(e.retryAfterMs, 7000);
      },
    ],
    [reply(502, "Bad Gateway"), (e) => assert.equal(e.apiMessage, "Bad Gateway")],
  ];
  for (const [h, check] of cases) {
    const c = await client(h);
    await assert.rejects(c.balances(), (e) => (assert.ok(e instanceof APIError), check(e), true));
  }
});

test("an HTML page is named as such", async () => {
  const c = await client(reply(200, "<html>Sign in</html>", { "Content-Type": "text/html" }));
  await assert.rejects(c.markets(), /got an HTML page, not JSON \(HTTP 200 from 127\.0\.0\.1:\d+\); check the base URL/);
});

test("syncTime corrects later timestamps", async () => {
  const skew = 3_600_000;
  let ts = 0;
  const c = await client((req, _body, res) => {
    if (req.url === `${P}/time`) return res.end(`{"server_time":${Date.now() + skew}}`);
    ts = Number(req.headers["x-timestamp"]);
    res.end("[]");
  });
  await c.syncTime();
  await c.rateLimits();
  assert.ok(Math.abs(ts - (Date.now() + skew)) < 1000, `timestamp off by ${ts - Date.now() - skew} ms`);
});

test("market data", async () => {
  const c = await client(
    route(
      {
        [`GET ${P}/time`]: '{"server_time":1793750400123}',
        [`GET ${P}/markets`]: `[{"symbol":"BTC_USDT","base":"BTC","quote":"USDT","amount_precision":6,
          "price_precision":2,"fee_precision":8,"min_amount":"0.0001","min_total":"5","max_amount":"0",
          "max_market_amount":"10","is_active":true,"last_price":"","change_24h":"","base_volume_24h":"",
          "quote_volume_24h":""}]`,
        [`GET ${P}/markets/BTC_USDT`]: '{"symbol":"BTC_USDT","min_total":"5","last_price":65000.123456789012345,"is_active":false}',
        [`GET ${P}/ticker?symbol=BTC_USDT`]: '{"data":{"symbol":"BTC_USDT","last_price":"65000","last_side":"buy","high_24h":"","bid_count":3}}',
        [`GET ${P}/ticker`]: '{"data":{"ETH_USDT":{"symbol":"ETH_USDT","last_price":"3000"}}}',
        [`GET ${P}/depth?limit=2&symbol=BTC_USDT`]: `{"message_type":"snapshot","symbol":"BTC_USDT","sequence":42,
          "asks":[{"price":"101","amount":"1.5"}],"bids":[{"price":"99","amount":"2"},{"price":"98","amount":"3"}]}`,
        [`GET ${P}/trades/recent/BTC_USDT`]: `{"data":[{"price":"100","amount":"0.5","quote_amount":"50",
          "symbol":"BTC_USDT","side":"SELL","timestamp":1793750400123456}]}`,
        [`GET ${P}/klines?countback=2&from=1793750400&resolution=60&symbol=BTC_USDT&to=1793757600`]: `{"s":"ok",
          "t":[1793750400,1793754000],"o":["1","2"],"h":["3","4"],"l":["0.5","1.5"],"c":["2","3"],"v":["10","0"]}`,
        [`GET ${P}/klines?from=1&resolution=1D&symbol=ETH_USDT&to=2`]: '{"s":"no_data"}',
      },
      false,
    ),
  );

  assert.equal((await c.serverTime()).getTime(), 1793750400123);

  const [m] = await c.markets();
  assert.equal(m.min_amount, "0.0001");
  assert.equal(m.max_market_amount, "10");
  assert.equal(m.is_active, true);
  assert.ok(!m.last_price);

  // Money sent as a JSON number keeps its exact digits.
  assert.equal((await c.market("BTC_USDT")).last_price, "65000.123456789012345");

  const tk = await c.ticker("BTC_USDT");
  assert.equal(tk.last_side, "BUY"); // upper-cased
  assert.equal(tk.last_price, "65000");
  assert.ok(!tk.high_24h);
  assert.equal(tk.bid_count, 3);

  assert.equal((await c.tickers()).ETH_USDT.last_price, "3000");

  const ob = await c.depth("BTC_USDT", 2);
  assert.equal(ob.sequence, 42);
  assert.equal(ob.bids[1].amount, "3");

  const [tr] = await c.recentTrades("BTC_USDT");
  assert.equal(tr.side, "SELL");
  assert.equal(tr.timestamp, 1793750400123456);

  const kl = await c.klines({
    symbol: "BTC_USDT",
    resolution: "60",
    from: new Date(1793750400_000),
    to: 1793757600,
    countback: 2,
  });
  assert.deepEqual(kl[0], { time: new Date(1793750400_000), open: "1", high: "3", low: "0.5", close: "2", volume: "10" });
  assert.equal(kl[1].time.getTime(), 1793754000_000);

  assert.deepEqual(await c.klines({ symbol: "ETH_USDT", resolution: "1D", from: 1, to: 2 }), []);
});

test("klines error body", async () => {
  const c = await client(reply(400, '{"s":"error","errmsg":"invalid symbol"}'));
  await assert.rejects(c.klines({ symbol: "NOPE", resolution: "1", from: 1, to: 2 }), (e) => {
    assert.ok(e instanceof APIError);
    assert.equal(e.status, 400);
    assert.equal(e.apiMessage, "invalid symbol");
    return true;
  });
});

test("inputs are checked before sending", async () => {
  const c = await client(() => assert.fail("request sent"));
  const noSymbol = /symbol is required/;
  await assert.rejects(c.market(""), noSymbol);
  await assert.rejects(c.ticker(""), noSymbol);
  await assert.rejects(c.depth(""), noSymbol);
  await assert.rejects(c.recentTrades(""), noSymbol);
  await assert.rejects(c.klines({ symbol: "", resolution: "1", from: 1, to: 2 }), noSymbol);
  await assert.rejects(c.placeOrder({ symbol: "", side: "BUY", type: "LIMIT", amount: "1" }), noSymbol);
  await assert.rejects(c.cancelOrder("", 1), noSymbol);
  await assert.rejects(c.cancelOrder("BTC_USDT", 0), /order ID/);
  await assert.rejects(c.cancelOpenOrders(""), noSymbol);
  await assert.rejects(c.order("BTC_USDT", 0), /order ID/);
  await assert.rejects(c.streamOrders(""), noSymbol);
  await assert.rejects(c.streamDepth(""), noSymbol);
  await assert.rejects(c.balance(""), /asset is required/);
  await assert.rejects(c.depositAddress(""), /network is required/);
  for (const id of ["", "x".repeat(65)]) {
    await assert.rejects(
      c.withdraw({ asset_id: "a", network: "TRON", to_address: "T", amount: "1", expected_fee: "1", client_withdraw_id: id }),
      /client_withdraw_id/,
    );
  }
  // A float is refused: 0.1 as a float is not exactly 0.1.
  // @ts-expect-error the type refuses it too
  await assert.rejects(c.placeOrder({ symbol: "X", side: "BUY", type: "LIMIT", amount: 0.1 }), /not number/);
  await assert.rejects(c.placeOrder({ symbol: "X", side: "BUY", type: "LIMIT", amount: "1e-8" }), /bad number/);
});

test("account", async () => {
  const c = await client(
    route(
      {
        [`GET ${P}/account/balances`]: `{"success":true,"data":[{"asset_id":"0190-uuid","asset":"BTC","balance_precision":8,
          "funding_wallet":{"balance":"1.5"},"spot_wallet":{"available":"0.4","frozen":"0.1","total":"0.5"}}]}`,
        [`GET ${P}/account/balances/BTC`]: '{"success":true,"data":{"asset_id":"0190-uuid","funding_wallet":{"balance":"0"},"spot_wallet":{"available":"2","frozen":"0","total":"2"}}}',
        [`GET ${P}/account/fees?symbol=BTC_USDT`]: '[{"symbol":"BTC_USDT","maker_fee":"-0.0001","taker_fee":"0.00099"}]',
        [`GET ${P}/account/fees`]: "[]",
        [`GET ${P}/account/rate-limit`]: '[{"name":"requests","limit":1200,"window_seconds":60,"used":3}]',
      },
      true,
    ),
  );
  const [b] = await c.balances();
  assert.equal(b.asset, "BTC");
  assert.equal(b.funding_wallet.balance, "1.5");
  assert.equal(b.spot_wallet.frozen, "0.1");
  assert.equal((await c.balance("BTC")).spot_wallet.available, "2");
  assert.deepEqual(await c.fees("BTC_USDT"), [{ symbol: "BTC_USDT", maker_fee: "-0.0001", taker_fee: "0.00099" }]);
  assert.deepEqual(await c.fees(), []);
  assert.deepEqual(await c.rateLimits(), [{ name: "requests", limit: 1200, window_seconds: 60, used: 3 }]);
});

test("placeOrder body", async () => {
  const calls: Call[] = [];
  const order = `{"order_id":77,"type":"LIMIT","status":"NEW","symbol":"BTC_USDT","side":"BUY","amount":"0.1",
    "filled_amount":"0","price":"100","total":"10","post_only":true,"created_at":"2026-11-16T10:00:00Z"}`;
  const c = await client(route({ [`POST ${P}/orders`]: order }, true, calls));
  const decimalLike = { toFixed: () => "0100.000" }; // as decimal.js, big.js and bignumber.js have

  const o = await c.placeOrder({ symbol: "BTC_USDT", side: "BUY", type: "LIMIT", amount: "0.10", price: decimalLike, post_only: true });
  assert.equal(o.order_id, 77);
  assert.equal(o.status, "NEW");
  assert.equal(o.post_only, true);
  await c.placeOrder({ symbol: "BTC_USDT", side: "SELL", type: "MARKET", amount: 5n, price: "0", by_total: true });

  assert.deepEqual(
    calls.map((x) => x.body),
    [
      '{"symbol":"BTC_USDT","side":"BUY","type":"LIMIT","amount":"0.1","price":"100","post_only":true}',
      '{"symbol":"BTC_USDT","side":"SELL","type":"MARKET","amount":"5","by_total":true}', // no price
    ],
  );
});

test("order calls", async () => {
  const order = `{"order_id":9,"symbol":"BTC_USDT","side":"sell","type":"MARKET","status":"FILLED","price":null,
    "amount":"1","filled_amount":"1","total":"100","created_at":"2026-11-16T10:00:00Z"}`;
  const page = (items: string, n: number) =>
    `{"data":[${items}],"pagination":{"total_count":41,"page":${n},"limit":20,"total_pages":3}}`;
  const c = await client(
    route(
      {
        [`DELETE ${P}/orders/9?symbol=BTC_USDT`]: '{"order_id":9,"status":"PENDING_CANCEL","symbol":"BTC_USDT","side":"BUY","amount":"1","filled_amount":"0","price":"1","total":"1"}',
        [`DELETE ${P}/orders/open?symbol=BTC_USDT`]: '{"orders_cancelled":3}',
        [`DELETE ${P}/orders/all`]: '{"orders_cancelled":5}',
        [`GET ${P}/orders/9?symbol=BTC_USDT`]: order,
        [`GET ${P}/orders/open?limit=20&page=2&side=BUY&symbol=BTC_USDT`]: page(order, 2),
        [`GET ${P}/orders/history?from=1793750400&page=2&status=FILLED&to=1793836800&type=MARKET`]: page(order, 2),
        [`GET ${P}/orders/history`]: page("", 1),
        [`GET ${P}/trades/my?from=2026-11-16T00%3A00%3A00Z&order_id=9&page=3`]: page(
          '{"trade_id":1,"order_id":9,"symbol":"BTC_USDT","side":"BUY","price":"100","filled_amount":"1","total":"100","fee":"0.1","total_after_fee":"100.1","created_at":"2026-11-16T10:00:00Z"}',
          3,
        ),
      },
      true,
    ),
  );

  const cancelled = await c.cancelOrder("BTC_USDT", 9);
  assert.equal(cancelled.status, "PENDING_CANCEL");
  assert.equal(cancelled.created_at, undefined);
  assert.equal(await c.cancelOpenOrders("BTC_USDT"), 3);
  assert.equal(await c.cancelAllOrders(), 5);

  const o = await c.order("BTC_USDT", 9);
  assert.equal(o.side, "SELL");
  assert.equal(o.price, null);
  assert.equal(o.type, "MARKET");

  const op = await c.openOrders({ symbol: "BTC_USDT", side: "BUY", page: 2, limit: 20 });
  assert.equal(op.items.length, 1);
  assert.deepEqual({ ...op, items: [] }, { items: [], page: 2, limit: 20, total_count: 41, total_pages: 3 });

  const from = new Date(1793750400_000);
  const hp = await c.orderHistory({ type: "MARKET", status: "FILLED", from, to: new Date(from.getTime() + 86_400_000), page: 2 });
  assert.equal(hp.page, 2);
  assert.equal((await c.orderHistory({ page: 1 })).items.length, 0);

  const tp = await c.myTrades({ order_id: 9, from: new Date("2026-11-16T00:00:00Z"), page: 3 });
  assert.equal(tp.items[0].total_after_fee, "100.1");
  assert.equal(tp.page, 3);
});

test("wallet", async () => {
  const calls: Call[] = [];
  const pg = '"pagination":{"total_count":1,"page":2,"limit":5,"total_pages":1}';
  const c = await client(
    route(
      {
        [`GET ${P}/deposit/address/TRON`]: '{"address":"T123","network":"TRON"}',
        [`GET ${P}/deposit/history?asset=USDT&from=2026-11-01T00%3A00%3A00Z&limit=5&page=2`]: `{"data":[{"id":"d1","asset":"USDT",
          "network":"TRON","block_number":null,"from_address":"Tx","to_address":"T123","tx_hash":"h","status":"CONFIRMED",
          "amount":"25.5","created_at":"2026-11-02T00:00:00.000Z","explorer_url":null}],${pg}}`,
        [`GET ${P}/withdraw/history?network=TRON&status=PENDING`]: `{"data":[{"id":"w1","asset":"USDT","network":"TRON",
          "to_address":"Tdst","amount":"10","fee":"1","net_amount":"9","tx_hash":null,"status":"PENDING","memo":null,
          "error":null,"created_at":"2026-11-02T00:00:00.000Z","explorer_url":null}],${pg}}`,
        [`POST ${P}/withdraw/estimate`]: '{"asset":"USDT","network":"TRON","amount":"10","fee":"1","net_amount":"9"}',
        [`POST ${P}/withdraw`]: '{"trackId":"w1","status":"pending"}',
      },
      true,
      calls,
    ),
  );

  assert.deepEqual(await c.depositAddress("TRON"), { address: "T123", network: "TRON" });
  const dp = await c.depositHistory({ asset: "USDT", from: new Date("2026-11-01T00:00:00Z"), page: 2, limit: 5 });
  assert.equal(dp.items[0].amount, "25.5");
  assert.equal(dp.items[0].block_number, null);
  assert.equal(dp.page, 2);
  const wp = await c.withdrawHistory({ network: "TRON", status: "PENDING" });
  assert.equal(wp.items[0].net_amount, "9");
  assert.equal(wp.items[0].tx_hash, null);

  const est = await c.estimateWithdraw({ asset_id: "a-uuid", network: "TRON", amount: "10" });
  assert.equal(est.fee, "1");
  const res = await c.withdraw({
    asset_id: "a-uuid",
    network: "TRON",
    to_address: "Tdst",
    amount: "10",
    expected_fee: est.fee,
    client_withdraw_id: "bot-1",
  });
  assert.deepEqual(res, { trackId: "w1", status: "pending" });

  const bodies = Object.fromEntries(calls.map((x) => [x.uri, x.body]));
  assert.equal(bodies[`${P}/withdraw/estimate`], '{"asset_id":"a-uuid","network":"TRON","amount":"10"}');
  assert.equal(
    bodies[`${P}/withdraw`],
    '{"asset_id":"a-uuid","network":"TRON","to_address":"Tdst","amount":"10","expected_fee":"1","client_withdraw_id":"bot-1"}',
  );
});

test("withdraw fee changed carries details", async () => {
  const c = await client(
    reply(409, '{"error_code":6103,"message":"Withdrawal fee changed, please re-estimate","details":{"expected_fee":"1","current_fee":"1.2"}}'),
  );
  const r = { asset_id: "a", network: "TRON", to_address: "T", amount: "1", expected_fee: "1", client_withdraw_id: "x" };
  await assert.rejects(c.withdraw(r), (e) => {
    assert.ok(e instanceof APIError);
    assert.equal(e.code, ErrorCode.WITHDRAW_FEE_CHANGED);
    assert.equal(isDuplicateWithdraw(e), false);
    assert.deepEqual(e.details, { expected_fee: "1", current_fee: "1.2" });
    return true;
  });
});

// Events copy what backend services/engine/handlers.go publishes, framed the
// way delivery/sse/manager.go writes them.
test("streamOrders", async () => {
  const c = await client((req, body, res) => {
    assert.ok(verify(req, body));
    assert.equal(req.url, `${P}/stream/orders?symbol=BTC_USDT`);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      ": connected\n\n" +
        'data: {"type":"order_update","order":{"order_id":7,"symbol":"BTC_USDT","side":"BUY","status":"NEW",' +
        '"amount":"1","filled_amount":"0","price":"100","total":"0","type":"LIMIT"}}\r\n\r\n' +
        ": keepalive\n\n" +
        'data: {"type":"something_new","other":{}}\n\n' + // unknown events are skipped
        'data: {"type":"order_update","order":{"order_id":7,"symbol":"BTC_USDT","side":"BUY","status":"FILLED",' +
        '"amount":"1","filled_amount":"1","price":"100","total":"100"}}\n\n',
    );
  });
  const got = [];
  for await (const o of await c.streamOrders("BTC_USDT")) got.push(o); // ends without error when the server ends it
  assert.equal(got.length, 2);
  assert.equal(got[0].type, "LIMIT");
  assert.equal(got[1].status, "FILLED");
  assert.equal(got[1].total, "100");
  assert.equal(got[1].type, undefined);
});

test("streamBalances, and close() ends the loop without an error", async () => {
  const c = await client((_req, _body, res) => {
    res.write(': connected\n\ndata: {"type":"balance_update","balance":{"asset":"USDT","available":"90","frozen":"10","total":"100"}}\n\n');
    // stay open like a real stream
  });
  const s = await c.streamBalances();
  const got = [];
  for await (const b of s) {
    got.push(b);
    setTimeout(() => s.close(), 20);
  }
  assert.deepEqual(got, [{ asset: "USDT", available: "90", frozen: "10", total: "100" }]);
});

test("a silent stream fails after idleTimeoutMs", async () => {
  const c = await client((_req, _body, res) => res.write(": connected\n\n"));
  const s = await c.streamBalances({ idleTimeoutMs: 50 });
  await assert.rejects(async () => {
    for await (const _ of s);
  }, /no data for 50 ms/);
});

test("a stream line with no end fails instead of filling memory", async () => {
  const c = await client((_req, _body, res) => res.write("x".repeat(2 << 20)));
  await assert.rejects(async () => {
    for await (const _ of await c.streamBalances());
  }, /line longer than 1 MB/);
});

test("a stream that does not open in time names the cause once", async () => {
  const c = await client(() => {}, { timeoutMs: 50 }); // never answers
  await assert.rejects(c.streamBalances({ idleTimeoutMs: -1 }), /idleTimeoutMs/);
  await assert.rejects(c.streamBalances(), (e) => {
    assert.equal((e as Error).message, "satsio: open stream: no reply in 50 ms");
    return true;
  });
});

test("stream open errors", async () => {
  const c = await client(reply(400, '{"error_code":1505,"message":"unknown market"}'));
  await assert.rejects(c.streamOrders("NOPE_USDT"), (e) => e instanceof APIError && e.code === ErrorCode.STREAM_SYMBOL_INVALID);
  const h = await client(reply(200, "<html>Sign in</html>", { "Content-Type": "text/html; charset=utf-8" }));
  await assert.rejects(h.streamDepth("BTC_USDT"), /got an HTML page/);
});

// The snapshot on connect, then whole books as the server publishes them.
test("streamDepth needs no key", async () => {
  const url = await serve((req, _body, res) => {
    assert.equal(req.url, `${P}/stream/depth?limit=5&symbol=BTC_USDT`);
    assert.equal(req.headers["x-signature"], undefined);
    res.end(
      ': connected\n\ndata: {"symbol":"BTC_USDT","asks":[{"price":"101","amount":"1"}],"bids":[{"price":"99","amount":"2"}]}\n\n' +
        ': keepalive\n\ndata: {"symbol":"BTC_USDT","asks":[],"bids":[{"price":"99.5","amount":"0.5"},{"price":"99","amount":"2"}]}\n\n',
    );
  });
  const books = [];
  for await (const b of await new Client(url).streamDepth("BTC_USDT", 5)) books.push(b);
  assert.equal(books.length, 2);
  assert.equal(books[0].asks[0].price, "101");
  assert.equal(books[1].asks.length, 0);
  assert.equal(books[1].bids[0].price, "99.5");
});
