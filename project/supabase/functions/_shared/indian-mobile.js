// supabase/functions/_shared/indian-mobile.js
//
// Pure Indian mobile normalization & strict validation helpers for Edge Functions.
// Mirrors src/lib/indianMobile.ts and public.normalize_and_validate_indian_mobile(text).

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

export function normalizeIndianMobile(raw) {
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

export function validateIndianMobile(phone) {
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

/**
 * Validates and normalizes optional buyer.phone and item.recipient_phone fields
 * supplied to checkout Edge Functions.
 */
export function validateCheckoutPhones({ buyer, items } = {}) {
  let normalizedBuyer = buyer;

  if (buyer && typeof buyer === 'object' && Object.prototype.hasOwnProperty.call(buyer, 'phone')) {
    if (buyer.phone !== undefined && buyer.phone !== null) {
      const phoneCheck = validateIndianMobile(String(buyer.phone));
      if (!phoneCheck.isValid) {
        return { ok: false, error: phoneCheck.error };
      }
      normalizedBuyer = { ...buyer, phone: phoneCheck.normalized };
    }
  }

  let normalizedItems = items;
  if (Array.isArray(items)) {
    normalizedItems = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') {
        normalizedItems.push(raw);
        continue;
      }
      if (
        Object.prototype.hasOwnProperty.call(raw, 'recipient_phone') &&
        raw.recipient_phone !== undefined &&
        raw.recipient_phone !== null &&
        String(raw.recipient_phone).trim() !== ''
      ) {
        const itemPhoneCheck = validateIndianMobile(String(raw.recipient_phone));
        if (!itemPhoneCheck.isValid) {
          return { ok: false, error: itemPhoneCheck.error };
        }
        normalizedItems.push({ ...raw, recipient_phone: itemPhoneCheck.normalized });
      } else {
        normalizedItems.push(raw);
      }
    }
  }

  return {
    ok: true,
    buyer: normalizedBuyer,
    items: normalizedItems,
  };
}
