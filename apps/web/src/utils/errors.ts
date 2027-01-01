import { ApiError } from './api.js';

const ERROR_CODE_MESSAGES: Record<string, string> = {
  VALIDATION_ERROR: 'Please check the highlighted form inputs and try again.',
  UNAUTHORIZED: 'Your session has expired. Please sign in again.',
  FORBIDDEN: 'You do not have permission to perform this action.',
  NOT_FOUND: 'The requested record could not be found.',
  INTERNAL_ERROR: 'An unexpected server error occurred. Please try again.',
  NETWORK_ERROR: 'Cannot reach the server. Please check your connection.',
  BARCODE_EXISTS: 'A product with this barcode already exists.',
  PRODUCT_NOT_FOUND: 'Selected product was not found.',
  PRODUCT_INACTIVE: 'This product is inactive.',
  DUPLICATE_INVOICE: 'An active purchase with this invoice number already exists for this supplier.',
  EXPIRED_BATCH_REJECTED: 'Expired batches are rejected unless overridden by an Owner with a reason.',
  VOID_BLOCKED_BATCH_DEPLETED: 'Cannot void purchase because some units from its batches have already been used or sold.',
  VOID_BLOCKED_PAYMENTS_EXIST: 'Cannot void purchase because supplier payments reference this purchase.',
  OWNER_APPROVAL_REQUIRED: 'This adjustment exceeds the pharmacist approval threshold and requires Owner approval.',
  POSITIVE_CORRECTION_OWNER_ONLY: 'Positive stock corrections above the threshold require Owner approval.',
  DAILY_ADJUSTMENT_LIMIT_EXCEEDED: 'Your daily cumulative stock adjustment value limit has been reached.',
  BATCH_NOT_EXPIRED: 'Expired write-off is only allowed for batches that are past their expiry date.',
  NEGATIVE_STOCK_DISALLOWED: 'This adjustment would reduce batch stock below zero.',
  OVERPAYMENT_NOT_ALLOWED: 'Payment exceeds the outstanding balance. Enable "Allow Overpayment" if intentional.',
  DAY_CLOSED: 'This business date is already closed and finalized.',
  USERNAME_EXISTS: 'This username is already taken.',
  EMAIL_EXISTS: 'This email address is already in use.',
  CANNOT_DEACTIVATE_SELF: 'You cannot deactivate your own account.',
  CSV_PARSE_FAILED: 'The CSV file could not be parsed. Please check the formatting and headers.',
  EMPTY_IMPORT: 'The CSV file contains no data rows.',
  ROW_LIMIT_EXCEEDED: 'The CSV file exceeds the maximum allowed 5,000 rows.',
  PAYLOAD_TOO_LARGE: 'The CSV file exceeds the 5 MB size limit.',
  DUPLICATE_IMPORT_FILE: 'This exact file has already been imported. Duplicate opening stock imports are blocked.',
  IMPORT_VALIDATION_FAILED: 'Some rows in the import file failed validation. Please review the row errors below.',
  ALREADY_CREDITED: 'One of these returns has already been credited.',
  DUPLICATE_CREDIT_NOTE: 'This credit note number has already been recorded for this supplier.',
  INVALID_PAYLOAD: 'Invalid request payload.',
  IDEMPOTENCY_CONFLICT: 'This submission key was already used with different data. Please review and try again.'
};

/**
 * Maps an API error to a clear, user-friendly message without exposing raw validation/stack details.
 */
export function getFriendlyErrorMessage(err: unknown, fallback = 'Operation failed. Please try again.'): string {
  if (err instanceof ApiError) {
    if (err.code && ERROR_CODE_MESSAGES[err.code]) {
      // If the server provided a specific human-readable message for business rules, prefer it when clear
      if (
        [
          'OWNER_APPROVAL_REQUIRED',
          'POSITIVE_CORRECTION_OWNER_ONLY',
          'DAILY_ADJUSTMENT_LIMIT_EXCEEDED',
          'EXPIRED_BATCH_REJECTED',
          'VOID_BLOCKED_BATCH_DEPLETED',
          'VOID_BLOCKED_PAYMENTS_EXIST',
          'BARCODE_EXISTS',
          'DUPLICATE_INVOICE',
          'NEGATIVE_STOCK_DISALLOWED',
          'BATCH_NOT_EXPIRED',
          'OVERPAYMENT_NOT_ALLOWED',
          'DAY_CLOSED',
          'USERNAME_EXISTS',
          'ALREADY_CREDITED',
          'DUPLICATE_CREDIT_NOTE'
        ].includes(err.code) &&
        err.message
      ) {
        return err.message;
      }
      return ERROR_CODE_MESSAGES[err.code];
    }
    if (err.status === 403) return ERROR_CODE_MESSAGES.FORBIDDEN;
    if (err.status === 401) return ERROR_CODE_MESSAGES.UNAUTHORIZED;
    if (err.status === 404) return ERROR_CODE_MESSAGES.NOT_FOUND;
    if (err.status >= 500) return ERROR_CODE_MESSAGES.INTERNAL_ERROR;
    return err.message || fallback;
  }

  if (err instanceof Error) {
    return err.message || fallback;
  }

  return fallback;
}
