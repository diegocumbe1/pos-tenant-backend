// Encoder ESC/POS: PrintDocument → Buffer (bytes para impresora térmica).
// Espejo de `verticals/restaurant/services/print-renderers/escpos.renderer.ts`
// del frontend: mismo PrintDocument → mismos bytes. Función pura, sin deps.

const ESC = 0x1b;
const GS = 0x1d;
const FS = 0x1c;
const LF = 0x0a;
const CR = 0x0d;

// Columnas de texto (Font A) según ancho de papel.
const COLS = { 58: 32, 80: 48 };
const ENABLE_NATIVE_QR = false;
const CUT_MODE = String(globalThis.process?.env?.CUT_MODE ?? 'partial').toLowerCase();
const CUT_FEED_UNITS = Math.max(
  0,
  Math.min(255, Number(globalThis.process?.env?.CUT_FEED_UNITS ?? 96) || 96),
);
const FULL_CUT_LF = Math.max(
  0,
  Math.min(10, Number(globalThis.process?.env?.FULL_CUT_LF ?? 3) || 3),
);

/**
 * Tildes y eñes en la tabla PC850 (ESC t 2). La tabla y los bytes TIENEN que ir
 * juntos: mandar latin1 con la impresora en PC437 era lo que sacaba símbolos raros.
 * Se usa PC850 y no PC437 porque a PC437 le faltan Á Í Ó Ú. Si un clon ignora el
 * cambio de tabla, las minúsculas, la ñ, É, ¿ y ¡ tienen el mismo byte en las dos.
 */
const PC850 = {
  Ç: 0x80, ü: 0x81, é: 0x82, â: 0x83, ä: 0x84, à: 0x85, å: 0x86, ç: 0x87, ê: 0x88,
  ë: 0x89, è: 0x8a, ï: 0x8b, î: 0x8c, ì: 0x8d, Ä: 0x8e, Å: 0x8f, É: 0x90, æ: 0x91,
  Æ: 0x92, ô: 0x93, ö: 0x94, ò: 0x95, û: 0x96, ù: 0x97, ÿ: 0x98, Ö: 0x99, Ü: 0x9a,
  á: 0xa0, í: 0xa1, ó: 0xa2, ú: 0xa3, ñ: 0xa4, Ñ: 0xa5, ª: 0xa6, º: 0xa7, '¿': 0xa8,
  '¡': 0xad, Á: 0xb5, Â: 0xb6, À: 0xb7, ã: 0xc6, Ã: 0xc7, Ê: 0xd2, Ë: 0xd3, È: 0xd4,
  Í: 0xd6, Î: 0xd7, Ï: 0xd8, Ì: 0xde, Ó: 0xe0, ß: 0xe1, Ô: 0xe2, Ò: 0xe3, õ: 0xe4,
  Õ: 0xe5, Ú: 0xe9, Û: 0xea, Ù: 0xeb, ý: 0xec, Ý: 0xed, '°': 0xf8, '·': 0xfa,
};

// Escape para una impresora que ni así las imprima: PRINT_CHARSET=ascii en el .env
// vuelve al texto sin tildes. Se lee al imprimir porque el .env se carga después
// de importar este archivo.
const asciiOnly = () =>
  String(globalThis.process?.env?.PRINT_CHARSET ?? '').toLowerCase() === 'ascii';

/**
 * Deja el texto solo con caracteres imprimibles, uno por byte: así las columnas
 * se calculan sobre lo que de verdad sale. Lo que no está en la tabla pierde la
 * tilde; y lo que ni así se puede (emojis), sale como '?'.
 */
export function toPrintableText(value) {
  const plain = asciiOnly();
  return Array.from(
    String(value ?? '')
      .normalize('NFC')
      .replace(/[\u200b-\u200d\ufe0e\ufe0f]/g, '')
      .replace(/\s/g, ' ') // incluye el espacio duro de "p. m."
      .replace(/[–—−]/g, '-')
      .replace(/[‘’]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/•/g, '·')
      .replace(/…/g, '...')
      .replace(/€/g, 'EUR'),
    (char) => {
      if (/[\x20-\x7e]/.test(char) || (!plain && PC850[char] !== undefined)) return char;
      if (char === '·') return '-';
      const base = char.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      return /^[\x20-\x7e]+$/.test(base) ? base : '?';
    },
  ).join('');
}

class ByteBuffer {
  constructor() {
    this.chunks = [];
  }
  push(...bytes) {
    this.chunks.push(...bytes);
  }
  text(s) {
    for (const char of toPrintableText(s)) this.chunks.push(PC850[char] ?? char.charCodeAt(0));
  }
  newline() {
    this.chunks.push(CR, LF);
  }
  toBuffer() {
    return Buffer.from(this.chunks);
  }
}

function setAlign(buf, align) {
  buf.push(ESC, 0x61, align === 'center' ? 1 : align === 'right' ? 2 : 0);
}
function setBold(buf, on) {
  buf.push(ESC, 0x45, on ? 1 : 0);
}
function setSize(buf, size) {
  const n = size === 'lg' ? 0x11 : 0x00;
  buf.push(GS, 0x21, n);
}

function rowLine(leftText, rightText, cols) {
  const left = toPrintableText(leftText);
  const right = toPrintableText(rightText);
  const gap = cols - left.length - right.length;
  if (gap >= 1) return [left + ' '.repeat(gap) + right];
  const padded =
    right.length >= cols ? right.slice(0, cols) : ' '.repeat(cols - right.length) + right;
  return [left, padded];
}

