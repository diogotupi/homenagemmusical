import express from "express";
import Stripe from "stripe";
import cors from "cors";
import dotenv from "dotenv";
import { randomUUID, randomBytes } from "crypto";
import { Resend } from "resend";
import path from "path";
import { fileURLToPath } from "url";
import { mkdir, writeFile, readFile } from "fs/promises";
import fileUpload from "express-fileupload";
import { INSTANT_PRICE_CENTS, christmasGift, instantPrice } from "./instant-pricing.js";
import { pixConfirmation, purchaseEvent } from "./purchase-event.js";
import { cleanOrigin } from "./origem.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// .env na raiz do repo; fallback em homenagem-musical/ (legado local)
dotenv.config({ path: path.join(__dirname, "homenagem-musical", ".env") });
dotenv.config({ path: path.join(__dirname, ".env") });

const app = express();
app.set("trust proxy", 1);
app.use(cors());
app.use(fileUpload());


// Webhook route must be before express.json() to receive raw body
app.post("/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  const sig = req.headers["stripe-signature"];
  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error(`Webhook Error: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object;
    const orderId = session.metadata?.orderId;

    try {
      if (orderId && session.payment_status === "paid") {
        await markOrderPaid(orderId, {
          valorPagoCentavos: session.amount_total,
          testPayment: session.livemode === false,
        });
      }
    } catch (err) {
      console.error("Erro ao processar webhook de sucesso:", err);
    }
  }

  res.json({ received: true });
});

app.use(express.json({ limit: "15mb" }));

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
if (!resend) {
  console.warn("AVISO: RESEND_API_KEY não encontrada. O envio de e-mails não funcionará.");
}
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
if (!stripe) {
  console.warn("AVISO: STRIPE_SECRET_KEY não encontrada. O checkout não funcionará.");
}
const mercadoPagoAccessToken = (process.env.MERCADOPAGO_ACCESS_TOKEN || "").trim();
if (!mercadoPagoAccessToken) {
  console.warn("AVISO: MERCADOPAGO_ACCESS_TOKEN não encontrada. O PIX não funcionará.");
}
const dataRoot = (process.env.DATA_DIR || "").trim() || process.cwd();
const ordersDir = path.join(dataRoot, "pedidos");
const uploadsDir = path.join(ordersDir, "uploads");
const emailTo = process.env.EMAIL_TO || "diogotupi09@gmail.com";
const deliveriesDataDir = path.join(ordersDir, "entregas");
const instantSongsDir = path.join(ordersDir, "instant-songs");
const instantGenIpCountsPath = path.join(ordersDir, "instant-gen-ip-counts.json");
const instantGenLimitParsed = Number.parseInt(process.env.INSTANT_FREE_GEN_LIMIT ?? "3", 10);
const INSTANT_GEN_LIMIT_IP =
  Number.isFinite(instantGenLimitParsed) && instantGenLimitParsed > 0 ? instantGenLimitParsed : 3;
const instantGenWindowHoursParsed = Number.parseFloat(process.env.INSTANT_GEN_IP_WINDOW_HOURS ?? "2");
const INSTANT_GEN_IP_WINDOW_MS =
  Number.isFinite(instantGenWindowHoursParsed) && instantGenWindowHoursParsed > 0
    ? instantGenWindowHoursParsed * 60 * 60 * 1000
    : 2 * 60 * 60 * 1000;

const prices = {
  essencial: INSTANT_PRICE_CENTS,
  "mais-escolhido": 6900,
  premium: 7900,
};

const planNames = {
  essencial: "Essencial (Instantâneo)",
  "mais-escolhido": "Mais escolhido",
  premium: "Premium",
};

async function loadOrderById(orderId) {
  try {
    const raw = await readFile(path.join(ordersDir, `${orderId}.json`), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveOrder(order) {
  await mkdir(ordersDir, { recursive: true });
  await writeFile(
    path.join(ordersDir, `${order.id}.json`),
    JSON.stringify(order, null, 2),
    "utf8",
  );
}

async function markOrderPaid(orderId, extras = {}) {
  const order = await loadOrderById(orderId);
  if (!order) return null;
  if (order.status === "pago") {
    return { order, alreadyPaid: true };
  }
  Object.assign(order, extras);
  order.status = "pago";
  order.pagoEm = new Date().toISOString();
  console.log(`Pagamento confirmado para pedido ${orderId}. Enviando e-mails...`);
  const emailSent = await sendOrderEmail(order);
  await sendCustomerConfirmationEmail(order);
  order.email = {
    enviado: emailSent,
    para: emailTo,
    enviadoEm: emailSent ? new Date().toISOString() : null,
  };
  await saveOrder(order);
  return { order, alreadyPaid: false };
}

function buildInstantSongOrderFields({ songId, disk, resolvedFullUrl, resolvedSecondUrl, titleFromDisk, instantSong, clientData }) {
  return {
    songId,
    fullUrl: resolvedFullUrl,
    fullUrlB: resolvedSecondUrl,
    tracks:
      disk?.tracks?.length
        ? disk.tracks.map((row) => ({
            label: cleanText(row.label) || "Versão",
            audioUrl: safePublicHttpUrl(row.audioUrl) ? row.audioUrl : "",
            title: cleanText(row.title || ""),
          }))
        : [
            {
              label: "Versão 1",
              audioUrl: resolvedFullUrl,
              title: titleFromDisk,
            },
            ...(resolvedSecondUrl
              ? [
                  {
                    label: "Versão 2",
                    audioUrl: resolvedSecondUrl,
                    title: titleFromDisk,
                  },
                ]
              : []),
          ],
    title:
      titleFromDisk ||
      cleanText(instantSong?.title) ||
      instantTitleFromHistoria(clientData?.historia || ""),
  };
}

async function resolveInstantCheckoutSong(instantSong) {
  const songId = cleanText(instantSong?.songId);
  if (!songId) {
    return { error: "Dados da música incompletos. Gere uma preview primeiro.", status: 400 };
  }
  const disk = await loadInstantSongRecordResolved(songId, {
    sunoTaskId: cleanText(instantSong?.sunoTaskId),
  });
  const resolvedFullUrl = diskResolveTrackUrl(disk, 0);
  const resolvedSecondUrl = diskResolveTrackUrl(disk, 1) || null;
  if (!resolvedFullUrl) {
    return { error: "Música não encontrada no servidor. Gere a preview novamente.", status: 400 };
  }
  return {
    songId,
    disk,
    resolvedFullUrl,
    resolvedSecondUrl,
    titleFromDisk: cleanText(disk?.title),
  };
}

async function createMercadoPagoPixPayment({ orderId, amountReais, description, payerEmail }) {
  if (!mercadoPagoAccessToken) {
    throw new Error("mp_token_missing");
  }
  const resp = await fetch("https://api.mercadopago.com/v1/payments", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mercadoPagoAccessToken}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": orderId,
    },
    body: JSON.stringify({
      transaction_amount: amountReais,
      description,
      payment_method_id: "pix",
      payer: {
        email: payerEmail || "cliente@hmusical.com.br",
      },
      external_reference: orderId,
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg =
      data?.message ||
      data?.cause?.[0]?.description ||
      data?.error ||
      `mp_http_${resp.status}`;
    throw new Error(String(msg));
  }
  return data;
}

async function fetchMercadoPagoPayment(paymentId) {
  if (!mercadoPagoAccessToken || !paymentId) return null;
  const resp = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${mercadoPagoAccessToken}` },
  });
  if (!resp.ok) return null;
  return resp.json().catch(() => null);
}

function mapMpStatusToPixStatus(mpStatus) {
  const s = cleanText(mpStatus).toLowerCase();
  if (s === "approved") return "paid";
  if (s === "expired" || s === "cancelled" || s === "canceled") return "expired";
  if (s === "rejected" || s === "refunded" || s === "charged_back") return "failed";
  return "pending";
}

