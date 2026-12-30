// Resend provider adapter: injectable sender/status-reader interfaces around
// the @convex-dev/resend component contract, normalized send result and
// provider status shapes, timeouts, and permanent/transient error classes.
// Notify domain handlers remain responsible for persistence/audit/queueing.
import { isRecord } from "../../../shared/primitives";
import {
  classifyProviderError,
  isTransientHttpStatus,
  PermanentProviderError,
  ProviderError,
  safeErrorMessage,
  statusCodeFromUnknown,
  TransientProviderError,
} from "./errors";
import { resolveProviderTimeoutMs, withAbortableTimeout } from "./timeout";

export const DEFAULT_RESEND_TIMEOUT_MS = 10_000;

export const RESEND_EMAIL_STATUSES = [
  "waiting",
  "queued",
  "cancelled",
  "sent",
  "delivery_delayed",
  "delivered",
  "bounced",
  "failed",
] as const;
export type ResendEmailStatus = (typeof RESEND_EMAIL_STATUSES)[number];

const RESEND_EMAIL_STATUS_SET: ReadonlySet<string> = new Set(
  RESEND_EMAIL_STATUSES,
);

function isResendEmailStatus(value: unknown): value is ResendEmailStatus {
  return typeof value === "string" && RESEND_EMAIL_STATUS_SET.has(value);
}

export type NormalizedProviderEmailStatus = ResendEmailStatus | "complained";

/**
 * Provider status precedence aligned with the @convex-dev/resend component
 * (`waiting 0 < queued 1 < sent 2 < delivery_delayed 3 < delivered 4`), plus
 * `complained` after delivery and `bounced`/`failed` as terminal failures.
 * `cancelled` is highest-ranked so it can be recorded from a non-terminal
 * status, and is terminal once stored. Unknown statuses are not ranked and
 * fail closed in `shouldAdvanceProviderStatus`.
 */
export const RESEND_PROVIDER_STATUS_RANK: Readonly<
  Record<NormalizedProviderEmailStatus, number>
> = {
  waiting: 0,
  queued: 1,
  sent: 2,
  delivery_delayed: 3,
  delivered: 4,
  complained: 5,
  bounced: 6,
  failed: 6,
  cancelled: 100,
};

/** Terminal statuses: once stored, later provider statuses are ignored. */
export const RESEND_TERMINAL_PROVIDER_STATUSES = [
  "bounced",
  "failed",
  "cancelled",
] as const;

const RESEND_TERMINAL_PROVIDER_STATUS_SET: ReadonlySet<string> = new Set(
  RESEND_TERMINAL_PROVIDER_STATUSES,
);

function isKnownProviderStatus(
  status: unknown,
): status is NormalizedProviderEmailStatus {
  return (
    typeof status === "string" &&
    Object.hasOwn(RESEND_PROVIDER_STATUS_RANK, status)
  );
}

/**
 * Monotonic reconciliation rule: advance only to a strictly higher-ranked
 * known status. Terminal current statuses never advance (so a cancelled
 * delivery cannot be resurrected by a late delivered event); unknown current
 * or next statuses fail closed (false). `undefined` may enter any known status.
 */
export function shouldAdvanceProviderStatus(
  currentStatus: string | undefined,
  nextStatus: string,
): boolean {
  if (!isKnownProviderStatus(nextStatus)) return false;
  if (currentStatus === undefined) return true;
  if (!isKnownProviderStatus(currentStatus)) return false;
  if (RESEND_TERMINAL_PROVIDER_STATUS_SET.has(currentStatus)) return false;
  return (
    RESEND_PROVIDER_STATUS_RANK[nextStatus] >
    RESEND_PROVIDER_STATUS_RANK[currentStatus]
  );
}

export interface ResendEmailMessage {
  from: string;
  to: string;
  subject: string;
  html?: string;
  text?: string;
  idempotencyKey?: string;
}

export interface ResendSendResult {
  id: string;
}

