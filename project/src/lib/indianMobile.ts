/**
 * Canonical Indian mobile number normalization & strict validation helpers.
 * Rules match `public.normalize_and_validate_indian_mobile(text)` in PostgreSQL
 * and `supabase/functions/_shared/indian-mobile.js`.
 */

export const INDIAN_MOBILE_ERROR =
  'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.';

const INDIAN_MOBILE_CORE_RX = /^[6-9]\d{9}$/;
const ALL_SAME_DIGIT_RX = /^(\d)\1{9}$/;
const REPEATING_PAIR_RX = /^(\d\d)\1{4}$/;

const SEQUENTIAL_JUNK_NUMBERS = new Set([
  '0123456789',
  '1234567890',
  '6789012345',
  '7890123456',
  '8901234567',
  '9012345678',
  '9876543210',
  '8765432109',
  '7654321098',
  '6543210987',
]);

export interface IndianMobileValidationResult {
  isValid: boolean;
  normalized: string;
  error?: string;
}

/**
 * Strips whitespace, dashes, parentheses, and non-digit characters, then strips
 * optional Indian country/trunk prefixes (`0091`, `+91`/`91` when 12 digits,
 * `+91 0` when 13 digits, or leading `0` when 11 digits) to the 10-digit core.
 */
export function normalizeIndianMobile(raw: string): string {
  if (typeof raw !== 'string') return '';
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';

  if (digits.length === 14 && digits.startsWith('0091')) {
    digits = digits.slice(4);
  } else if (digits.length === 13 && digits.startsWith('910')) {
    digits = digits.slice(3);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  return digits;
}

/**
 * Input filter for controlled `<input maxLength={10}>` onChange / onPaste handlers.
 * Strips non-digits and normalizes pasted `+91`/`91`/`0` prefixes down to 10 digits.
 */
export function filterIndianMobileInput(raw: string): string {
  return normalizeIndianMobile(raw).slice(0, 10);
}

/**
 * Computes the new 10-digit mobile value when text is pasted into a controlled
 * `<input maxLength={10}>`, preserving cursor selection without browser truncation
 * of `+91` / `91` / `0` prefixes prior to normalization.
 */
export function mergePastedIndianMobile(
  currentValue: string,
  selectionStart: number | null,
  selectionEnd: number | null,
  pastedText: string
): string {
  const start = selectionStart ?? currentValue.length;
  const end = selectionEnd ?? currentValue.length;
  const combined = `${currentValue.slice(0, start)}${pastedText}${currentValue.slice(end)}`;
  return filterIndianMobileInput(combined);
}

/**
 * Strictly validates an Indian mobile number after normalization:
 * - Exactly 10 digits starting with 6, 7, 8, or 9
 * - Blocks all-same-digit, 2-digit repeating cycles, and sequential junk
 */
export function validateIndianMobile(phone: string): IndianMobileValidationResult {
  const normalized = normalizeIndianMobile(phone);

  if (
    !INDIAN_MOBILE_CORE_RX.test(normalized) ||
    ALL_SAME_DIGIT_RX.test(normalized) ||
    REPEATING_PAIR_RX.test(normalized) ||
    SEQUENTIAL_JUNK_NUMBERS.has(normalized)
  ) {
    return {
      isValid: false,
      normalized,
      error: INDIAN_MOBILE_ERROR,
    };
  }

  return {
    isValid: true,
    normalized,
  };
}