async function buildInstantPaidDownloadJson(order) {
  const songId = cleanText(order?.instantSong?.songId);
  let title =
    cleanText(order?.instantSong?.title) || instantTitleFromHistoria(order?.detalhes?.historia || "");

  const fromDisk = songId ? await loadInstantSongRecord(songId) : null;
  if (fromDisk?.title) title = cleanText(fromDisk.title);

  /** @type {{ label: string, url: string, title?: string }[]} */
  const tracksOut = [];
  const diskOrOrderTracks = Array.isArray(fromDisk?.tracks)
    ? fromDisk.tracks
    : Array.isArray(order?.instantSong?.tracks)
      ? order.instantSong.tracks
      : [];
  for (const row of diskOrOrderTracks) {
    const url = safePublicHttpUrl(row?.audioUrl);
    if (!url) continue;
    tracksOut.push({
      label: cleanText(row.label) || `Versão ${tracksOut.length + 1}`,
      url,
      title: cleanText(row.title || ""),
    });
  }
  if (!tracksOut.length) {
    const u0 =
      safePublicHttpUrl(fromDisk?.fullUrl) || safePublicHttpUrl(order?.instantSong?.fullUrl);
    const u1 =
      safePublicHttpUrl(fromDisk?.fullUrlB) || safePublicHttpUrl(order?.instantSong?.fullUrlB || "");
    if (u0) tracksOut.push({ label: "Versão 1", url: u0, title });
    if (u1 && u1 !== u0) tracksOut.push({ label: "Versão 2", url: u1, title });
  }

  const primaryUrl = tracksOut[0]?.url;
  if (!primaryUrl) {
    return { error: "Arquivo não disponível.", status: 404 };
  }

  return {
    status: 200,
    body: {
      success: true,
      fullUrl: primaryUrl,
      fullUrlB: tracksOut[1]?.url || null,
      tracks: tracksOut,
      title,
      songId: songId || null,
    },
  };
}

const imageExtensions = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
};

function isValidEmail(email) {
  const e = cleanText(email);
  return Boolean(e) && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u.test(e) && !/^pendente@/iu.test(e);
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

async function saveInstantSongRecord(songId, payload) {
  await mkdir(instantSongsDir, { recursive: true });
  await writeFile(
    path.join(instantSongsDir, `${songId}.json`),
    JSON.stringify(payload, null, 2),
    "utf8"
  );
}

async function loadInstantSongRecord(songId) {
  try {
    const raw = await readFile(path.join(instantSongsDir, `${songId}.json`), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Prévia via proxy: envia o áudio completo (o player no browser limita a 50% do tempo).
 */
async function streamInstantPreviewToResponse(res, upstreamUrl) {
  const upstreamResp = await fetch(upstreamUrl);
  if (!upstreamResp.ok || !upstreamResp.body) {
    return false;
  }
  const ct = upstreamResp.headers.get("content-type") || "audio/mpeg";
  const cl = upstreamResp.headers.get("content-length");
  res.setHeader("Content-Type", ct);
  if (cl) res.setHeader("Content-Length", cl);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Robots-Tag", "noindex");

  const reader = upstreamResp.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) res.write(Buffer.from(value));
    }
  } catch (err) {
    if (!res.headersSent) throw err;
    return false;
  } finally {
    if (!res.writableEnded) res.end();
  }
  return true;
}

function instantTitleFromHistoria(historia) {
  const line = cleanText(historia).split(/\n/u)[0] || "Sua música";
  return line.length > 100 ? `${line.slice(0, 97)}…` : line;
}

function normalizeClientIp(raw) {
  if (!raw || typeof raw !== "string") return "unknown";
  const t = raw.trim();
  if (t.startsWith("::ffff:")) return t.slice(7).trim();
  return t;
}

function deliveryIsHttpImageUrl(raw) {
  const u = cleanText(raw || "");
  return Boolean(u && (u.startsWith("http://") || u.startsWith("https://")));
}

function deliveryPhotoEscHref(url) {
  return String(url || "").replace(/"/g, "&quot;");
}

/**
 * Em `deliveries/*.json` e no admin: `photoUrl` = letra (A), `photoUrlB` = arte (B).
 * Entregas antigas podem ter A/B invertidos — troque no JSON ou regenere a página.
 * Com as duas URLs, o slider e a miniatura do player mostram a arte primeiro.
 */
function deliveryPhotoLayout(photoUrlLetra, photoUrlArte) {
  const letra = cleanText(photoUrlLetra || "");
  const arte = cleanText(photoUrlArte || "");
  const letraOk = deliveryIsHttpImageUrl(letra);
  const arteOk = deliveryIsHttpImageUrl(arte);
  const hasTwo = letraOk && arteOk;
  const sliderFirst = hasTwo ? arte : letraOk ? letra : "";
  const sliderSecond = hasTwo ? letra : "";
  const playerThumb = sliderFirst || "";
  return { letra, arte, hasTwo, sliderFirst, sliderSecond, playerThumb };
}

const deliveryDlSvg =
  '<svg class="dl-asset__icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">\n' +
  '                                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v4"></path>\n' +
  "                                    <polyline points=\"7 10 12 15 17 10\"></polyline>\n" +
  '                                    <line x1="12" y1="15" x2="12" y2="3"></line>\n' +
  "                                </svg>";

/** Links discretos de download: só letra, ou arte + letra (arte primeiro). */
function deliveryHeroDownloadsHtml(photoUrlLetra, photoUrlArte) {
  const letra = cleanText(photoUrlLetra || "");
  const arte = cleanText(photoUrlArte || "");
  const letraOk = deliveryIsHttpImageUrl(letra);
  const arteOk = deliveryIsHttpImageUrl(arte);
  if (!letraOk) return "";
  const lh = deliveryPhotoEscHref(letra);
  const letraLink = `
                            <a href="${lh}" download="homenagem_letra.png" class="dl-asset dl-asset--lyrics" title="Baixar imagem da letra">
                                ${deliveryDlSvg}
                                <span>letra</span>
                            </a>`;
  if (!arteOk) return letraLink.trim();
  const ah = deliveryPhotoEscHref(arte);
  const arteLink = `
                            <a href="${ah}" download="homenagem_arte.png" class="dl-asset" title="Baixar arte">
                                ${deliveryDlSvg}
                                <span>arte</span>
                            </a>`;
  return (arteLink + letraLink).trim();
}

/** IP do pedido HTTP (honra proxy com trust proxy já ativado). */
function getInstantRequestIp(req) {
  const xffRaw = req.headers?.["x-forwarded-for"];
  const xff = typeof xffRaw === "string" ? xffRaw.split(",")[0] : "";
  const fromSocket = normalizeClientIp(req.socket?.remoteAddress || "");
  const fromForwarded = normalizeClientIp(xff);
  return fromForwarded || fromSocket || "unknown";
}

/** Prévias grátis por IP: só contam gerações dentro da janela (ex.: últimas 2 horas). */
function pruneInstantGenerationsByIp(byIp, now = Date.now()) {
  /** @type {Record<string, number[]>} */
  const out = {};
  if (!byIp || typeof byIp !== "object") return out;
  for (const [k, arr] of Object.entries(byIp)) {
    if (!Array.isArray(arr)) continue;
    const fresh = arr.filter((t) => typeof t === "number" && now - t < INSTANT_GEN_IP_WINDOW_MS);
    if (fresh.length) out[k] = fresh;
  }
  return out;
}

async function readInstantGenerationEventsByIp() {
  try {
    const raw = await readFile(instantGenIpCountsPath, "utf8");
    const j = JSON.parse(raw);
    if (j?.byIp && typeof j.byIp === "object") {
      return pruneInstantGenerationsByIp(j.byIp);
    }
    return {};
  } catch {
    return {};
  }
}

async function appendInstantGenerationForIp(ip) {
  await mkdir(ordersDir, { recursive: true });
  const now = Date.now();
  const byIp = await readInstantGenerationEventsByIp();
  const list = [...(byIp[ip] || []), now].filter((t) => now - t < INSTANT_GEN_IP_WINDOW_MS);
  byIp[ip] = list;
  await writeFile(instantGenIpCountsPath, JSON.stringify({ byIp }, null, 2), "utf8");
}

/** Faixas em `response.sunoData[]`: `audioUrl` / snake_case compat. */
function sunoTracksFromPayload(data) {
  const resp = data?.response;
  const list =
    Array.isArray(resp?.sunoData)
      ? resp.sunoData
      : Array.isArray(resp?.data)
        ? resp.data
        : [];
  /** @type {{ audioUrl: string, title: string }[]} */
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const url =
      typeof item.audioUrl === "string" && item.audioUrl.trim()
        ? item.audioUrl.trim()
        : typeof item.audio_url === "string" && item.audio_url.trim()
          ? item.audio_url.trim()
          : typeof item.streamAudioUrl === "string" && item.streamAudioUrl.trim()
            ? item.streamAudioUrl.trim()
            : "";
    if (!url) continue;
    out.push({
      audioUrl: url,
      title: typeof item.title === "string" ? cleanText(item.title) : "",
    });
  }
  return out.slice(0, 2);
}

const SUNO_MODEL = cleanText(process.env.SUNO_MODEL) || "V6_1";
const SUNO_SIMPLE_PROMPT_MAX = 3000;
const SUNO_STYLE_MAX = 1000;

/** Esperamos SUCCESS para recuperar as duas faixas da tarefa. */
async function pollSunoUntilSuccessTracks(taskId, apiKey) {
  const base = cleanText(process.env.SUNO_API_BASE) || "https://api.sunoapi.org";
  const maxMs = 8 * 60 * 1000;
  const start = Date.now();
  const headers = { Authorization: `Bearer ${apiKey}` };

  const failStatuses = new Set([
    "FAILED",
    "ERROR",
    "CREATE_TASK_FAILED",
    "GENERATE_AUDIO_FAILED",
    "CALLBACK_EXCEPTION",
    "SENSITIVE_WORD_ERROR",
  ]);

  while (Date.now() - start < maxMs) {
    await new Promise((r) => setTimeout(r, 6000));
    const resp = await fetch(
      `${base}/api/v1/generate/record-info?taskId=${encodeURIComponent(taskId)}`,
      { headers },
    );
    const json = await resp.json();
    if (json.code !== 200) {
      throw new Error(json.msg || "suno_status_error");
    }
    const payload = json.data;
    const status = payload?.status;

    if (failStatuses.has(status)) {
      throw new Error(
        `suno_failed:${status}:${payload?.errorMessage || payload?.errorCode || ""}`,
      );
    }

    if (status === "SUCCESS") {
      const tracks = sunoTracksFromPayload(payload);
      if (!tracks.length) {
        console.warn("[Suno] SUCCESS sem faixas; response keys:", payload?.response && Object.keys(payload.response));
        throw new Error("suno_no_audio");
      }
      return tracks;
    }
  }

  throw new Error("suno_timeout");
}

async function generateWithSuno({ prompt, style }) {
  const apiKey = cleanText(process.env.SUNO_API_KEY);
  if (!apiKey) return null;

  const base = cleanText(process.env.SUNO_API_BASE) || "https://api.sunoapi.org";
  const callBackUrl =
    cleanText(process.env.SUNO_CALLBACK_URL) ||
    `${cleanText(process.env.PUBLIC_SITE_URL) || "https://hmusical.com.br"}/api/suno-callback-ignore`;

  // No modo simples a IA cria a letra a partir da história. O estilo vai em campo próprio.
  const genResp = await fetch(`${base}/api/v1/generate`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt,
      style,
      customMode: false,
      instrumental: false,
      model: SUNO_MODEL,
      callBackUrl,
    }),
  });

  const genJson = await genResp.json();
  if (genJson.code !== 200 || !genJson.data?.taskId) {
    throw new Error(genJson.msg || "suno_generate_failed");
  }

  const tracks = await pollSunoUntilSuccessTracks(genJson.data.taskId, apiKey);
  const fallbackTitle = instantTitleFromHistoria(prompt);
  return {
    taskId: cleanText(genJson.data.taskId),
    tracks: tracks.map((t, i) => ({
      audioUrl: t.audioUrl,
      title: cleanText(t.title) || `${fallbackTitle} · v${i + 1}`,
    })),
  };
}