export interface ResendSender {
  /**
   * Optional signal is cooperative: injectable senders/HTTP clients may honor
   * it; the Convex component adapter cannot abort an already-started component
   * RPC (there is no AbortSignal parameter on the component API).
   */
  sendEmail(
    message: ResendEmailMessage,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface ResendStatusReader {
  /** Cooperative abort signal (see ResendSender.sendEmail). */
  status(emailId: string, options?: { signal?: AbortSignal }): Promise<unknown>;
}

export interface ResendComponentLike<Ctx> {
  sendEmail(ctx: Ctx, options: ResendEmailMessage): Promise<unknown>;
  status?(ctx: Ctx, emailId: string): Promise<unknown>;
}

export interface ResendComponentAdapter {
  sender: ResendSender;
  statusReader: ResendStatusReader;
}

/** Adapt a Resend component client + fixed ctx into injectable interfaces. */
export function createResendComponentAdapter<Ctx>(
  client: ResendComponentLike<Ctx>,
  ctx: Ctx,
): ResendComponentAdapter {
  // The @convex-dev/resend component's sendEmail/status signatures do not
  // accept an AbortSignal, so this production adapter cannot cancel an
  // already-started component RPC. The optional signal remains cooperative for
  // injectable/HTTP senders; withAbortableTimeout still stops waiting and
  // aborts shared child requests on settlement.
  return {
    sender: {
      sendEmail: (message) => client.sendEmail(ctx, message),
    },
    statusReader: {
      status: async (emailId) => {
        if (typeof client.status !== "function") {
          throw new PermanentProviderError(
            "Resend component does not expose status()",
            { provider: "resend" },
          );
        }
        return await client.status(ctx, emailId);
      },
    },
  };
}

export interface ResendAdapterOptions {
  timeoutMs?: number;
  /**
   * Cooperative outer abort signal: stops waiting for the single provider
   * attempt and aborts abortable child work; the Convex component adapter may
   * not be able to interrupt an already-started component RPC.
   */
  signal?: AbortSignal;
}

export const RESEND_PERMANENT_MESSAGE_PATTERNS = [
  /api key is not set/i,
  /test mode is enabled/i,
  /must be provided/i,
  /not a valid resend test address/i,
  /webhook secret is not set/i,
  /invalid email/i,
  /cannot provide both/i,
  /subject is required(?: when not using a template)?/i,
  /required when not using a template/i,
  /email has already been sent/i,
  /email not found/i,
  /missing .*field/i,
  /invalid [`'"]?(?:from|to|recipient|sender|reply-to|subject|template|domain|address)/i,
  /(?:template|email|domain) .*not found/i,
  /(?:template|email|domain) .*(?:invalid|does not exist)/i,
];

export function classifyResendError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const status = statusCodeFromUnknown(error);
  const message = safeErrorMessage(error);
  if (status !== undefined) {
    if (isTransientHttpStatus(status)) {
      return new TransientProviderError(message, {
        provider: "resend",
        status,
        cause: error,
      });
    }
    return new PermanentProviderError(message, {
      provider: "resend",
      status,
      cause: error,
    });
  }
  if (
    RESEND_PERMANENT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
  ) {
    return new PermanentProviderError(message, {
      provider: "resend",
      cause: error,
    });
  }
  return classifyProviderError("resend", error, {
    fallbackKind: "transient",
  });
}

export function validateResendMessage(message: ResendEmailMessage): void {
  const raw: unknown = message;
  if (!isRecord(raw)) {
    throw new PermanentProviderError("Resend message is malformed", {
      provider: "resend",
    });
  }
  const record = raw;
  if (typeof record.from !== "string" || record.from.length === 0) {
    throw new PermanentProviderError("Resend message requires a from address", {
      provider: "resend",
    });
  }
  if (typeof record.to !== "string" || record.to.length === 0) {
    throw new PermanentProviderError("Resend message requires a to address", {
      provider: "resend",
    });
  }
  if (typeof record.subject !== "string") {
    throw new PermanentProviderError("Resend message requires a subject", {
      provider: "resend",
    });
  }
  if (record.html !== undefined && typeof record.html !== "string") {
    throw new PermanentProviderError("Resend html must be a string", {
      provider: "resend",
    });
  }
  if (record.text !== undefined && typeof record.text !== "string") {
    throw new PermanentProviderError("Resend text must be a string", {
      provider: "resend",
    });
  }
  if (
    record.idempotencyKey !== undefined &&
    typeof record.idempotencyKey !== "string"
  ) {
    throw new PermanentProviderError("Resend idempotencyKey must be a string", {
      provider: "resend",
    });
  }
}

/** Normalize component/SDK send results (string EmailId or {id}) to `{ id }`. */
export function normalizeResendEmailId(result: unknown): string {
  if (typeof result === "string" && result.length > 0) return result;
  if (isRecord(result)) {
    for (const key of ["id", "emailId", "_id"] as const) {
      const value = result[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  throw new PermanentProviderError("Resend returned an invalid email id", {
    provider: "resend",
  });
}

/** Validate that an injectable sender exposes a callable `sendEmail`. */
export function assertResendSender(sender: ResendSender): void {
  const rawSender: unknown = sender;
  if (!isRecord(rawSender) || typeof rawSender.sendEmail !== "function") {
    throw new PermanentProviderError("Resend sender is not configured", {
      provider: "resend",
    });
  }
}

/**
 * Validate and send one message through an injectable sender without timers
 * (`setTimeout` is unavailable in Convex mutations), classifying failures with
 * the provider adapter's permanent/transient rules.
 */
export async function sendResendMessage(
  sender: ResendSender,
  message: ResendEmailMessage,
): Promise<string> {
  assertResendSender(sender);
  validateResendMessage(message);
  try {
    return normalizeResendEmailId(await sender.sendEmail(message));
  } catch (error) {
    throw classifyResendError(error);
  }
}

/** Send via an injectable sender with timeout + error classification. */
export async function sendEmail(
  sender: ResendSender,
  message: ResendEmailMessage,
  options: ResendAdapterOptions = {},
): Promise<ResendSendResult> {
  assertResendSender(sender);
  validateResendMessage(message);
  const timeoutMs = resolveProviderTimeoutMs(
    options.timeoutMs,
    DEFAULT_RESEND_TIMEOUT_MS,
  );
  let rawResult: unknown;
  try {
    rawResult = await withAbortableTimeout({
      provider: "resend",
      timeoutMs,
      message: `Resend sendEmail timed out after ${timeoutMs}ms`,
      ...(options.signal !== undefined ? { outerSignal: options.signal } : {}),
      abortMessage: "Resend sendEmail aborted",
      operation: (signal) => sender.sendEmail(message, { signal }),
    });
  } catch (error) {
    throw classifyResendError(error);
  }
  return { id: normalizeResendEmailId(rawResult) };
}

export interface ProviderEmailStatus {
  emailId: string;
  status: NormalizedProviderEmailStatus;
  errorMessage: string | null;
  bounced: boolean;
  complained: boolean;
  failed: boolean;
  deliveryDelayed: boolean;
  opened: boolean;
  clicked: boolean;
  /** Terminal failure/cancel states that cannot be superseded by later events. */
  terminal: boolean;
}

function readOptionalBoolean(
  record: Record<string, unknown>,
  field: string,
): boolean {
  const value = record[field];
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new PermanentProviderError(
      `Resend status field ${field} must be boolean`,
      { provider: "resend" },
    );
  }
  return value;
}

/** Normalize a component `EmailStatus` (or compatible fake) payload. */
export function normalizeProviderEmailStatus(
  emailId: string,
  raw: unknown,
): ProviderEmailStatus | null {
  if (raw === null) return null;
  if (!isRecord(raw)) {
    throw new PermanentProviderError("Resend status response was malformed", {
      provider: "resend",
    });
  }
  const record = raw;
  const rawStatus = record.status;
  if (!isResendEmailStatus(rawStatus)) {
    throw new PermanentProviderError(
      `Resend returned an unknown provider status: ${String(rawStatus)}`,
      { provider: "resend" },
    );
  }
  const status = rawStatus;
  const errorMessageValue = record.errorMessage;
  let errorMessage: string | null = null;
  if (errorMessageValue !== undefined && errorMessageValue !== null) {
    if (typeof errorMessageValue !== "string") {
      throw new PermanentProviderError(
        "Resend status errorMessage must be a string or null",
        { provider: "resend" },
      );
    }
    errorMessage = errorMessageValue;
  }
  const bounced = readOptionalBoolean(record, "bounced");
  const complained = readOptionalBoolean(record, "complained");
  const failed = readOptionalBoolean(record, "failed");
  const deliveryDelayed = readOptionalBoolean(record, "deliveryDelayed");
  const opened = readOptionalBoolean(record, "opened");
  const clicked = readOptionalBoolean(record, "clicked");

  let normalized: NormalizedProviderEmailStatus = status;
  if (status === "cancelled") {
    // Cancellation is the highest-ranked terminal state (rank 100); stale
    // bounced/failed/complained/deliveryDelayed flags must never override it.
    normalized = "cancelled";
  } else if (status === "failed" || failed) normalized = "failed";
  else if (status === "bounced" || bounced) normalized = "bounced";
  else if (complained) normalized = "complained";
  else if (
    status === "delivery_delayed" ||
    (deliveryDelayed &&
      RESEND_PROVIDER_STATUS_RANK[status] <=
        RESEND_PROVIDER_STATUS_RANK.delivery_delayed)
  ) {
    // A stale deliveryDelayed flag (the component persists it after a delay)
    // must not regress an explicit status at/above delivery_delayed, e.g.
    // delivered + deliveryDelayed:true stays delivered.
    normalized = "delivery_delayed";
  }
  const terminal = RESEND_TERMINAL_PROVIDER_STATUS_SET.has(normalized);
  return {
    emailId,
    status: normalized,
    errorMessage,
    bounced,
    complained,
    failed,
    deliveryDelayed,
    opened,
    clicked,
    terminal,
  };
}

/** Read + normalize provider email status (null when unknown/not found). */
export async function getProviderEmailStatus(
  statusReader: ResendStatusReader,
  emailId: string,
  options: ResendAdapterOptions = {},
): Promise<ProviderEmailStatus | null> {
  if (typeof emailId !== "string" || emailId.length === 0) {
    throw new PermanentProviderError("emailId must be a non-empty string", {
      provider: "resend",
    });
  }
  const rawReader: unknown = statusReader;
  if (!isRecord(rawReader) || typeof rawReader.status !== "function") {
    throw new PermanentProviderError("Resend status reader is not configured", {
      provider: "resend",
    });
  }
  const timeoutMs = resolveProviderTimeoutMs(
    options.timeoutMs,
    DEFAULT_RESEND_TIMEOUT_MS,
  );
  let raw: unknown;
  try {
    raw = await withAbortableTimeout({
      provider: "resend",
      timeoutMs,
      message: `Resend status timed out after ${timeoutMs}ms`,
      ...(options.signal !== undefined ? { outerSignal: options.signal } : {}),
      abortMessage: "Resend status aborted",
      operation: (signal) => statusReader.status(emailId, { signal }),
    });
  } catch (error) {
    throw classifyResendError(error);
  }
  return normalizeProviderEmailStatus(emailId, raw);
}

export interface ProviderEmailReconciliation {
  providerStatus: ProviderEmailStatus;
  shouldUpdate: boolean;
}

/**
 * Reconcile current stored provider status against provider truth using the
 * monotonic rank table (out-of-order stale reads never regress state).
 */
export async function reconcileProviderEmailStatus(
  statusReader: ResendStatusReader,
  emailId: string,
  currentProviderStatus: string | undefined,
  options: ResendAdapterOptions = {},
): Promise<ProviderEmailReconciliation | null> {
  const providerStatus = await getProviderEmailStatus(
    statusReader,
    emailId,
    options,
  );
  if (providerStatus === null) return null;
  return {
    providerStatus,
    shouldUpdate: shouldAdvanceProviderStatus(
      currentProviderStatus,
      providerStatus.status,
    ),
  };
}
