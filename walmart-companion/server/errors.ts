import type { ApiErrorCode } from '../shared/types.ts';

export class ApiResponseError extends Error {
  readonly error: ApiErrorCode;
  readonly httpStatus: number;

  constructor(error: ApiErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'ApiResponseError';
    this.error = error;
    this.httpStatus = httpStatus;
  }
}

export function isApiResponseError(err: unknown): err is ApiResponseError {
  return err instanceof ApiResponseError;
}
