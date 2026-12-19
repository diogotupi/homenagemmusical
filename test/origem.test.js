import test from "node:test";
import assert from "node:assert/strict";
import { cleanOrigin } from "../origem.js";

test("mantém origem de campanha legível", () => {
  assert.equal(cleanOrigin("meta | HM Vendas Natal 2026 | Presente sem risco"),
    "meta | HM Vendas Natal 2026 | Presente sem risco");
});

test("descarta valores que não são texto e caracteres de marcação", () => {
  assert.equal(cleanOrigin(undefined), "");
  assert.equal(cleanOrigin({ a: 1 }), "");
  assert.equal(cleanOrigin('<script>alert("x")</script>'), "scriptalert(x)/script");
});

test("limita o tamanho", () => {
  assert.equal(cleanOrigin("a".repeat(500)).length, 200);
});
