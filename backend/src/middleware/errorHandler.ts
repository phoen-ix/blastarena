// fleet-copy: reclaim@818b708 backend/src/middleware/errorHandler.ts
import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger';
// app-specific: no Sentry in this app, so a server error is logged only (no captureException)

/** Code and message per status: an AppError's default code, and the answer to a client error we did not write. */
const BY_STATUS: Partial<Record<number, { code: string; error: string }>> = {
  400: { code: 'BAD_REQUEST', error: 'Bad request' },
  401: { code: 'UNAUTHORIZED', error: 'Unauthorized' },
  403: { code: 'FORBIDDEN', error: 'Forbidden' },
  404: { code: 'NOT_FOUND', error: 'Not found' },
  413: { code: 'PAYLOAD_TOO_LARGE', error: 'Request body is too large' },
  429: { code: 'RATE_LIMITED', error: 'Too many requests' },
  // app-specific: blastarena's own codes for these statuses
  405: { code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed' },
  409: { code: 'CONFLICT', error: 'Conflict' },
  414: { code: 'URI_TOO_LONG', error: 'Request URI is too long' },
  415: { code: 'UNSUPPORTED_MEDIA_TYPE', error: 'Unsupported media type' },
  431: { code: 'HEADERS_TOO_LARGE', error: 'Request headers are too large' },
  503: { code: 'SERVICE_UNAVAILABLE', error: 'Service unavailable' },
};

/**
 * The answer per body-parser failure `type`. Fixed, never the error's own message: a JSON parse
 * failure quotes the request body back, a corrupt gzip body surfaces zlib's internals.
 */
const BODY_FAULTS: Partial<Record<string, { status: number; code: string; error: string }>> = {
  // app-specific: blastarena's code for malformed JSON is INVALID_JSON
  'entity.parse.failed': { status: 400, code: 'INVALID_JSON', error: 'Malformed JSON in request body' },
  'entity.too.large': { status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Request body is too large' },
  // app-specific: blastarena's own code for an aborted request
  'request.aborted': { status: 400, code: 'REQUEST_ABORTED', error: 'Request aborted by the client' },
  'request.size.invalid': { status: 400, code: 'BAD_REQUEST', error: 'Request size did not match Content-Length' },
  // app-specific: blastarena's own code for a 415
  'encoding.unsupported': { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', error: 'Unsupported content encoding' },
  'charset.unsupported': { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', error: 'Unsupported charset' },
};

/**
 * An expected failure, answered with its status, code and message (one with a 5xx status is
 * reported as well). `message` is an English hint for logs and developers; clients translate `code`.
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  /** More fields of the answer (say, a validator's list of issues). */
  public readonly extra?: Record<string, unknown>;

  // Without a code the status decides it: a bare 404 is NOT_FOUND, a bare 500 INTERNAL_ERROR.
  constructor(
    message: string,
    statusCode = 400,
    code = BY_STATUS[statusCode]?.code ?? (statusCode >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST'),
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

/**
 * The answer to an error we did not write, or null for an opaque 500. Only an `http-errors` error
 * (Express, body-parser) with an integer 4xx status and `expose` set is the client's fault; a
 * driver, Redis or JWT failure has neither. Its own message is never sent.
 */
function clientFault(err: unknown): { status: number; code: string; error: string } | null {
  const e = err as { status?: unknown; statusCode?: unknown; expose?: unknown; type?: unknown } | null;
  if (e?.expose !== true) return null;
  const status = e.statusCode ?? e.status;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 499) return null;
  const known = typeof e.type === 'string' ? BODY_FAULTS[e.type] : undefined;
  return known ?? { status, code: 'BAD_REQUEST', error: 'Bad request', ...BY_STATUS[status] };
}

export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  // Once the answer has started nothing more can be sent: Express closes the connection instead
  // of a second answer throwing ERR_HTTP_HEADERS_SENT over the real error.
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof AppError) {
    // A 5xx AppError is still the server's fault: report it.
    if (err.statusCode >= 500) {
      logger.error({ err, path: req.path, method: req.method }, 'Server error');
    }
    // app-specific: a 4xx is logged at debug only (off at LOG_LEVEL=info), so it cannot bury the warnings below
    if (err.statusCode < 500) {
      logger.debug({ status: err.statusCode, code: err.code, path: req.path, method: req.method }, 'Request rejected');
    }
    res.status(err.statusCode).json({ ...err.extra, error: err.message, code: err.code });
    return;
  }

  // A malformed or oversized body is a client mistake, not a server fault: answering 500 misled
  // the caller and reported every bad request as a server fault.
  // app-specific: multer's errors (file over the size limit, unexpected field) carry no status but are the uploader's
  // mistake (the block down to its return)
  const upload = err as { name?: unknown; code?: unknown } | null;
  if (upload?.name === 'MulterError' && typeof upload.code === 'string') {
    const tooLarge = upload.code === 'LIMIT_FILE_SIZE';
    logger.debug({ code: upload.code, path: req.path, method: req.method }, 'Upload rejected');
    res.status(tooLarge ? 413 : 400).json({
      error: tooLarge ? 'File is too large' : 'Invalid upload',
      code: tooLarge ? 'PAYLOAD_TOO_LARGE' : 'INVALID_UPLOAD',
    });
    return;
  }

  const fault = clientFault(err);
  if (fault) {
    // app-specific: logged at warn without the error itself (a body-parser error's `body` is the caller's payload)
    logger.warn(
      { status: fault.status, code: fault.code, path: req.path, method: req.method },
      'Rejected malformed request',
    );
    res.status(fault.status).json({ error: fault.error, code: fault.code });
    return;
  }

  // Unexpected (non-AppError) → a real 500. Report it; AppErrors are expected 4xx.
  logger.error({ err, path: req.path, method: req.method }, 'Unhandled error');
  res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
}
