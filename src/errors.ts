/** Known error_code values. */
export const ErrorCode = {
  API_KEY_INVALID: 3201, // key missing, unknown or deleted
  SIGNATURE_INVALID: 3202,
  TIMESTAMP_INVALID: 3203, // X-TIMESTAMP missing or outside the recv window
  IP_NOT_ALLOWED: 3204,
  PERMISSION_DENIED: 3205,
  RATE_LIMITED: 1003, // or too many open streams; wait retryAfterMs
  PARAM_INVALID: 1505, // a parameter or the body is missing or not valid
  ORDER_NOT_FOUND: 2002, // no such order on this account
  ROUTE_NOT_FOUND: 2008,
  MARKET_NOT_FOUND: 2212, // symbol is not a listed market; streamOrders gives PARAM_INVALID instead
  RATE_LIMIT_UNAVAILABLE: 3106, // the server could not check the rate limit; try again later
  WITHDRAW_DAILY_LIMIT: 5001,
  WITHDRAW_CHECK_UNAVAILABLE: 5002, // the server could not check the daily limit; try again, the ID is unused
  DUPLICATE_WITHDRAW_ID: 5006, // client_withdraw_id used in the last 24 hours
  WITHDRAW_FEE_CHANGED: 6103, // expected_fee is stale; estimate again and use a new client_withdraw_id
} as const;

/** Any error the SDK throws: bad input, network failure, or a reply it cannot read. */
export class SatsioError extends Error {
  override name = "SatsioError";
}

/** A non-2xx response from the API. message has all of it; the fields hold the parts. */
export class APIError extends SatsioError {
  override name = "APIError";
  /** error_code from the body; 0 if the body had none. */
  readonly code: number;
  /** The server's own message. */
  readonly apiMessage: string;
  readonly requestId: string;
  /** From the Retry-After header, in milliseconds; 0 if none. */
  readonly retryAfterMs: number;
  /** Extra JSON some errors carry, e.g. WITHDRAW_FEE_CHANGED sends {expected_fee, current_fee}. */
  readonly details: unknown;
  readonly status: number;

  constructor(status: number, body: string, headers: Headers) {
    let p: Record<string, unknown> = {};
    try {
      const v = JSON.parse(body);
      if (v && typeof v === "object") p = v;
    } catch {}
    const code = Number(p.error_code) || 0;
    let msg = String(p.message || "");
    if (!msg && !code) msg = body.trim(); // not our JSON, e.g. a gateway error page
    const requestId = typeof p.request_id === "string" ? p.request_id : "";
    let s = `satsio: http ${status}`;
    if (code) s += ` code ${code}`;
    if (msg) s += `: ${msg}`;
    if (requestId) s += ` (request_id ${requestId})`;
    super(s);
    this.status = status;
    this.code = code;
    this.apiMessage = msg;
    this.requestId = requestId;
    this.details = p.details;
    const ra = Number(headers.get("Retry-After") ?? "x");
    this.retryAfterMs = Number.isInteger(ra) && ra >= 0 ? ra * 1000 : 0;
  }
}

/** Whether err is a 429: a rate limit, or too many open streams. Wait err.retryAfterMs before retrying. */
export function isRateLimited(err: unknown): err is APIError {
  return err instanceof APIError && err.status === 429;
}

/**
 * Whether a withdrawal was refused because its client_withdraw_id was used in
 * the last 24 hours. The earlier request may still have been refused or have
 * failed: check withdrawHistory().
 */
export function isDuplicateWithdraw(err: unknown): err is APIError {
  return err instanceof APIError && err.code === ErrorCode.DUPLICATE_WITHDRAW_ID;
}
