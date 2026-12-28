import type {
  KitchenTicketPrintData,
  KitchenTicketPrintItem,
} from '../../../shared/types/contracts.ts';
import type { PrintJobType } from '../../../shared/constants/domain.ts';
import { isValidIanaTimeZone } from '../../../shared/constants/worldwide.ts';

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

export function getPaperColumns(paperWidthMm: 58 | 80): number {
  return paperWidthMm === 58 ? 32 : 48;
}

export function resolveSafeTimeZone(timeZone: string | null | undefined): string {
  if (timeZone && isValidIanaTimeZone(timeZone)) return timeZone;
  return 'UTC';
}

export function formatLocalDateAndTime(
  isoTimestamp: string,
  timeZone: string | null | undefined,
  locale?: string | null,
): { timeZone: string; localDateText: string; localTimeText: string } {
  const safeTz = resolveSafeTimeZone(timeZone);
  const parsedMs = Date.parse(isoTimestamp);
  const date = Number.isFinite(parsedMs) ? new Date(parsedMs) : new Date();
  const safeLocale = locale && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale) ? locale : 'en-GB';

  let localDateText: string;
  let localTimeText: string;
  try {
    localDateText = new Intl.DateTimeFormat(safeLocale, {
      timeZone: safeTz,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
    }).format(date);
    localTimeText = new Intl.DateTimeFormat(safeLocale, {
      timeZone: safeTz,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    localDateText = date.toISOString().slice(0, 10);
    localTimeText = date.toISOString().slice(11, 19);
  }

  return { timeZone: safeTz, localDateText, localTimeText };
}

function cleanSingleLine(input: string | null | undefined, maxLen: number): string {
  if (!input) return '';
  return input
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Strips bearer tokens, URLs with credentials, secrets, and control characters
 * before persisting or displaying printer/bridge errors.
 */
export function sanitizePrintErrorMessage(raw: string | null | undefined): string {
  if (!raw) return 'Printer reported an unspecified error.';
  const scrubbed = raw
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/bfb_[A-Za-z0-9._~+/=-]+/g, '[REDACTED_TOKEN]')
    .replace(/(password|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/https?:\/\/[^@\s]+@/gi, 'https://[REDACTED]@')
    .replace(/\s+/g, ' ')
    .trim();
  return (scrubbed || 'Printer reported an unspecified error.').slice(0, 240);
}

export function wrapText(text: string, width: number): string[] {
  const safeWidth = Math.max(width, 12);
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (word.length > safeWidth) {
      if (current) {
        lines.push(current);
        current = '';
      }
      for (let i = 0; i < word.length; i += safeWidth) {
        lines.push(word.slice(i, i + safeWidth));
      }
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= safeWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function centerLine(text: string, width: number): string {
  const trimmed = text.slice(0, width);
  const pad = Math.max(0, Math.floor((width - trimmed.length) / 2));
  return `${' '.repeat(pad)}${trimmed}`;
}

export function buildKitchenTicketPrintData(input: {
  jobType: PrintJobType;
  restaurantName: string;
  orderNumber: string;
  kotNumber: string;
  tableCode: string;
  tableDisplayName: string;
  timeZone: string | null | undefined;
  locale?: string | null;
  paperWidthMm: 58 | 80;
  copies: number;
  items: KitchenTicketPrintItem[];
  reprint?: boolean;
  timestampIso?: string;
}): KitchenTicketPrintData {
  const printedAtIso = input.timestampIso ?? new Date().toISOString();
  const { timeZone, localDateText, localTimeText } = formatLocalDateAndTime(
    printedAtIso,
    input.timeZone,
    input.locale,
  );
  // Kitchen tickets MUST NEVER include item prices, subtotal, tax, totals, payment info, or phone PII.
  const sanitizedItems: KitchenTicketPrintItem[] = input.items.map((item) => ({
    quantity: Math.max(1, Math.trunc(item.quantity)),
    itemName: cleanSingleLine(item.itemName, 120) || 'Item',
    variantLabel: item.variantLabel ? cleanSingleLine(item.variantLabel, 64) : null,
    addonNames: (item.addonNames ?? [])
      .map((a) => cleanSingleLine(a, 64))
      .filter(Boolean)
      .slice(0, 20),
    notes: item.notes ? cleanSingleLine(item.notes, 240) : null,
  }));

  return {
    jobType: input.jobType,
    restaurantName: cleanSingleLine(input.restaurantName, 80) || 'Restaurant',
    orderNumber: cleanSingleLine(input.orderNumber, 48) || 'ORDER',
    kotNumber: cleanSingleLine(input.kotNumber, 48) || 'KOT',
    tableCode: cleanSingleLine(input.tableCode, 24) || 'T',
    tableDisplayName: cleanSingleLine(input.tableDisplayName, 60) || 'Table',
    paymentMarker: 'PAID',
    timeZone,
    localDateText,
    localTimeText,
    printedAtIso,
    paperWidthMm: input.paperWidthMm,
    copies: Math.min(Math.max(Math.trunc(input.copies || 1), 1), 5),
    items: sanitizedItems,
    reprint: Boolean(input.reprint || input.jobType === 'KOT_REPRINT'),
  };
}

export function renderKitchenTicketPlainText(data: KitchenTicketPrintData): string {
  const width = getPaperColumns(data.paperWidthMm);
  const sepDouble = '='.repeat(width);
  const sepSingle = '-'.repeat(width);
  const lines: string[] = [];

  lines.push(sepDouble);
  for (const l of wrapText(data.restaurantName.toUpperCase(), width)) {
    lines.push(centerLine(l, width));
  }
  if (data.jobType === 'TEST_SLIP') {
    lines.push(centerLine('*** PRINT BRIDGE TEST SLIP ***', width));
  } else if (data.reprint) {
    lines.push(centerLine('*** REPRINT KITCHEN TICKET ***', width));
  } else {
    lines.push(centerLine('KITCHEN ORDER TICKET', width));
  }
  lines.push(centerLine('[ PAID ]', width));
  lines.push(sepDouble);

  lines.push(`ORDER: ${data.orderNumber}`);
  lines.push(`KOT:   ${data.kotNumber}`);
  lines.push(`TABLE: ${data.tableCode} (${data.tableDisplayName})`);
  lines.push(`DATE:  ${data.localDateText}`);
  lines.push(`TIME:  ${data.localTimeText} (${data.timeZone})`);
  lines.push(sepSingle);

  for (const item of data.items) {
    const qtyPrefix = `${item.quantity}x `;
    const wrappedItem = wrapText(`${qtyPrefix}${item.itemName}`, width);
    for (const l of wrappedItem) {
      lines.push(l);
    }
    if (item.variantLabel) {
      for (const l of wrapText(`  Variant: ${item.variantLabel}`, width)) {
        lines.push(l);
      }
    }
    for (const addon of item.addonNames) {
      for (const l of wrapText(`  + ${addon}`, width)) {
        lines.push(l);
      }
    }
    if (item.notes) {
      for (const l of wrapText(`  NOTE: ${item.notes}`, width)) {
        lines.push(l);
      }
    }
    lines.push('');
  }

  lines.push(sepSingle);
  lines.push(centerLine('PREPAID ORDER - PAID', width));
  lines.push(centerLine('END OF TICKET', width));
  lines.push(sepDouble);

  return `${lines.join('\n')}\n`;
}

function encodeAsciiSafeBytes(text: string): number[] {
  // Replace common typographic glyphs with clean ASCII equivalents for broad thermal printer compatibility.
  const normalized = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '?');
  return [...normalized].map((ch) => ch.charCodeAt(0));
}

/**
 * Generates standard ESC/POS binary command payload encoded as base64.
 * Supports 58mm (32-col) and 80mm (48-col) thermal kitchen printers across USB/LAN/Bluetooth.
 */
export function renderKitchenTicketEscPosBase64(data: KitchenTicketPrintData): string {
  const width = getPaperColumns(data.paperWidthMm);
  const sepDouble = '='.repeat(width);
  const sepSingle = '-'.repeat(width);
  const bytes: number[] = [];

  const pushTextLine = (line: string) => {
    bytes.push(...encodeAsciiSafeBytes(line), LF);
  };
  const setAlign = (align: 0 | 1 | 2) => {
    bytes.push(ESC, 0x61, align);
  };
  const setBold = (on: boolean) => {
    bytes.push(ESC, 0x45, on ? 1 : 0);
  };
  const setDoubleSize = (on: boolean) => {
    // GS ! n (0x11 = double height + double width, 0x00 = normal)
    bytes.push(GS, 0x21, on ? 0x11 : 0x00);
  };

  // Initialize printer
  bytes.push(ESC, 0x40);

  // Header
  setAlign(1);
  setBold(true);
  setDoubleSize(true);
  for (const l of wrapText(data.restaurantName.toUpperCase(), Math.max(12, Math.floor(width / 2)))) {
    pushTextLine(l);
  }
  setDoubleSize(false);

  if (data.jobType === 'TEST_SLIP') {
    pushTextLine('*** PRINT BRIDGE TEST SLIP ***');
  } else if (data.reprint) {
    pushTextLine('*** REPRINT KITCHEN TICKET ***');
  } else {
    pushTextLine('KITCHEN ORDER TICKET');
  }

  // Prominent PAID marker (never includes payment amounts or gateway details)
  setDoubleSize(true);
  pushTextLine('PAID');
  setDoubleSize(false);
  setBold(false);

  setAlign(0);
  pushTextLine(sepDouble);

  // Order / Table / Local Time metadata
  setBold(true);
  pushTextLine(`TABLE: ${data.tableCode} (${data.tableDisplayName})`);
  pushTextLine(`ORDER: ${data.orderNumber}`);
  setBold(false);
  pushTextLine(`KOT:   ${data.kotNumber}`);
  pushTextLine(`DATE:  ${data.localDateText}`);
  pushTextLine(`TIME:  ${data.localTimeText} (${data.timeZone})`);
  pushTextLine(sepSingle);

  // Items — large bold qty + item name, indented modifiers & prep notes
  for (const item of data.items) {
    setBold(true);
    for (const l of wrapText(`${item.quantity}x ${item.itemName}`, width)) {
      pushTextLine(l);
    }
    setBold(false);
    if (item.variantLabel) {
      for (const l of wrapText(`  Variant: ${item.variantLabel}`, width)) {
        pushTextLine(l);
      }
    }
    for (const addon of item.addonNames) {
      for (const l of wrapText(`  + ${addon}`, width)) {
        pushTextLine(l);
      }
    }
    if (item.notes) {
      setBold(true);
      for (const l of wrapText(`  NOTE: ${item.notes}`, width)) {
        pushTextLine(l);
      }
      setBold(false);
    }
    bytes.push(LF);
  }

  pushTextLine(sepSingle);
  setAlign(1);
  setBold(true);
  pushTextLine('PREPAID - PAID');
  setBold(false);
  pushTextLine('END OF TICKET');
  pushTextLine(sepDouble);

  // Feed lines and issue partial cut (GS V 66 3)
  bytes.push(LF, LF, LF);
  bytes.push(GS, 0x56, 0x42, 0x03);

  return Buffer.from(Uint8Array.from(bytes)).toString('base64');
}

/**
 * Generates StarPRNT line-mode raster-free command sequence encoded as base64.
 */
export function renderKitchenTicketStarPrntBase64(data: KitchenTicketPrintData): string {
  const plain = renderKitchenTicketPlainText(data);
  const bytes: number[] = [];
  // ESC @ reset
  bytes.push(ESC, 0x40);
  // ESC E bold header prefix
  bytes.push(ESC, 0x45);
  bytes.push(...encodeAsciiSafeBytes(plain));
  // ESC F cancel bold + feed + Star partial cut (ESC d 3)
  bytes.push(ESC, 0x46, LF, LF, LF, ESC, 0x64, 0x03);
  return Buffer.from(Uint8Array.from(bytes)).toString('base64');
}

/**
 * Generates a safe test slip using ZERO monetary/customer values.
 */
export function buildTestSlipPrintData(input: {
  restaurantName: string;
  printerName: string;
  transport: string;
  driverProtocol: string;
  timeZone: string | null | undefined;
  locale?: string | null;
  paperWidthMm: 58 | 80;
}): KitchenTicketPrintData {
  return buildKitchenTicketPrintData({
    jobType: 'TEST_SLIP',
    restaurantName: input.restaurantName,
    orderNumber: 'TEST-SLIP',
    kotNumber: 'KOT-TEST',
    tableCode: 'BRIDGE',
    tableDisplayName: cleanSingleLine(input.printerName, 40) || 'Printer',
    timeZone: input.timeZone,
    locale: input.locale,
    paperWidthMm: input.paperWidthMm,
    copies: 1,
    items: [
      {
        quantity: 1,
        itemName: 'Print Bridge Connectivity Check',
        variantLabel: cleanSingleLine(`${input.transport} / ${input.driverProtocol}`, 64),
        addonNames: ['No prices or customer data included'],
        notes: 'Verify alignment, cut, and PAID badge legibility.',
      },
    ],
  });
}
