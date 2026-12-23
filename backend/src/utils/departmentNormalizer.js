/**
 * Canonical Department Name Normalizer
 *
 * Single source of truth used by both allocationPolicyService and
 * facultyEligibilityService so department eligibility rules never drift.
 */

function normalizeDepartment(dept) {
  if (!dept) return '';
  const s = String(dept).toUpperCase().trim();
  if (!s) return '';

  // BME / Biomedical faculty are eligible under MATHEMATICS for MC_SAS (MATHS_BME).
  if (
    /\bBME\b/.test(s) ||
    s.includes('BIOMEDICAL') ||
    s.includes('BIO-MEDICAL') ||
    s.includes('BIO MEDICAL')
  ) {
    return 'MATHEMATICS';
  }

  if (s.includes('COMPUTER SCIENCE') || /\bCSE\b/.test(s)) return 'CSE';
  if (s.includes('ELECTRONICS') || /\bECE\b/.test(s)) return 'ECE';
  if (s.includes('MECHANICAL') || /\bMECH\b/.test(s)) return 'MECH';
  if (s.includes('CIVIL')) return 'CIVIL';
  if (s.includes('ELECTRICAL') || /\bEEE\b/.test(s)) return 'EEE';
  if (s.includes('INFORMATION TECHNOLOGY') || s.includes('INFORMATION') || /\bIT\b/.test(s)) return 'IT';
  if (s.includes('SCIENCE & HUMANITIES') || s.includes('SCIENCE AND HUMANITIES') || /\bH&S\b/.test(s)) return 'H&S';
  if (s.includes('MATHEMATICS') || s.includes('MATH')) return 'MATHEMATICS';
  if (s.includes('ENGLISH')) return 'ENGLISH';

  return s;
}

module.exports = {
  normalizeDepartment,
};

