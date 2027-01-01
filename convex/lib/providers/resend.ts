// Resend adapter: injectable sender/status-reader interfaces around the
// @convex-dev/resend component, normalized send/status shapes, timeouts, and
// permanent/transient error classification.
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
 * Monotonic precedence matching the component statuses plus `complained`;
 * `cancelled` ranks highest so it can be recorded from a non-terminal status.
 * Unknown statuses are unranked and fail closed.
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
 * Advance only to a strictly higher-ranked known status; terminal current
 * statuses never advance and unknown statuses fail closed.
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

interface ResendSendResult {
  id: string;
}

interface ResendSender {
  /** Cooperative signal; component adapter cannot abort an already-started RPC. */
  sendEmail(
    message: ResendEmailMessage,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface ResendStatusReader {
  status(emailId: string, options?: { signal?: AbortSignal }): Promise<unknown>;
}

interface ResendComponentLike<Ctx> {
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
  return {
    sender: { sendEmail: (message) => client.sendEmail(ctx, message) },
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

interface ResendAdapterOptions {
  timeoutMs?: number;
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
    return isTransientHttpStatus(status)
      ? new TransientProviderError(message, {
          provider: "resend",
          status,
          cause: error,
        })
      : new PermanentProviderError(message, {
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
  return classifyProviderError("resend", error, { fallbackKind: "transient" });
}

export function validateResendMessage(message: ResendEmailMessage): void {
  if (!isRecord(message)) {
    throw new PermanentProviderError("Resend message is malformed", {
      provider: "resend",
    });
  }
  if (typeof message.from !== "string" || message.from.length === 0) {
    throw new PermanentProviderError("Resend message requires a from address", {
      provider: "resend",
    });
  }
  if (typeof message.to !== "string" || message.to.length === 0) {
    throw new PermanentProviderError("Resend message requires a to address", {
      provider: "resend",
    });
  }
  if (typeof message.subject !== "string") {
    throw new PermanentProviderError("Resend message requires a subject", {
      provider: "resend",
    });
  }
  for (const [field, value] of [
    ["html", message.html],
    ["text", message.text],
    ["idempotencyKey", message.idempotencyKey],
  ] as const) {
    if (value !== undefined && typeof value !== "string") {
      throw new PermanentProviderError(`Resend ${field} must be a string`, {
        provider: "resend",
      });
    }
  }
}

/** Normalize component/SDK send results (string EmailId or `{id}`). */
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

export function assertResendSender(sender: ResendSender): void {
  const rawSender: unknown = sender;
  if (!isRecord(rawSender) || typeof rawSender.sendEmail !== "function") {
    throw new PermanentProviderError("Resend sender is not configured", {
      provider: "resend",
    });
  }
}

/**
 * Validate and send one message without timers (`setTimeout` unavailable in
 * Convex mutations), classifying failures with Resend rules.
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
  const rawStatus = raw.status;
  if (!isResendEmailStatus(rawStatus)) {
    throw new PermanentProviderError(
      `Resend returned an unknown provider status: ${String(rawStatus)}`,
      { provider: "resend" },
    );
  }
  const status = rawStatus;
  const errorMessageValue = raw.errorMessage;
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
  const bounced = readOptionalBoolean(raw, "bounced");
  const complained = readOptionalBoolean(raw, "complained");
  const failed = readOptionalBoolean(raw, "failed");
  const deliveryDelayed = readOptionalBoolean(raw, "deliveryDelayed");
  const opened = readOptionalBoolean(raw, "opened");
  const clicked = readOptionalBoolean(raw, "clicked");

  let normalized: NormalizedProviderEmailStatus = status;
  if (status === "cancelled") {
    // Cancellation outranks stale failure/delay flags.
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
    // Stale deliveryDelayed must not regress status at/above delivery_delayed.
    normalized = "delivery_delayed";
  }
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
    terminal: RESEND_TERMINAL_PROVIDER_STATUS_SET.has(normalized),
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

interface ProviderEmailReconciliation {
  providerStatus: ProviderEmailStatus;
  shouldUpdate: boolean;
}

/** Reconcile stored vs provider truth with monotonic rank ordering. */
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
