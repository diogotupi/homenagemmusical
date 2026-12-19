// Origem da visita (campanha/anúncio), guardada no pedido para saber de onde veio
// cada venda mesmo quando a pessoa recusa os cookies do Pixel. Só texto curto,
// sem identificadores pessoais.
export function cleanOrigin(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[^\p{L}\p{N} ._|:/()+-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}
