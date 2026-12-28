import type {
  PrinterDriverProtocol,
  PrinterTransport,
} from '../../../shared/constants/domain.ts';
import type {
  KitchenTicketPrintData,
  PrinterDriverCapabilityDto,
} from '../../../shared/types/contracts.ts';
import {
  renderKitchenTicketEscPosBase64,
  renderKitchenTicketPlainText,
  renderKitchenTicketStarPrntBase64,
} from './ticketFormatter.ts';

export interface EncodedPrintPayload {
  driverProtocol: PrinterDriverProtocol;
  ticketText: string;
  payloadEscposBase64: string;
  contentType: string;
}

export interface PrinterDriverAdapter {
  readonly capability: PrinterDriverCapabilityDto;
  encode(data: KitchenTicketPrintData): EncodedPrintPayload;
}

const escposAdapter: PrinterDriverAdapter = {
  capability: {
    protocol: 'ESCPOS',
    displayName: 'ESC/POS Thermal (Epson, Xprinter, Munbyn, Rongta)',
    supportedTransports: ['USB', 'WIFI_LAN', 'BLUETOOTH'],
    supportedPaperWidthsMm: [58, 80],
    hardwareStatus: 'ADAPTER_READY_HW_UNVERIFIED',
    notes: 'Encoder implemented for 58mm/80mm thermal slips with bold headers and cut. Physical printing requires the Local Print Bridge host on the restaurant LAN/USB.',
  },
  encode(data) {
    return {
      driverProtocol: 'ESCPOS',
      ticketText: renderKitchenTicketPlainText(data),
      payloadEscposBase64: renderKitchenTicketEscPosBase64(data),
      contentType: 'application/vnd.escpos+base64',
    };
  },
};

const plainTextAdapter: PrinterDriverAdapter = {
  capability: {
    protocol: 'PLAIN_TEXT',
    displayName: 'Plain Text Slip (UTF-8 / Line Printer / Diagnostics)',
    supportedTransports: ['USB', 'WIFI_LAN', 'BLUETOOTH'],
    supportedPaperWidthsMm: [58, 80],
    hardwareStatus: 'ADAPTER_READY_HW_UNVERIFIED',
    notes: 'Generates clean ASCII/UTF-8 text slips suitable for CUPS, OS spoolers, or serial/generic line printers.',
  },
  encode(data) {
    const ticketText = renderKitchenTicketPlainText(data);
    return {
      driverProtocol: 'PLAIN_TEXT',
      ticketText,
      payloadEscposBase64: Buffer.from(ticketText, 'utf8').toString('base64'),
      contentType: 'text/plain; charset=utf-8',
    };
  },
};

const starPrntAdapter: PrinterDriverAdapter = {
  capability: {
    protocol: 'STAR_PRNT',
    displayName: 'StarPRNT Line Mode (Star Micronics)',
    supportedTransports: ['USB', 'WIFI_LAN', 'BLUETOOTH'],
    supportedPaperWidthsMm: [58, 80],
    hardwareStatus: 'ADAPTER_READY_HW_UNVERIFIED',
    notes: 'Line-mode command encoder with reset, bold header, and partial cut. Physical Star Micronics hardware verification pending.',
  },
  encode(data) {
    return {
      driverProtocol: 'STAR_PRNT',
      ticketText: renderKitchenTicketPlainText(data),
      payloadEscposBase64: renderKitchenTicketStarPrntBase64(data),
      contentType: 'application/vnd.starprnt+base64',
    };
  },
};

const networkRaw9100Adapter: PrinterDriverAdapter = {
  capability: {
    protocol: 'NETWORK_RAW_9100',
    displayName: 'LAN Raw TCP 9100 (Ethernet / Wi-Fi ESC/POS)',
    supportedTransports: ['WIFI_LAN'],
    supportedPaperWidthsMm: [58, 80],
    hardwareStatus: 'ADAPTER_READY_HW_UNVERIFIED',
    notes: 'Encodes ESC/POS bytes for the restaurant-side Local Print Bridge to send over the private LAN to port 9100. Cloud servers never open inbound/outbound raw printer ports.',
  },
  encode(data) {
    return {
      driverProtocol: 'NETWORK_RAW_9100',
      ticketText: renderKitchenTicketPlainText(data),
      payloadEscposBase64: renderKitchenTicketEscPosBase64(data),
      contentType: 'application/vnd.escpos.raw9100+base64',
    };
  },
};

const ippPdfAdapter: PrinterDriverAdapter = {
  capability: {
    protocol: 'IPP_PDF',
    displayName: 'IPP / OS Spooler Bridge (AirPrint / CUPS / Windows Spooler)',
    supportedTransports: ['WIFI_LAN', 'USB'],
    supportedPaperWidthsMm: [58, 80],
    hardwareStatus: 'ADAPTER_READY_HW_UNVERIFIED',
    notes: 'Produces structured kitchen ticket text/payload for restaurant-side IPP/CUPS/spooler rendering. Hardware verification pending.',
  },
  encode(data) {
    const ticketText = renderKitchenTicketPlainText(data);
    return {
      driverProtocol: 'IPP_PDF',
      ticketText,
      payloadEscposBase64: Buffer.from(ticketText, 'utf8').toString('base64'),
      contentType: 'text/plain; charset=utf-8',
    };
  },
};

const DRIVER_REGISTRY = new Map<PrinterDriverProtocol, PrinterDriverAdapter>([
  ['ESCPOS', escposAdapter],
  ['PLAIN_TEXT', plainTextAdapter],
  ['STAR_PRNT', starPrntAdapter],
  ['NETWORK_RAW_9100', networkRaw9100Adapter],
  ['IPP_PDF', ippPdfAdapter],
]);

export function getPrinterDriverAdapter(protocol: PrinterDriverProtocol): PrinterDriverAdapter {
  const adapter = DRIVER_REGISTRY.get(protocol);
  if (!adapter) {
    return escposAdapter;
  }
  return adapter;
}

export function listPrinterDriverCapabilities(): PrinterDriverCapabilityDto[] {
  return [...DRIVER_REGISTRY.values()].map((d) => ({
    ...d.capability,
    supportedTransports: [...d.capability.supportedTransports],
    supportedPaperWidthsMm: [...d.capability.supportedPaperWidthsMm],
  }));
}

export function isTransportCompatibleWithProtocol(
  transport: PrinterTransport,
  protocol: PrinterDriverProtocol,
): boolean {
  const adapter = getPrinterDriverAdapter(protocol);
  return adapter.capability.supportedTransports.includes(transport);
}