function escapeHtml(value) {
  return cleanText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function diskResolveTrackUrl(disk, trackIndex) {
  if (!disk) return "";
  const rows = Array.isArray(disk.tracks) ? disk.tracks : [];
  const row = rows[trackIndex];
  const fromRow =
    row?.audioUrl && safePublicHttpUrl(row.audioUrl) ? row.audioUrl.trim() : "";
  if (fromRow) return fromRow;
  if (trackIndex === 0) {
    return safePublicHttpUrl(disk.fullUrl) ? disk.fullUrl.trim() : "";
  }
  if (trackIndex === 1) {
    return safePublicHttpUrl(disk.fullUrlB) ? disk.fullUrlB.trim() : "";
  }
  return "";
}

function diskHasPlayableUrls(disk) {
  return Boolean(diskResolveTrackUrl(disk, 0));
}

async function recoverInstantSongFromSuno(songId, sunoTaskId, existingDisk = null) {
  const apiKey = cleanText(process.env.SUNO_API_KEY);
  const taskId = cleanText(sunoTaskId);
  if (!apiKey || !taskId) return null;
  try {
    const tracks = await pollSunoUntilSuccessTracks(taskId, apiKey);
    if (!tracks.length) return null;
    const previewToken =
      cleanText(existingDisk?.previewToken) || randomBytes(32).toString("hex");
    const payload = {
      ...(existingDisk || {}),
      songId,
      status: "ready",
      sunoTaskId: taskId,
      previewToken,
      prontoEm: new Date().toISOString(),
      tracks: tracks.map((t, i) => ({
        label: `Versão ${i + 1}`,
        audioUrl: t.audioUrl,
        title: t.title,
      })),
      fullUrl: tracks[0]?.audioUrl,
      fullUrlB: tracks[1]?.audioUrl ?? null,
      title:
        cleanText(tracks[0]?.title) ||
        cleanText(existingDisk?.title) ||
        instantTitleFromHistoria(existingDisk?.historia || ""),
    };
    await saveInstantSongRecord(songId, payload);
    console.log(`[instant] Recuperada do Suno: ${songId}`);
    return payload;
  } catch (err) {
    console.warn("[instant] Falha ao recuperar do Suno:", err?.message || err);
    return null;
  }
}

async function loadInstantSongRecordResolved(songId, { sunoTaskId = "" } = {}) {
  let disk = await loadInstantSongRecord(songId);
  const taskId = cleanText(sunoTaskId) || cleanText(disk?.sunoTaskId);
  if (!diskHasPlayableUrls(disk) && taskId) {
    disk = await recoverInstantSongFromSuno(songId, taskId, disk);
  }
  return disk;
}

function safePublicHttpUrl(raw) {
  if (typeof raw !== "string") return "";
  try {
    const u = new URL(raw.trim());
    if (u.protocol === "http:" || u.protocol === "https:") return u.href;
  } catch {
    /* URL inválida */
  }
  return "";
}

function getExpirationDate() {
  const date = new Date();
  date.setFullYear(date.getFullYear() + 1);
  const day = date.getDate();
  const monthNames = [
    "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
    "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"
  ];
  const month = monthNames[date.getMonth()];
  const year = date.getFullYear();
  return `${day} de ${month} de ${year}`;
}


async function savePhoto(orderId, photo) {
  if (!photo || !photo.conteudo) {
    return null;
  }

  const extension = imageExtensions[photo.tipo];

  if (!extension) {
    throw new Error("invalid_photo_type");
  }

  await mkdir(uploadsDir, { recursive: true });

  const fileName = `${orderId}${extension}`;
  const filePath = path.join(uploadsDir, fileName);
  const buffer = Buffer.from(photo.conteudo, "base64");

  await writeFile(filePath, buffer);

  return {
    nomeOriginal: cleanText(photo.nome),
    tipo: photo.tipo,
    arquivo: path.relative(ordersDir, filePath),
  };
}

async function sendCustomerConfirmationEmail(order) {
  if (!order.cliente.email) return false;
  const isInstant = order.tipoPedido === "instantaneo" && order.instantSong?.fullUrl;

  const subject = isInstant
    ? `Download liberado! 🎵 Sua música está pronta — História Musical`
    : `Obra em produção! ❤️ Recebemos seu pedido na História Musical`;

  if (isInstant) {
    if (!isValidEmail(order.cliente.email)) {
      return false;
    }
    const dl = safePublicHttpUrl(order.instantSong.fullUrl);
    const dl2 = safePublicHttpUrl(order.instantSong.fullUrlB || "");
    if (!dl) return false;
    const secondBtn =
      dl2 && dl2 !== dl
        ? `
      <p style="text-align:center; margin: 14px 0 0;">
        <a href="${escapeHtml(dl2)}" style="display:inline-block; background:#0f766e; color:#fff; padding:18px 28px; text-decoration:none; border-radius:10px; font-weight:bold; font-size:18px;">
          Baixar Versão 2 (MP3)
        </a>
      </p>`
        : "";
    const htmlInstant = `
    <div style="font-family: sans-serif; line-height: 1.6; color: #16120f; max-width: 600px; margin: 0 auto; border: 1px solid #eee; padding: 24px; border-radius: 12px;">
      <div style="text-align: center; margin-bottom: 20px;">
         <div style="background: #b94f37; color: white; width: 40px; height: 40px; line-height: 40px; border-radius: 50%; display: inline-block; font-weight: bold; font-size: 20px;">H</div>
         <h2 style="margin-top: 10px;">História Musical</h2>
      </div>
      <h1 style="color: #b94f37; text-align: center; font-size: 26px;">Pagamento confirmado</h1>
      <p style="font-size: 17px;">Olá!</p>
      <p style="font-size: 17px;">Suas músicas estão prontas. Toque nos botões abaixo para baixar os arquivos MP3 e salvar no celular ou computador.</p>
      <p style="text-align:center; margin: 28px 0 0;">
        <a href="${escapeHtml(dl)}" style="display:inline-block; background:#b94f37; color:#fff; padding:18px 28px; text-decoration:none; border-radius:10px; font-weight:bold; font-size:18px;">
          Baixar Versão 1 (MP3)
        </a>
      </p>${secondBtn}
      <p style="font-size: 15px; color: #555; margin-top: 28px;">Dica: salve os arquivos agora. Se não achar este e-mail, olhe também na pasta de spam ou lixo eletrônico.</p>
      <p style="font-size: 14px; color: #777;">Dúvidas? contato@hmusical.com.br</p>
    </div>`;
    try {
      if (!resend) return false;
      const info = await resend.emails.send({
        from: "História Musical <noreply@hmusical.com.br>",
        to: order.cliente.email,
        subject: "Suas músicas estão prontas — História Musical",
        html: htmlInstant,
      });
      console.log("CONFIRMAÇÃO INSTANTÂNEO:", info);
      return true;
    } catch (err) {
      console.error("Erro ao enviar confirmação instantânea:", err);
      return false;
    }
  }

  const html = `
    <div style="font-family: sans-serif; line-height: 1.6; color: #16120f; max-width: 600px; margin: 0 auto; border: 1px solid #eee; padding: 20px; border-radius: 10px;">
      <div style="text-align: center; margin-bottom: 20px;">
         <div style="background: #b94f37; color: white; width: 40px; height: 40px; line-height: 40px; border-radius: 50%; display: inline-block; font-weight: bold; font-size: 20px; text-align: center;">H</div>
         <h2 style="margin-top: 10px;">História Musical</h2>
      </div>
      
      <h1 style="color: #b94f37; text-align: center;">Obrigado pelo seu pedido ❤️</h1>
      
      <p>Olá, <strong>${escapeHtml(order.cliente.nome)}</strong>!</p>
      
      <p>
        Recebemos o seu pedido na <strong>História Musical</strong>
        e o pagamento foi confirmado com sucesso.
      </p>

      <p>
        Agora vamos começar a produção da sua música personalizada com base
        nas informações que você nos enviou. Nossa equipe vai cuidar de cada detalhe para que o resultado seja emocionante.
      </p>

      <p style="font-size: 18px; font-weight: bold; text-align: center; color: #0f766e; margin: 30px 0;">
        Em breve você receberá sua homenagem pronta ❤️
      </p>

      <div style="background: #f4efe4; padding: 15px; border-radius: 8px; margin-top: 20px;">
        <p style="margin: 0; font-size: 14px;"><strong>Resumo do Pedido:</strong></p>
        <p style="margin: 5px 0 0; font-size: 14px;">Plano: ${escapeHtml(order.plano)}</p>
        <p style="margin: 2px 0 0; font-size: 14px;">ID: ${escapeHtml(order.id)}</p>
      </div>

      <p style="margin-top: 30px; text-align: center;">
        Obrigado por confiar na História Musical.<br>
        <strong>Equipe H.M</strong>
      </p>
    </div>
  `;

  try {
    if (!resend) {
      console.warn("Tentativa de enviar e-mail de confirmação sem chave API Resend.");
      return false;
    }
    const info = await resend.emails.send({
      from: "História Musical <noreply@hmusical.com.br>",
      to: order.cliente.email,
      subject,
      html,
    });
    console.log("CONFIRMAÇÃO ENVIADA PARA O CLIENTE:", info);
    return true;
  } catch (err) {
    console.error("ERRO AO ENVIAR CONFIRMAÇÃO PARA CLIENTE:", err);
    return false;
  }
}

async function sendOrderEmail(order) {
  const subject = `[PAGO] Novo pedido ${order.plano} - ${order.cliente.nome || order.id}`;

  const html = `
    <h1>Pagamento Confirmado!</h1>
    <p>O cliente concluiu o pagamento do pedido abaixo.</p>
    <hr />
    <p><strong>ID:</strong> ${escapeHtml(order.id)}</p>
    <p><strong>Plano:</strong> ${escapeHtml(order.plano)}</p>
    <p><strong>Valor:</strong> R$ ${(order.valorCentavos / 100).toFixed(2).replace(".", ",")}</p>
    ${order.cupom ? `<p><strong>Cupom:</strong> ${escapeHtml(order.cupom)}</p>` : ""}
    <p><strong>Origem:</strong> ${escapeHtml(order.origem || "não identificada (acesso direto ou sem marcação)")}</p>
    <hr />
    <p><strong>Nome:</strong> ${escapeHtml(order.cliente.nome)}</p>
    <p><strong>WhatsApp:</strong> ${escapeHtml(order.cliente.whatsapp)}</p>
    <p><strong>E-mail do cliente:</strong> ${escapeHtml(order.cliente.email || "Não informado")}</p>
    <p><strong>Ocasião:</strong> ${escapeHtml(order.detalhes.ocasiao)}</p>
    <p><strong>Estilo:</strong> ${escapeHtml(order.detalhes.estilo)}</p>
    <p><strong>História:</strong></p>
    <p>${escapeHtml(order.detalhes.historia).replaceAll("\n", "<br />")}</p>
    ${
      order.instantSong?.fullUrl
        ? `<p><strong>Versão 1 (MP3):</strong> ${escapeHtml(safePublicHttpUrl(order.instantSong.fullUrl) ? order.instantSong.fullUrl : "URL inválida")}</p>`
        : ""
    }
    ${
      order.instantSong?.fullUrlB
        ? `<p><strong>Versão 2 (MP3):</strong> ${escapeHtml(safePublicHttpUrl(order.instantSong.fullUrlB) ? order.instantSong.fullUrlB : "")}</p>`
        : ""
    }
    <p>${order.foto ? "A foto foi enviada em anexo." : "Sem foto anexada."}</p>
  `;

  const attachments = [];
  if (order.foto) {
    const photoPath = path.join(ordersDir, order.foto.arquivo);
    try {
      // Read file as base64 for Resend
      const content = await readFile(photoPath, "base64");
      attachments.push({
        filename: order.foto.nomeOriginal || path.basename(photoPath),
        content: content,
      });
    } catch (e) {
      console.warn("Failed to read photo for email attachment:", e);
    }
  }

  try {
    if (!resend) {
      console.warn("Tentativa de enviar e-mail de pedido sem chave API Resend.");
      return false;
    }
    const info = await resend.emails.send({
      from: "História Musical <noreply@hmusical.com.br>",
      to: emailTo,
      subject,
      html,
      attachments,
    });

    console.log("EMAIL ENVIADO APÓS PAGAMENTO:", info);
    return true;
  } catch (err) {
    console.error("ERRO REAL DO EMAIL NO WEBHOOK:", err);
    return false;
  }
}


app.post("/create-checkout", async (req, res) => {
  const { nome, whatsapp, email, ocasiao, estilo, historia, pacote, foto } = req.body;

  if (!prices[pacote]) {
    return res.status(400).json({ error: "Plano inválido" });
  }

  try {
    await mkdir(ordersDir, { recursive: true });

    const orderId = randomUUID();
    const savedPhoto = await savePhoto(orderId, foto);
    const siteUrl = req.headers.origin || "https://hmusical.com.br";
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "payment",
      allow_promotion_codes: true,
      line_items: [
        {
          price_data: {
            currency: "brl",
            product_data: {
              name: `Pacote ${planNames[pacote]}`
            },
            unit_amount: prices[pacote]
          },
          quantity: 1
        }
      ],
      success_url: req.body.redirectUrl || `${siteUrl}/sucesso.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/cancelado.html`,
      metadata: {
        orderId,
      }
    });

    const order = {
      id: orderId,
      criadoEm: new Date().toISOString(),
      stripeSessionId: session.id,
      status: "checkout_criado",
      pacote,
      plano: planNames[pacote],
      valorCentavos: prices[pacote],
      cliente: {
        nome: cleanText(nome),
        whatsapp: cleanText(whatsapp),
        email: cleanText(email),
      },
      detalhes: {
        ocasiao: cleanText(ocasiao),
        estilo: cleanText(estilo),
        historia: cleanText(historia),
      },
      foto: savedPhoto,
    };

    await writeFile(
      path.join(ordersDir, `${orderId}.json`),
      JSON.stringify(order, null, 2),
      "utf8"
    );

    res.json({ url: session.url, orderId });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erro ao criar checkout" });
  }
});

