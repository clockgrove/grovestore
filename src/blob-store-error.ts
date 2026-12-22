export const STORE_ERROR_KINDS = [
  "invalid_input",
  "unknown_scheme",
  "not_found",
  "hash_mismatch",
  "unauthenticated",
  "forbidden",
  "unsupported",
  "unavailable",
  "credential_failed",
  "expired",
] as const;
export type StoreErrorKind = (typeof STORE_ERROR_KINDS)[number];

/** Every failure of a store call is one of these, except an abort: a call whose `signal` aborted rejects with the signal's reason instead. */
export class StoreError extends Error {
  readonly kind: StoreErrorKind;
  readonly details: Record<string, unknown>;

  constructor(
    kind: StoreErrorKind,
    message: string,
    options: { details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "StoreError";
    this.kind = kind;
    this.details = options.details ?? {};
  }
}

export const isStoreError = (e: unknown): e is StoreError => e instanceof StoreError;
