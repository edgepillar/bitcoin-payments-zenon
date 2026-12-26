const identity = /^fixture-lnd-([a-z0-9]{50})$/;

/** Encode all 32 bytes of a synthetic payment hash as a journal fixture ID. */
export function lndFixturePaymentId(hash) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new TypeError('A 32-byte lowercase hexadecimal fixture hash is required');
  }
  return `fixture-lnd-${BigInt(`0x${hash}`).toString(36).padStart(50, '0')}`;
}

/** Decode such an ID. Anything else gives null. */
export function lookupHash(paymentId) {
  const match = identity.exec(paymentId);
  if (match === null) return null;
  let hash = 0n;
  for (const digit of match[1]) hash = 36n * hash + BigInt(parseInt(digit, 36));
  const hex = hash.toString(16);
  return hex.length <= 64 ? hex.padStart(64, '0') : null;
}

/** LND's REST interface writes an int64 as text. Anything but plain digits gives null. Number() would read an empty text as 0. */
export function int64(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function positiveInt64(value) {
  return int64(value) || null;
}