app.get("/api/presente-natal", (req, res) => {
  res.set("Cache-Control", "no-store").json(christmasGift(req.query.abrir === "1"));
});

/** Checkout apenas para fluxo instantâneo, com música já gerada no servidor. */
app.post("/create-checkout-session", async (req, res) => {
  if (!stripe) {
    return res.status(503).json({ error: "Pagamentos indisponíveis." });
  }

  const plan = cleanText(req.body?.plan);
  const clientData = req.body?.clientData || {};
  const redirectUrlRaw = cleanText(req.body?.redirectUrl);
  const instantSong = req.body?.instantSong || {};
  const clientEmail = cleanText(clientData.email).toLowerCase();

  if (plan !== "essencial") {
    return res.status(400).json({ error: "Plano inválido para esta sessão." });
  }
  if (!isValidEmail(clientEmail)) {
    return res.status(400).json({ error: "Informe um e-mail válido para receber as músicas." });
  }

  const resolved = await resolveInstantCheckoutSong(instantSong);
  if (resolved.error) {
    return res.status(resolved.status || 400).json({ error: resolved.error });
  }
  const { songId, disk, resolvedFullUrl, resolvedSecondUrl, titleFromDisk } = resolved;

  const pacote = "essencial";

  try {
    await mkdir(ordersDir, { recursive: true });

    const orderId = randomUUID();
    const originBase = (
      req.headers.origin ||
      cleanText(process.env.PUBLIC_SITE_URL) ||
      "http://localhost:3000"
    ).replace(/\/$/, "");

    let successTarget = redirectUrlRaw;
    if (!successTarget) {
      return res.status(400).json({ error: "URL de retorno obrigatória." });
    }
    if (!/^https?:\/\//iu.test(successTarget)) {
      successTarget = successTarget.startsWith("/")
        ? `${originBase}${successTarget}`
        : `${originBase}/${successTarget}`;
    }
    const successUrl = successTarget.includes("?")
      ? `${successTarget}&session_id={CHECKOUT_SESSION_ID}`
      : `${successTarget}?session_id={CHECKOUT_SESSION_ID}`;
    const cancelTarget = `${originBase}/cancelado.html`;

    const price = instantPrice(req.body?.cupom);
    if (price.error) return res.status(400).json(price);
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      integration_identifier: "hmusical-download-isyhykhb",
      allow_promotion_codes: !price.cupom,
      customer_email: clientEmail,
      line_items: [
        {
          price_data: {
            currency: "brl",
            product_data: {
              name: `${planNames[pacote]}${
                resolvedSecondUrl && resolvedSecondUrl !== resolvedFullUrl
                  ? ` · 2 versões MP3`
                  : ` · MP3`
              }`,
              ...(price.cupom && { description: `Cupom ${price.cupom} aplicado` }),
            },
            unit_amount: price.valorCentavos,
          },
          quantity: 1,
        },
      ],
      success_url: successUrl,
      cancel_url: cancelTarget,
      metadata: { orderId, ...(price.cupom && { cupom: price.cupom }) },
    });

    const order = {
      id: orderId,
      criadoEm: new Date().toISOString(),
      stripeSessionId: session.id,
      paymentMethod: "card",
      status: "checkout_criado",
      tipoPedido: "instantaneo",
      pacote,
      plano: planNames[pacote],
      ...price,
      origem: cleanOrigin(req.body?.origem),
      cliente: {
        nome: cleanText(clientData.nome) || "Cliente",
        whatsapp: cleanText(clientData.whatsapp),
        email: clientEmail,
      },
      detalhes: {
        ocasiao: cleanText(clientData.ocasiao),
        estilo: cleanText(clientData.estilo),
        historia: cleanText(clientData.historia),
      },
      foto: null,
      instantSong: buildInstantSongOrderFields({
        songId,
        disk,
        resolvedFullUrl,
        resolvedSecondUrl,
        titleFromDisk,
        instantSong,
        clientData,
      }),
    };

    await saveOrder(order);

    res.json({ url: session.url, orderId, valorCentavos: price.valorCentavos });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erro ao criar sessão de pagamento." });
  }
});

