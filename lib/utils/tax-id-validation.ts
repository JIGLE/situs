/**
 * Tax identification number validation: the Portuguese NIF (Número de Identificação Fiscal).
 */

/**
 * Validate a Portuguese NIF (9 digits, check digit via mod 11)
 */
export function validatePortugueseNIF(nif: string): boolean {
  const clean = nif.replace(/\D/g, "");

  if (clean.length !== 9) return false;

  // First digit must be 1, 2, 3, 5, 6, 7, 8, or 9, or the number must start with 45: AT's range
  // for non-resident individuals, and the only NIFs that begin with 4.
  const firstDigit = parseInt(clean[0]);
  const nonResident = clean.startsWith("45");
  if (![1, 2, 3, 5, 6, 7, 8, 9].includes(firstDigit) && !nonResident) return false;

  // Calculate check digit (mod 11 algorithm)
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    sum += parseInt(clean[i]) * (9 - i);
  }

  const checkDigit = 11 - (sum % 11);
  const expectedCheckDigit = checkDigit >= 10 ? 0 : checkDigit;

  return parseInt(clean[8]) === expectedCheckDigit;
}

/**
 * An individual's NIF starts 1, 2 or 3, or 45 for a non-resident; any other is an entity's (a
 * company, the State, an association). An entity paying rent usually withholds 25% IRS at source,
 * so it transfers three quarters of the rent.
 */
const INDIVIDUAL_NIF = /^(?:[123]|45)/;

export function isEntityNif(nif: string | null | undefined): boolean {
  const digits = (nif ?? "").replace(/\D/g, "");
  return validatePortugueseNIF(digits) && !INDIVIDUAL_NIF.test(digits);
}
