import QRCode from 'qrcode';
import { env } from '../../config/env.ts';
import { signTableQrToken } from '../security/crypto.ts';
import type { DiningTableDto, TableQrBundleDto } from '../../../shared/types/contracts.ts';

export async function buildTableQrBundle(
  table: DiningTableDto,
  tenantSlug: string,
): Promise<TableQrBundleDto> {
  const token = signTableQrToken(
    {
      kid: env.qrSigningKeyId,
      tenantId: table.tenantId,
      tableId: table.id,
      qrVersion: table.qrVersion,
      issuedAt: Math.floor(Date.now() / 1000),
    },
    env.qrSigningSecret,
  );

  const orderPath = `/q/${encodeURIComponent(tenantSlug)}/${token}`;
  const fullUrl = env.appUrl ? `${env.appUrl.replace(/\/+$/, '')}${orderPath}` : orderPath;

  const qrDataUrl = await QRCode.toDataURL(fullUrl, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 300,
    color: {
      dark: '#0f172a',
      light: '#ffffff',
    },
  });

  return {
    table,
    token,
    orderPath,
    qrDataUrl,
  };
}