/** PIX via Mercado Pago — gerador instantâneo */
app.post("/api/create-pix-charge", async (req, res) => {
  if (!mercadoPagoAccessToken) {
    return res.status(503).json({ error: "PIX temporariamente indisponível. Tente cartão ou fale conosco." });
  }

  const plan = cleanText(req.body?.plan);
  const clientData = req.body?.clientData || {};
  const instantSong = req.body?.instantSong || {};
  const clientEmail = cleanText(clientData.email).toLowerCase();

  if (plan !== "essencial") {
    return res.status(400).json({ error: "Plano inválido para esta sessão." });
  }
  if (!isValidEmail(clientEmail)) {
    return res.status(400).json({ error: "Informe um e-mail válido para receber as músicas." });
  }

  const resolved = await resolveInstantCheckoutSong(instantSong);
  if (resolved.error) {
    return res.status(resolved.status || 400).json({ error: resolved.error });
  }
  const { songId, disk, resolvedFullUrl, resolvedSecondUrl, titleFromDisk } = resolved;
  const pacote = "essencial";
  const orderId = randomUUID();
  const price = instantPrice(req.body?.cupom);
  if (price.error) return res.status(400).json(price);
  const description =
    resolvedSecondUrl && resolvedSecondUrl !== resolvedFullUrl
      ? `${planNames[pacote]} · 2 versões MP3`
      : `${planNames[pacote]} · MP3`;

  try {
    const mpPayment = await createMercadoPagoPixPayment({
      orderId,
      amountReais: price.valorCentavos / 100,
      description: price.cupom ? `${description} · Cupom ${price.cupom}` : description,
      payerEmail: clientEmail,
    });

    const tx = mpPayment?.point_of_interaction?.transaction_data || {};
    const copiaCola = cleanText(tx.qr_code);
    const qrCodeBase64 = cleanText(tx.qr_code_base64);
    if (!copiaCola && !qrCodeBase64) {
      console.error("PIX sem QR/código:", mpPayment?.id, mpPayment?.status);
      return res.status(502).json({ error: "Não foi possível gerar o PIX. Tente novamente." });
    }

    const order = {
      id: orderId,
      criadoEm: new Date().toISOString(),
      paymentMethod: "pix",
      mercadopagoPaymentId: String(mpPayment.id),
      status: "checkout_criado",
      tipoPedido: "instantaneo",
      pacote,
      plano: planNames[pacote],
      ...price,
      origem: cleanOrigin(req.body?.origem),
      cliente: {
        nome: cleanText(clientData.nome) || "Cliente",
        whatsapp: cleanText(clientData.whatsapp),
        email: clientEmail,
      },
      detalhes: {
        ocasiao: cleanText(clientData.ocasiao) || "Geração instantânea",
        estilo: cleanText(clientData.estilo),
        historia: cleanText(clientData.historia),
      },
      foto: null,
      instantSong: buildInstantSongOrderFields({
        songId,
        disk,
        resolvedFullUrl,
        resolvedSecondUrl,
        titleFromDisk,
        instantSong,
        clientData,
      }),
    };

    await saveOrder(order);

    res.json({
      orderId,
      paymentId: String(mpPayment.id),
      valorCentavos: price.valorCentavos,
      qrCodeBase64,
      copiaCola,
      expiresAt: mpPayment.date_of_expiration || null,
      status: mapMpStatusToPixStatus(mpPayment.status),
      email: clientEmail,
    });
  } catch (err) {
    console.error("create-pix-charge:", err);
    res.status(500).json({
      error:
        err?.message === "mp_token_missing"
          ? "PIX temporariamente indisponível."
          : "Erro ao gerar PIX. Tente novamente ou use cartão.",
    });
  }
});

app.get("/api/pix-status/:orderId", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const orderId = cleanText(req.params.orderId);
  if (!orderId) {
    return res.status(400).json({ error: "Pedido inválido.", status: "failed" });
  }

  try {
    const order = await loadOrderById(orderId);
    if (!order || order.tipoPedido !== "instantaneo") {
      return res.status(404).json({ error: "Pedido não encontrado.", status: "failed" });
    }
    if (order.status === "pago") {
      return res.json({ status: "paid", orderId, purchase: purchaseEvent(order) });
    }

    const paymentId = cleanText(String(order.mercadopagoPaymentId || ""));
    if (!paymentId) {
      return res.json({ status: "pending", orderId });
    }

    const mpPayment = await fetchMercadoPagoPayment(paymentId);
    if (!mpPayment) {
      return res.json({ status: "pending", orderId });
    }

    const pixStatus = mapMpStatusToPixStatus(mpPayment.status);
    if (pixStatus === "paid") {
      const paid = await markOrderPaid(orderId, pixConfirmation(mpPayment));
      return res.json({ status: "paid", orderId, purchase: purchaseEvent(paid?.order) });
    }

    return res.json({ status: pixStatus, orderId });
  } catch (err) {
    console.error("pix-status:", err);
    res.status(500).json({ error: "Erro ao consultar PIX.", status: "pending" });
  }
});

