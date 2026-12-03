/**
 * The شماره منحصر به فرد مالیاتی (tax id) of a Moadian invoice, 22 characters:
 *
 *   memoryId(6) | hex(dayRange)(5) | hex(serial)(10) | verhoeff(1)
 *
 * dayRange is whole days since the Unix epoch of the issue instant; the check
 * digit is computed over a decimal rendering of the same three parts
 * (memoryId with letters as their char codes, dayRange to 6 digits, serial to
 * 12 digits), per the tax organization's SDK (RC_TICS).
 *
 * Plain functions, no I/O.
 */

const D: number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P: number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
const INV = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];

function digitsReversed(number: string): number[] {
  if (!/^[0-9]+$/.test(number)) throw new Error(`Verhoeff: ASCII digits only, got «${number}»`);
  return [...number].reverse().map((ch) => ch.charCodeAt(0) - 48);
}

/** The Verhoeff check digit of a string of ASCII digits. */
export function verhoeffDigit(number: string): number {
  let c = 0;
  digitsReversed(number).forEach((digit, i) => {
    c = D[c][P[(i + 1) % 8][digit]];
  });
  return INV[c];
}

/** Whether the last digit is the Verhoeff check digit of the rest. */
export function verhoeffValid(numberWithDigit: string): boolean {
  let c = 0;
  digitsReversed(numberWithDigit).forEach((digit, i) => {
    c = D[c][P[i % 8][digit]];
  });
  return c === 0;
}

/** The serial fills 10 hex digits. */
export const MAX_SERIAL = 0xff_ffff_ffff;
const MEMORY_ID = /^[0-9A-Za-z]{6}$/;

export function isMemoryId(value: string): boolean {
  return MEMORY_ID.test(value);
}

/** Letters of the memory id become their char codes: «A» → «65». */
function decimalise(memoryId: string): string {
  return [...memoryId].map((ch) => (/[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0)))).join('');
}

/** The `inno` field: the serial as 10 upper-case hex digits, as in the tax id. */
export function invoiceSerialHex(serial: number): string {
  checkSerial(serial);
  return serial.toString(16).toUpperCase().padStart(10, '0');
}

function checkSerial(serial: number) {
  if (!Number.isSafeInteger(serial) || serial < 0 || serial > MAX_SERIAL) {
    throw new Error(`Moadian serial out of range: ${serial}`);
  }
}

/** The tax id of the invoice with this serial, issued at this instant. */
export function generateTaxId(memoryIdInput: string, serial: number, issuedAt: Date): string {
  if (!isMemoryId(memoryIdInput)) throw new Error('شناسهٔ حافظهٔ مالیاتی باید ۶ حرف یا رقم لاتین باشد.');
  checkSerial(serial);
  const memoryId = memoryIdInput.toUpperCase();
  const dayRange = Math.floor(issuedAt.getTime() / 86_400_000);
  const control = `${decimalise(memoryId)}${String(dayRange).padStart(6, '0')}${String(serial).padStart(12, '0')}`;
  return `${memoryId}${dayRange.toString(16).toUpperCase().padStart(5, '0')}${invoiceSerialHex(serial)}${verhoeffDigit(control)}`;
}
