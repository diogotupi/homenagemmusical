export const INSTANT_PRICE_CENTS = 1900;
const CHRISTMAS_CODE = "NATAL10";
const CHRISTMAS_PERCENT = 10;
// Limite exclusivo em Brasília. Cobranças já emitidas mantêm o valor original.
const CHRISTMAS_END = Date.parse("2026-12-26T00:00:00-03:00");

export function instantPrice(code = "", now = Date.now()) {
  const cupom = typeof code === "string" ? code.trim().toUpperCase() : null;
  if (cupom !== "" && cupom !== CHRISTMAS_CODE) {
    return { code: "invalid_coupon", error: "Cupom inválido." };
  }
  if (cupom && now >= CHRISTMAS_END) {
    return { code: "expired_coupon", error: "O cupom de Natal expirou. Confira o preço antes de continuar." };
  }

  const descontoCentavos = cupom ? Math.round(INSTANT_PRICE_CENTS * CHRISTMAS_PERCENT / 100) : 0;
  return {
    cupom,
    valorOriginalCentavos: INSTANT_PRICE_CENTS,
    descontoCentavos,
    valorCentavos: INSTANT_PRICE_CENTS - descontoCentavos,
  };
}

export function christmasGift(open, now = Date.now()) {
  const restanteMs = Math.max(0, CHRISTMAS_END - now);
  if (!open || !restanteMs) return { restanteMs };
  return { restanteMs, percentual: CHRISTMAS_PERCENT, ...instantPrice(CHRISTMAS_CODE, now) };
}