app.post("/webhook/mercadopago", express.json(), async (req, res) => {
  try {
    const body = req.body || {};
    let paymentId =
      cleanText(String(body?.data?.id || "")) ||
      cleanText(String(body?.id || "")) ||
      cleanText(typeof req.query?.["data.id"] === "string" ? req.query["data.id"] : "") ||
      cleanText(typeof req.query?.id === "string" ? req.query.id : "");

    const topic = cleanText(String(body?.type || body?.action || req.query?.type || req.query?.topic || ""));
    if (topic && !/payment/i.test(topic) && paymentId && topic !== "payment") {
      // still try if we have an id
    }

    if (!paymentId) {
      return res.status(200).json({ received: true });
    }

    const mpPayment = await fetchMercadoPagoPayment(paymentId);
    if (!mpPayment) {
      return res.status(200).json({ received: true });
    }

    if (mapMpStatusToPixStatus(mpPayment.status) !== "paid") {
      return res.status(200).json({ received: true });
    }

    const orderId = cleanText(String(mpPayment.external_reference || ""));
    if (orderId) {
      await markOrderPaid(orderId, pixConfirmation(mpPayment));
    }
  } catch (err) {
    console.error("webhook/mercadopago:", err);
  }
  res.status(200).json({ received: true });
});

// Os pacotes especiais também passam pelo Stripe, mas não têm download instantâneo.
app.get("/api/checkout-confirmation", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const id = cleanText(req.query.session_id);
  if (!stripe || !/^cs_(live|test)_[a-zA-Z0-9_]+$/.test(id)) {
    return res.status(400).json({ paid: false });
  }
  try {
    const session = await stripe.checkout.sessions.retrieve(id);
    const order = session.metadata?.orderId && await loadOrderById(session.metadata.orderId);
    if (!order || order.stripeSessionId !== id || session.payment_status !== "paid") {
      return res.status(403).json({ paid: false });
    }
    res.json({ paid: true, purchase: purchaseEvent(order, session) });
  } catch {
    res.status(502).json({ paid: false });
  }
});

app.get("/api/instant-paid-download", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const sessionId = typeof req.query.session_id === "string" ? req.query.session_id.trim() : "";
  const orderIdQ = typeof req.query.order_id === "string" ? req.query.order_id.trim() : "";

  try {
    let order = null;
    let session = null;

    if (orderIdQ) {
      order = await loadOrderById(orderIdQ);
      if (!order) {
        return res.status(404).json({ error: "Pedido não encontrado." });
      }
      if (order.status !== "pago") {
        const paymentId = cleanText(String(order.mercadopagoPaymentId || ""));
        if (paymentId) {
          const mpPayment = await fetchMercadoPagoPayment(paymentId);
          if (mpPayment && mapMpStatusToPixStatus(mpPayment.status) === "paid") {
            const marked = await markOrderPaid(orderIdQ, pixConfirmation(mpPayment));
            order = marked?.order || order;
          }
        }
      }
      if (order.status !== "pago") {
        return res.status(403).json({ error: "Pagamento ainda não confirmado." });
      }
    } else if (sessionId) {
      if (!stripe) {
        return res.status(400).json({ error: "Sessão inválida." });
      }
      session = await stripe.checkout.sessions.retrieve(sessionId);
      if (session.payment_status !== "paid") {
        return res.status(403).json({ error: "Pagamento ainda não confirmado." });
      }
      const orderId = typeof session.metadata?.orderId === "string" ? session.metadata.orderId : "";
      if (!orderId) {
        return res.status(404).json({ error: "Pedido não encontrado." });
      }
      order = await loadOrderById(orderId);
      if (!order) {
        return res.status(404).json({ error: "Pedido não encontrado." });
      }
    } else {
      return res.status(400).json({ error: "Sessão inválida." });
    }

    const result = await buildInstantPaidDownloadJson(order);
    if (result.error) {
      return res.status(result.status || 404).json({ error: result.error });
    }
    res.json({ ...result.body, purchase: purchaseEvent(order, session) });
  } catch (err) {
    console.error("instant-paid-download:", err);
    res.status(500).json({ error: "Não foi possível validar o pagamento." });
  }
});
// New Delivery Generation Endpoint (Saves JSON instead of HTML)
app.post("/api/generate-delivery", async (req, res) => {
  try {
    const { clientName, songTitle, lyrics, photoUrl, photoUrlB, songNames, songUrls } = req.body;

    if (!clientName || !songTitle || !lyrics || !songUrls) {
      return res.status(400).json({ error: "Dados incompletos" });
    }

    const letraIn = cleanText(photoUrl || "");
    const arteIn = cleanText(photoUrlB || "");
    const letraOk = deliveryIsHttpImageUrl(letraIn);
    const arteOk = deliveryIsHttpImageUrl(arteIn);
    if (letraIn && !letraOk) {
      return res.status(400).json({
        error: "A URL da imagem da letra (A) precisa começar com http:// ou https://",
      });
    }
    if (arteIn && !arteOk) {
      return res.status(400).json({
        error: "A URL da arte (B) precisa começar com http:// ou https://",
      });
    }
    if (arteOk && !letraOk) {
      return res.status(400).json({
        error:
          "A URL da imagem da letra (A) é obrigatória. A arte (B) é opcional e não pode ser enviada sem a letra.",
      });
    }

    await mkdir(deliveriesDataDir, { recursive: true });

    const deliveryData = {
      clientName,
      songTitle,
      lyrics,
      photoUrl: letraIn,
      photoUrlB: arteIn,
      expirationDate: getExpirationDate(),
      songs: []
    };

    // Ensure they are arrays (express-fileupload handles multiple same-name fields as array)
    const urls = Array.isArray(songUrls) ? songUrls : [songUrls];
    const names = Array.isArray(songNames) ? songNames : [songNames];

    for (let i = 0; i < urls.length; i++) {
      if (urls[i] && urls[i].trim() !== "") {
        deliveryData.songs.push({
          url: urls[i],
          name: names[i] || `Versão ${i + 1}`
        });
      }
    }

    // Save JSON data
    const dataFilePath = path.join(deliveriesDataDir, `${clientName}.json`);
    await writeFile(dataFilePath, JSON.stringify(deliveryData, null, 2), "utf8");

    res.json({ success: true, url: `/entrega/${clientName}` });
  } catch (err) {
    console.error("Erro ao gerar entrega:", err);
    res.status(500).json({ error: "Erro interno ao gerar entrega" });
  }
});

function isInstantSongReady(disk) {
  if (!disk) return false;
  if (disk.status === "ready") return true;
  if (disk.status === "processing" || disk.status === "failed") return false;
  return Boolean(
    safePublicHttpUrl(disk.fullUrl) ||
      (Array.isArray(disk.tracks) && disk.tracks.some((t) => safePublicHttpUrl(t?.audioUrl))),
  );
}

function buildInstantReadyPayload(disk) {
  const songId = cleanText(disk.songId);
  const title = cleanText(disk.title) || instantTitleFromHistoria(disk.historia);
  const token = cleanText(disk.previewToken);
  const sunoTaskId = cleanText(disk.sunoTaskId);
  const rows = Array.isArray(disk.tracks) ? disk.tracks : [];
  const v0 = rows[0];
  const v1 = rows[1];
  const qBase = (i) => {
    let url = `/api/instant-preview?songId=${encodeURIComponent(songId)}&i=${i}&token=${encodeURIComponent(token)}`;
    if (sunoTaskId) url += `&taskId=${encodeURIComponent(sunoTaskId)}`;
    return url;
  };

  return {
    success: true,
    status: "ready",
    songId,
    sunoTaskId: sunoTaskId || undefined,
    title,
    tracks: [
      {
        label: "Versão 1",
        previewUrl: qBase(0),
        title: v0?.title || title,
      },
      ...(v1 || safePublicHttpUrl(disk.fullUrlB)
        ? [
            {
              label: "Versão 2",
              previewUrl: qBase(1),
              title: v1?.title || title,
            },
          ]
        : []),
    ],
  };
}

async function saveInstantSongProcessing(songId, historia, previewToken) {
  await saveInstantSongRecord(songId, {
    songId,
    status: "processing",
    historia: cleanText(historia),
    criadoEm: new Date().toISOString(),
    previewToken: cleanText(previewToken),
  });
}

async function persistInstantSongRecord(songId, historia, trackList, previewToken, sunoTaskId = "") {
  const t0 = trackList[0];
  const t1 = trackList[1];
  await saveInstantSongRecord(songId, {
    songId,
    status: "ready",
    historia: cleanText(historia),
    criadoEm: new Date().toISOString(),
    previewToken: cleanText(previewToken),
    sunoTaskId: cleanText(sunoTaskId),
    prontoEm: new Date().toISOString(),
    tracks: trackList.map((t, i) => ({
      label: `Versão ${i + 1}`,
      audioUrl: t.audioUrl,
      title: t.title,
    })),
    fullUrl: t0?.audioUrl,
    fullUrlB: t1?.audioUrl ?? null,
    title: t0?.title || instantTitleFromHistoria(historia),
  });
}

