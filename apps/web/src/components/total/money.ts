/**
 * Shows an amount of whole paise as rupees and paise with Indian digit grouping: 114000 paise is
 * "₹1,140.00" and 12345678 paise is "₹1,23,456.78". Every panel shows money through this one
 * formatter. An amount that is not a whole, non-negative number of paise is refused, never shown
 * wrongly.
 */
export function formatRupees(paise: number): string {
  if (!Number.isSafeInteger(paise) || paise < 0) {
    throw new RangeError('An amount is a whole, non-negative number of paise.');
  }
  const remainder = paise % 100;
  const rupees = String((paise - remainder) / 100);
  const lastThree = rupees.slice(-3);
  const leading = rupees.slice(0, -3);
  // Above the last three digits, Indian grouping puts a comma before every pair: 1,23,45,678.
  const grouped =
    leading === '' ? lastThree : `${leading.replace(/\B(?=(?:\d{2})+$)/g, ',')},${lastThree}`;
  return `₹${grouped}.${String(remainder).padStart(2, '0')}`;
}
