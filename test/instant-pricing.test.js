import test from "node:test";
import assert from "node:assert/strict";
import { christmasGift, instantPrice } from "../instant-pricing.js";

const lastMillisecond = Date.parse("2026-12-26T02:59:59.999Z");

test("o presente é surpresa até a abertura e revela o mesmo preço do checkout", () => {
  assert.deepEqual(christmasGift(false, lastMillisecond), { restanteMs: 1 });
  const price = instantPrice(" natal10 ", lastMillisecond);
  assert.deepEqual(price, {
    cupom: "NATAL10", valorOriginalCentavos: 1900, descontoCentavos: 190, valorCentavos: 1710,
  });
  assert.deepEqual(christmasGift(true, lastMillisecond), { restanteMs: 1, percentual: 10, ...price });
});

test("a partir da meia-noite de 26/12 em Brasília não há presente nem cobrança com cupom", () => {
  const midnight = lastMillisecond + 1;
  assert.deepEqual(christmasGift(true, midnight), { restanteMs: 0 });
  assert.equal(instantPrice("NATAL10", midnight).code, "expired_coupon");
  assert.equal(instantPrice("NATAL10", Date.parse("2027-12-25")).code, "expired_coupon");
});

test("sem cupom o preço não muda e códigos inválidos ou acumulados falham", () => {
  for (const now of [lastMillisecond, lastMillisecond + 1]) {
    assert.equal(instantPrice(undefined, now).valorCentavos, 1900);
    assert.equal(instantPrice("", now).descontoCentavos, 0);
  }
  for (const code of [null, 1, {}, ["NATAL10"], "NATAL10,NATAL10", "NATAL100"]) {
    assert.equal(instantPrice(code, lastMillisecond).code, "invalid_coupon");
  }
});