async function executeInstantGenerationJob(songId, { descricao, prompt, style }, requestIp) {
  const previewToken = randomBytes(32).toString("hex");
  try {
    const disk = await loadInstantSongRecord(songId);
    const token = cleanText(disk?.previewToken) || previewToken;
    if (!cleanText(disk?.previewToken)) {
      await saveInstantSongProcessing(songId, descricao, token);
    }

    /** @type {{ audioUrl: string, title: string }[]} */
    let trackPairs = [];
    let sunoTaskId = "";

    const sunoResult = await generateWithSuno({ prompt, style }).catch((e) => {
      console.warn("Suno falhou ou indisponível, usando fallback de demonstração:", e?.message || e);
      return null;
    });

    if (sunoResult?.tracks?.length) {
      trackPairs = sunoResult.tracks;
      sunoTaskId = cleanText(sunoResult.taskId);
    } else if (!cleanText(process.env.SUNO_API_KEY)) {
      console.warn("[instant] SUNO_API_KEY ausente — defina no .env ou nas variáveis do servidor.");
      console.log(`Gerando música (demo): — ${descricao.slice(0, 40)}…`);
      await new Promise((r) => setTimeout(r, 2000));
      const demo =
        "https://res.cloudinary.com/dc48hzb6b/video/upload/v1778091333/Dona_Teresa_u4rkas.mp3";
      trackPairs = [
        { audioUrl: demo, title: "Demo · Versão 1 (adicione SUNO_API_KEY)" },
        { audioUrl: demo, title: "Demo · Versão 2 (mesmo áudio exemplo)" },
      ];
    } else {
      throw new Error("suno_unavailable");
    }

    await persistInstantSongRecord(songId, descricao, trackPairs.slice(0, 2), token, sunoTaskId);
    await appendInstantGenerationForIp(requestIp).catch(() => {});
    console.log(`[instant] Pronta: ${songId}`);
  } catch (err) {
    console.error(`[instant] Falhou ${songId}:`, err);
    const disk = await loadInstantSongRecord(songId);
    await saveInstantSongRecord(songId, {
      ...(disk || {}),
      songId,
      status: "failed",
      historia: cleanText(descricao),
      error: err?.message?.startsWith?.("suno_")
        ? "Não foi possível gerar com o Suno. Tente de novo em instantes."
        : "Falha ao gerar música. Tente novamente.",
      falhouEm: new Date().toISOString(),
    });
  }
}

// Opcional: o Suno (sunoapi.org) pode disparar webhook — respondemos para evitar timeouts do lado deles
app.all("/api/suno-callback-ignore", (_req, res) => res.status(204).end());

/** Prévia de áudio via proxy (player no browser limita a 50% do tempo). */
app.get("/api/instant-preview", async (req, res) => {
  const songId = cleanText(typeof req.query.songId === "string" ? req.query.songId : "");
  const token = cleanText(typeof req.query.token === "string" ? req.query.token : "");
  const taskIdQ = cleanText(typeof req.query.taskId === "string" ? req.query.taskId : "");
  const idxRaw = typeof req.query.i === "string" ? req.query.i.trim() : "0";
  const trackIndex = idxRaw === "1" ? 1 : 0;

  if (!songId || !token) {
    return res.status(400).type("text/plain").send("Parâmetros inválidos.");
  }

  let disk = await loadInstantSongRecord(songId);
  if (!diskHasPlayableUrls(disk) && taskIdQ) {
    disk = await recoverInstantSongFromSuno(
      songId,
      taskIdQ,
      disk || { songId, previewToken: token },
    );
  }

  const diskToken = cleanText(disk?.previewToken);
  if (!disk || !diskToken || diskToken !== token) {
    return res.status(403).type("text/plain").send("Prévia indisponível. Gere a música novamente.");
  }

  const upstreamUrl = diskResolveTrackUrl(disk, trackIndex);
  if (!upstreamUrl) {
    return res.status(404).type("text/plain").send("Faixa não encontrada.");
  }

  try {
    let ok = await streamInstantPreviewToResponse(res, upstreamUrl);
    if (!ok && taskIdQ && !res.headersSent) {
      const recovered = await recoverInstantSongFromSuno(songId, taskIdQ, disk);
      const retryUrl = diskResolveTrackUrl(recovered, trackIndex);
      if (retryUrl) ok = await streamInstantPreviewToResponse(res, retryUrl);
    }
    if (!ok && !res.headersSent) {
      res.status(502).type("text/plain").send("Áudio temporariamente indisponível.");
    }
  } catch (err) {
    console.error("instant-preview:", err);
    if (!res.headersSent) {
      res.status(500).type("text/plain").send("Erro ao carregar prévia.");
    }
  }
});

/** Status da geração (permite recuperar após refresh ou app em segundo plano). */
app.get("/api/instant-song-status/:songId", async (req, res) => {
  const songId = cleanText(req.params.songId);
  if (!songId) {
    return res.status(400).json({ error: "ID inválido." });
  }

  const disk = await loadInstantSongRecordResolved(songId, {
    sunoTaskId: cleanText(req.query.taskId),
  });
  if (!disk) {
    return res.status(404).json({ error: "Geração não encontrada.", status: "missing" });
  }

  if (disk.status === "failed") {
    return res.json({
      success: false,
      status: "failed",
      songId,
      error: cleanText(disk.error) || "Falha ao gerar música.",
    });
  }

  if (isInstantSongReady(disk)) {
    return res.json(buildInstantReadyPayload(disk));
  }

  return res.json({
    success: true,
    status: "processing",
    songId,
    criadoEm: disk.criadoEm || null,
  });
});

// Inicia geração em segundo plano (resposta imediata — não quebra se o celular fechar a aba).
app.post("/api/generate-instant-song", async (req, res) => {
  const descricaoRaw = cleanText(req.body?.descricao ?? req.body?.prompt);
  const prompt = descricaoRaw || cleanText(req.body?.historia);
  const estilo = cleanText(req.body?.estilo ?? req.body?.style);

  if (!prompt) {
    return res.status(400).json({ error: "Conte sua história no primeiro campo." });
  }
  if (!estilo && !descricaoRaw) {
    return res.status(400).json({ error: "Informe o estilo musical no segundo campo." });
  }
  if (prompt.length > SUNO_SIMPLE_PROMPT_MAX) {
    return res.status(400).json({
      error: `Sua história pode ter até ${SUNO_SIMPLE_PROMPT_MAX.toLocaleString("pt-BR")} caracteres.`,
    });
  }
  if (estilo.length > SUNO_STYLE_MAX) {
    return res.status(400).json({
      error: `O estilo musical pode ter até ${SUNO_STYLE_MAX.toLocaleString("pt-BR")} caracteres.`,
    });
  }

  // Mantém o formato dos registros salvos e o mínimo já usado pelo formulário.
  const descricao = descricaoRaw || `${prompt}\n\nEstilo musical: ${estilo}`;
  if (descricao.length < 40) {
    return res.status(400).json({
      error: "Para a IA criar bem a letra, escreva um pouco mais na história (mínimo 40 caracteres no total).",
    });
  }

  // Clientes antigos enviavam somente descricao ou prompt. A V6.1 exige um estilo ou anexo.
  const style = estilo || "Estilo livre";

  const requestIp = getInstantRequestIp(req);
  const byIp = await readInstantGenerationEventsByIp();
  const limit = INSTANT_GEN_LIMIT_IP;
  const recent = byIp[requestIp] || [];
  if (recent.length >= limit) {
    const windowHours = Math.max(1, Math.round(INSTANT_GEN_IP_WINDOW_MS / (60 * 60 * 1000)));
    return res.status(429).json({
      error: `Você atingiu o limite de prévias grátis nas últimas ${windowHours} horas neste dispositivo/rede. Aguarde esse período para gerar de novo, finalize a compra quando estiver pronto ou fale conosco.`,
      limit,
      windowHours,
    });
  }

  const songId = randomUUID();
  const previewToken = randomBytes(32).toString("hex");

  try {
    await saveInstantSongProcessing(songId, descricao, previewToken);

    setImmediate(() => {
      executeInstantGenerationJob(songId, { descricao, prompt, style }, requestIp).catch((err) => {
        console.error("[instant] Erro não tratado no job:", err);
      });
    });

    return res.status(202).json({
      success: true,
      status: "processing",
      songId,
    });
  } catch (err) {
    console.error("Erro ao iniciar geração IA:", err);
    return res.status(500).json({
      error: "Não foi possível iniciar a geração. Tente novamente.",
    });
  }
});

