import test from "node:test";
import assert from "node:assert/strict";
import { pixConfirmation, purchaseEvent } from "../purchase-event.js";

const order = {
  id: "21c7a80f-3be0-4ff8-b78c-4610843d9cf5",
  stripeSessionId: "cs_live_private",
  cliente: { email: "cliente@example.org" },
  detalhes: { historia: "História particular" },
  valorCentavos: 1900,
  status: "checkout_criado",
};
const session = {
  id: order.stripeSessionId,
  payment_status: "paid",
  amount_total: 1710,
  currency: "brl",
  metadata: { orderId: order.id },
  livemode: true,
};

test("não há compra para pedido pendente, sessão divergente ou de teste", () => {
  assert.equal(purchaseEvent(order), null);
  for (const change of [
    { id: "outra" }, { payment_status: "unpaid" }, { metadata: {} },
    { amount_total: 0 }, { currency: "usd" }, { livemode: false },
  ]) {
    assert.equal(purchaseEvent(order, { ...session, ...change }), null);
  }
});

test("o total da Stripe inclui descontos e o identificador é estável e opaco", () => {
  const event = purchaseEvent(order, session);
  assert.match(event.eventId, /^[a-f0-9]{32}$/);
  assert.deepEqual(event, { eventId: event.eventId, currency: "BRL", value: 17.1 });
  assert.deepEqual(purchaseEvent({ ...order, status: "pago", valorPagoCentavos: 1710 }), event);
  assert.notEqual(purchaseEvent({ ...order, status: "pago", id: "outro" }).eventId, event.eventId);
});

test("o Pix reflete o valor aprovado em reais e ignora pagamentos de teste", () => {
  const charge = { id: 999, live_mode: true, transaction_amount: 17.1 };
  const paid = { ...order, status: "pago", ...pixConfirmation(charge) };
  assert.equal(purchaseEvent(paid).value, 17.1);
  assert.equal(purchaseEvent({ ...paid, ...pixConfirmation({ ...charge, live_mode: false }) }), null);
  assert.equal(purchaseEvent({ ...order, status: "pago" }).value, 19);
});