function wrapText(text, cols) {
  if (text.length <= cols) return [text];
  const lines = [];
  for (let i = 0; i < text.length; i += cols) lines.push(text.slice(i, i + cols));
  return lines;
}

// QR vía GS ( k (modelo 2).
function appendQr(buf, data, moduleSize = 6) {
  const size = Math.max(3, Math.min(16, moduleSize));
  buf.push(GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00);
  buf.push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, size);
  buf.push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31);
  const bytes = [];
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    bytes.push(c <= 0xff ? c : 0x3f);
  }
  const len = bytes.length + 3;
  buf.push(GS, 0x28, 0x6b, len & 0xff, (len >> 8) & 0xff, 0x31, 0x50, 0x30, ...bytes);
  buf.push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30);
}

function appendCut(buf) {
  if (CUT_MODE === 'full' || CUT_MODE === 'print3') {
    for (let i = 0; i < FULL_CUT_LF; i++) buf.newline();
    buf.push(GS, 0x56, 0x00);
    return;
  }
  // Alimenta y hace corte parcial en una sola orden; mejor para sensores/cutter.
  buf.push(GS, 0x56, 0x42, CUT_FEED_UNITS);
}

function normalizePublicReceiptUrl(value) {
  return String(value ?? '').replace(/^https?:\/\/lynko\.app(?=\/r\/)/i, 'https://uselynko.com');
}

function validQrData(value) {
  if (!String(value ?? '').trim()) return null;
  const normalized = normalizePublicReceiptUrl(String(value).trim());
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return normalized;
  } catch {
    return null;
  }
}

function appendBlock(buf, block, cols) {
  switch (block.kind) {
    case 'text':
      setAlign(buf, block.align ?? 'left');
      setBold(buf, !!block.bold);
      setSize(buf, block.size ?? 'md');
      buf.text(block.text ?? '');
      buf.newline();
      setSize(buf, 'md');
      setBold(buf, false);
      setAlign(buf, 'left');
      break;
    case 'line':
      setAlign(buf, 'left');
      buf.text('-'.repeat(cols));
      buf.newline();
      break;
    case 'row':
      setBold(buf, !!block.bold);
      for (const line of rowLine(block.left, block.right, cols)) {
        buf.text(line);
        buf.newline();
      }
      setBold(buf, false);
      break;
    case 'qr':
      {
        const data = validQrData(block.data);
        if (!data) break;
        setAlign(buf, 'center');
        if (ENABLE_NATIVE_QR) {
          appendQr(buf, data, block.size);
        } else {
          buf.text('Recibo digital');
          buf.newline();
          for (const line of wrapText(data, cols)) {
            buf.text(line);
            buf.newline();
          }
        }
      }
      buf.newline();
      setAlign(buf, 'left');
      break;
    case 'barcode':
      setAlign(buf, 'center');
      buf.text(block.data ?? '');
      buf.newline();
      setAlign(buf, 'left');
      break;
    case 'image':
      // Logos por raster no soportados todavía — se omite.
      break;
    case 'feed':
      buf.push(ESC, 0x64, Math.max(0, Math.min(255, block.lines ?? 1)));
      break;
    case 'cut':
      appendCut(buf);
      break;
    case 'drawer':
      buf.push(ESC, 0x70, 0x00, 0x19, 0xfa); // abrir cajón monedero (pin 2)
      break;
    default:
      break;
  }
}

/** PrintDocument → Buffer ESC/POS listo para enviar por TCP. */
export function renderToEscPos(doc, paperWidth = 80) {
  const cols = COLS[paperWidth] ?? 48;
  const buf = new ByteBuffer();
  buf.push(ESC, 0x40); // init
  buf.push(ESC, 0x4d, 0x00); // Font A
  buf.push(ESC, 0x21, 0x00); // estilo normal
  buf.push(ESC, 0x32); // interlineado default
  buf.push(ESC, 0x33, 0x18); // interlineado 24 dots, común en clones
  buf.push(FS, 0x2e); // apaga el modo chino: en los clones se come las tildes de a dos bytes
  buf.push(ESC, 0x74, 0x02); // tabla PC850, la misma de `PC850` arriba
  const blocks = doc.blocks ?? [];
  for (const block of blocks) appendBlock(buf, block, cols);
  // Avance final SOLO si el documento no terminó en corte. Alimentar tras cortar
  // empuja papel nuevo sobre el sensor (al medio) y deja el "recordatorio de pedido"
  // pitando aunque retiren la comanda; el bloque `cut` ya alimenta antes de cortar.
  if (blocks[blocks.length - 1]?.kind !== 'cut') buf.push(CR, LF, CR, LF);
  return buf.toBuffer();
}

export function renderPlainTextTest() {
  const buf = new ByteBuffer();
  buf.push(ESC, 0x40, ESC, 0x4d, 0x00, ESC, 0x21, 0x00, ESC, 0x32);
  buf.text('LYNKO TEST RAW');
  buf.newline();
  buf.text('Si lees esto, LAN 9100 imprime texto.');
  buf.newline();
  buf.text('DigitalPOS compatible RAW/ESC-POS');
  buf.newline();
  appendCut(buf);
  return buf.toBuffer();
}