// API: Send Download Link via Email
app.post("/api/send-download-link", async (req, res) => {
  const email = cleanText(req.body?.email);
  const downloadsRaw = req.body?.downloads;
  const songUrl = safePublicHttpUrl(req.body?.songUrl);
  const songTitle = cleanText(req.body?.songTitle);

  /** @type {{ label: string, url: string }[]} */
  let downloads = [];
  if (Array.isArray(downloadsRaw)) {
    for (const d of downloadsRaw) {
      const url = safePublicHttpUrl(typeof d?.url === "string" ? d.url : "");
      const label = cleanText(d?.label) || `Versão`;
      if (url) downloads.push({ label, url });
    }
  }
  if (!downloads.length && songUrl) {
    downloads.push({ label: "Versão 1", url: songUrl });
    const alt = safePublicHttpUrl(typeof req.body?.songUrlB === "string" ? req.body.songUrlB : "");
    if (alt && alt !== songUrl) downloads.push({ label: "Versão 2", url: alt });
  }

  if (!email || !downloads.length) {
    return res.status(400).json({ error: "E-mail e links de música são obrigatórios." });
  }

  if (!resend) {
    return res.status(500).json({ error: "Serviço de e-mail não configurado." });
  }

  try {
    const linksHtml = downloads
      .map(
        (row, i) =>
          `<p style="margin:14px 0;"><a href="${escapeHtml(row.url)}" style="display:inline-block; background:${i === 0 ? "#b94f37" : "#0f766e"}; color:#fff; padding:15px 25px; text-decoration:none; border-radius:8px; font-weight:bold;">Baixar ${escapeHtml(row.label)}</a></p>`,
      )
      .join("");

    await resend.emails.send({
      from: "História Musical <noreply@hmusical.com.br>",
      to: [email],
      subject: "Seus arquivos de áudio chegaram! 🎵",
      html: `
        <h1>Aqui estão suas músicas! ❤️</h1>
        <p>Você pediu cópia de segurança: <strong>${escapeHtml(songTitle || "Sua homenagem")}</strong>.</p>
        <p>Use os botões abaixo para baixar cada versão (MP3).</p>
        ${linksHtml}
        <hr/>
        <p>História Musical — Eternizando momentos.</p>
      `,
    });

    res.json({ success: true });
  } catch (err) {
    console.error("Erro ao enviar link de download:", err);
    res.status(500).json({ error: "Erro ao enviar e-mail." });
  }
});

// API: Send Delivery Email
app.post("/api/send-delivery-email", async (req, res) => {
  const { email, deliveryLink } = req.body;

  if (!email || !deliveryLink) {
    return res.status(400).json({ error: "E-mail e link da entrega são obrigatórios." });
  }

  if (!resend) {
    return res.status(500).json({ error: "Serviço de e-mail não configurado (RESEND_API_KEY ausente)." });
  }

  try {
    const { data, error } = await resend.emails.send({
      from: "História Musical <noreply@hmusical.com.br>",
      to: [email],
      subject: "Sua História Musical está pronta! ❤️",
      html: `
        <!DOCTYPE html>
        <html lang="pt-BR">
        <head>
          <meta charset="UTF-8">
          <style>
            body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; line-height: 1.6; color: #16120f; margin: 0; padding: 0; background-color: #f8f9fa; }
            .container { max-width: 600px; margin: 0 auto; padding: 40px 20px; }
            .content { background: #ffffff; border-radius: 24px; padding: 40px; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,0.05); }
            .logo { font-size: 24px; font-weight: bold; color: #b94f37; text-decoration: none; display: block; margin-bottom: 30px; }
            h1 { font-size: 24px; margin-bottom: 20px; color: #16120f; }
            p { font-size: 16px; margin-bottom: 30px; color: #4a4a4a; line-height: 1.8; }
            .btn { display: inline-block; background-color: #b94f37; color: #ffffff !important; padding: 18px 36px; border-radius: 50px; text-decoration: none; font-weight: bold; font-size: 16px; transition: background-color 0.2s; }
            .footer { text-align: center; margin-top: 30px; font-size: 12px; color: #999; }
            .emoji { font-size: 32px; display: block; margin-bottom: 10px; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="content">
              <a href="https://hmusical.com.br" class="logo">♪ História Musical</a>
              <span class="emoji">🎁</span>
              <h1>Oba! Seu pedido está pronto!</h1>
              <p>Sua música personalizada foi finalizada com todo carinho.<br>
              <strong>Se estiver em pé, procura uma cadeira porque você vai se emocionar.</strong></p>
              <a href="${deliveryLink}" class="btn">Ouvir Minha Homenagem ❤️</a>
            </div>
            <div class="footer">
              <p>© 2026 História Musical — Eternizando momentos em melodia.</p>
              <p>Este e-mail foi enviado automaticamente. Por favor, não responda.</p>
            </div>
          </div>
        </body>
        </html>
      `
    });

    if (error) {
      console.error("Erro Resend:", error);
      return res.status(400).json({ error: "Erro ao enviar e-mail via Resend." });
    }

    res.json({ success: true, id: data.id });
  } catch (err) {
    console.error("Erro interno no envio de e-mail:", err);
    res.status(500).json({ error: "Erro interno no servidor." });
  }
});

// Dynamic Rendering Route
app.get("/entrega/:client", async (req, res) => {
  try {
    const client = req.params.client;
    const dataPath = path.join(deliveriesDataDir, `${client}.json`);

    // Read JSON data
    const dataRaw = await readFile(dataPath, "utf8");
    const data = JSON.parse(dataRaw);

    // Read Template
    let template = await readFile("entrega-template.html", "utf8");

    // Build Songs HTML
    let songsHtml = "";
    data.songs.forEach((song, i) => {
      songsHtml += `
        <div class="song-item">
            <div class="song-index">${i + 1}</div>
            <div class="song-details">
                <span class="song-name">${song.name}</span>
                <span class="song-artist">História Musical</span>
            </div>
            <button class="play-btn-small" onclick="playSong('${song.url}', '${song.name}')">
                <svg viewBox="0 0 24 24"><path d="M7 6v12l10-6z"></path></svg>
            </button>
            <a href="${song.url}" download class="download-link">Baixar</a>
        </div>
      `;
    });

    const photos = deliveryPhotoLayout(data.photoUrl, data.photoUrlB);
    // Replace Placeholders (letra = A, arte = B; slider prioriza arte quando existir)
    template = template.replaceAll("[[PHOTO_URL]]", photos.sliderFirst);
    template = template.replaceAll("[[PHOTO_URL_B]]", photos.sliderSecond);
    template = template.replaceAll(
      "[[HAS_SECOND_PHOTO_CLASS]]",
      photos.hasTwo ? "has-two-photos" : "",
    );
    template = template.replaceAll(
      "[[HERO_DOWNLOADS_HTML]]",
      deliveryHeroDownloadsHtml(data.photoUrl, data.photoUrlB),
    );
    template = template.replaceAll("[[PLAYER_THUMB_URL]]", photos.playerThumb);
    template = template.replaceAll("[[SONG_TITLE]]", data.songTitle);
    template = template.replaceAll("[[LYRICS]]", data.lyrics);
    template = template.replaceAll("[[SONGS_HTML]]", songsHtml);
    
    const expDate = data.expirationDate || getExpirationDate();
    template = template.replaceAll("[[EXPIRATION_MESSAGE]]", `Esta página ficará disponível até o dia ${expDate}`);
    template = template.replaceAll("[[EXPIRATION_DATE]]", expDate);

    res.send(template);
  } catch (err) {
    console.error("Erro ao renderizar entrega:", err);
    res.status(404).send("<h1>Página de entrega não encontrada</h1><p>Verifique o link ou entre em contato com o suporte.</p>");
  }
});

app.get("/especiais", (_req, res) => {
  res.sendFile(path.resolve("especiais.html"));
});

app.use("/uploads", express.static("uploads"));
app.use(express.static("."));


const port = process.env.PORT || 3000;

process.on("unhandledRejection", (err) => {
  console.error("[process] unhandledRejection:", err);
});

process.on("uncaughtException", (err) => {
  console.error("[process] uncaughtException:", err);
});

app.listen(port, () => {
  const sunoOk = Boolean(cleanText(process.env.SUNO_API_KEY));
  console.log(`Servidor rodando na porta ${port}`);
  console.log(`[config] pedidos: ${ordersDir}`);
  console.log(`[config] SUNO_API_KEY: ${sunoOk ? "configurada" : "ausente (modo demo local)"}`);
  console.log(`[config] SUNO_MODEL: ${SUNO_MODEL}`);
  console.log(`[config] MERCADOPAGO PIX: ${mercadoPagoAccessToken ? "configurado" : "ausente"}`);
});
