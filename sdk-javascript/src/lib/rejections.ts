// Rejection-reason classifier (sdk-behaviour.md 4.2.2), mirroring
// sdk-python/src/tradesmart/_rejections.py. TradeSmart sends no error code for a price-band
// refusal, so the text is matched against the markers seen in its responses.

/** The one kind `rejectionKind` names. */
export const PRICE_BAND = "price_band";

/** The markers of a price-band refusal, upper case (the text is folded to upper case first). */
export const PRICE_BAND_MARKERS: readonly string[] = [
  "LPP RANGE",
  "BEYOND LPP LIMIT",
  "CHECK CIRCUIT LIMIT",
  "BEYOND CIRCUIT LIMITS",
];

/** The endpoints whose refusal can be a `PriceBandError` (canonical names). */
export const PRICE_BAND_ENDPOINTS: ReadonlySet<string> = new Set([
  "PlaceOrder",
  "PlaceMultiOrder",
  "ModifyOrder",
  "ExitSNOOrder",
]);

/**
 * ASCII letter case only: `a` to `z` become `A` to `Z`, every other character stays as it is.
 * Never `toUpperCase()`, which also maps non-ASCII look-alikes (the long s, for one).
 */
function foldAscii(text: string): string {
  return text.replace(/[a-z]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 32));
}

/**
 * Classify a rejection text (an `emsg`, an order's `rejectReason`, any message): `"price_band"`
 * when it holds one of the price-band markers (ASCII letter case ignored), else `null`. A `null`,
 * `undefined`, empty or non-text value is `null`; never throws.
 */
export function rejectionKind(text: string | null | undefined): "price_band" | null {
  if (typeof text !== "string" || text === "") return null;
  const folded = foldAscii(text);
  return PRICE_BAND_MARKERS.some((marker) => folded.includes(marker)) ? PRICE_BAND : null;
}
