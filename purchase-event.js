import { createHash } from "node:crypto";

// Não repassar à Meta os identificadores que dão acesso aos arquivos do cliente.
export function purchaseEvent(order, stripeSession = null) {
  if (!order?.id) return null;
  let cents;
  if (stripeSession) {
    if (stripeSession.payment_status !== "paid" || stripeSession.livemode === false ||
        stripeSession.currency !== "brl" || stripeSession.id !== order.stripeSessionId ||
        stripeSession.metadata?.orderId !== order.id) return null;
    cents = stripeSession.amount_total;
  } else {
    if (order.status !== "pago" || order.testPayment) return null;
    cents = order.valorPagoCentavos ?? order.valorCentavos;
  }
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  return {
    eventId: createHash("sha256").update("hmusical:purchase:" + order.id).digest("hex").slice(0, 32),
    value: cents / 100,
    currency: "BRL",
  };
}

export function pixConfirmation(payment) {
  return {
    mercadopagoPaymentId: String(payment.id),
    paymentMethod: "pix",
    testPayment: payment.live_mode === false,
    ...(Number.isFinite(payment.transaction_amount) && {
      valorPagoCentavos: Math.round(payment.transaction_amount * 100),
    }),
  };
}
