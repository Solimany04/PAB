// DRF error bodies are either {"detail": "..."} or {"field": ["message", ...]}.

export type FieldErrors = Record<string, string[]>;

export class ApiError extends Error {
  readonly status: number;
  readonly fieldErrors: FieldErrors;

  constructor(status: number, message: string, fieldErrors: FieldErrors = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.fieldErrors = fieldErrors;
  }

  /** First message for one field, for showing under a form input. */
  field(name: string): string | undefined {
    return this.fieldErrors[name]?.[0];
  }
}

const STATUS_MESSAGES: Record<number, string> = {
  400: 'Please check the form.',
  401: 'Your session has ended. Please sign in again.',
  403: 'You are not allowed to do that.',
  404: 'Not found.',
  429: 'Too many attempts. Please wait a minute and try again.',
};

/** Builds an ApiError from a response status and its parsed JSON body (or null). */
export function errorFromBody(status: number, body: unknown): ApiError {
  const fallback = STATUS_MESSAGES[status] ?? `The server answered ${status}.`;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return new ApiError(status, typeof body === 'string' && body ? body : fallback);
  }
  const record = body as Record<string, unknown>;
  if (typeof record.detail === 'string') return new ApiError(status, record.detail);

  const fieldErrors: FieldErrors = {};
  for (const [key, value] of Object.entries(record)) {
    const messages = (Array.isArray(value) ? value : [value]).filter((m): m is string => typeof m === 'string');
    if (messages.length) fieldErrors[key] = messages;
  }
  const general = fieldErrors.non_field_errors?.[0];
  return new ApiError(status, general ?? fallback, fieldErrors);
}

/** A readable message for anything a call can throw. */
export function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof TypeError) return 'Cannot reach the PAB Dashboard server. Check your connection.';
  if (error instanceof Error) return error.message;
  return 'Something went wrong.';
}
