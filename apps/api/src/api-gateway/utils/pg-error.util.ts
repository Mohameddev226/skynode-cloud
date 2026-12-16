import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';

/**
 * PostgreSQL error codes caused by what the API client sent (unknown column in a filter, select,
 * order or body; a value of the wrong type; an operator that does not exist for the column type).
 * They are answered with 400 instead of a generic 500.
 */
const CLIENT_INPUT_CODES = new Set([
  '42703', // undefined_column
  '42883', // undefined_function (e.g. operator does not exist: text > integer)
  '42804', // datatype_mismatch
  '42846', // cannot_coerce
  '42P18', // indeterminate_datatype
  '23502', // not_null_violation
  '23503', // foreign_key_violation
  '23514', // check_violation
]);

/**
 * Maps a PostgreSQL error from a REST API query to the HTTP exception to answer with.
 * HTTP exceptions pass through unchanged; anything not recognised is returned as is
 * (and becomes a 500 without details in the global exception filter).
 */
export function pgErrorToHttpException(err: any): unknown {
  if (err instanceof HttpException) return err;

  const code: unknown = err?.code;
  if (typeof code !== 'string') return err;
  const message: string | undefined = typeof err?.message === 'string' ? err.message : undefined;
  const detail: string | undefined = typeof err?.detail === 'string' ? err.detail : undefined;

  if (code === '42501') {
    return new ForbiddenException(message || 'Permission or row-level security (RLS) policy violation');
  }
  if (code === '23505' || code === '23P01') {
    return new ConflictException(detail || message || 'Unique constraint violation');
  }
  if (code === '42P01') {
    return new NotFoundException(message || 'Target table does not exist');
  }
  // Class 22 = data exception: invalid text representation, numeric out of range, invalid
  // date/time, string too long, invalid regular expression, division by zero, ...
  if (CLIENT_INPUT_CODES.has(code) || code.startsWith('22')) {
    return new BadRequestException(detail || message || 'Invalid database input');
  }
  if (code === '57014') {
    return new GatewayTimeoutException(
      'The database query was cancelled because it took longer than the time limit for API requests',
    );
  }
  return err;
}
