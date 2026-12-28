# BEGFLOW 2.0 — Local Docker PostgreSQL, Print Bridge & Backup Evaluation Guide

## 1. Local Docker PostgreSQL Setup (Option A — Zero Cost, Zero Cloud)

> Note: Google AI Studio's preview container does **not** include Docker or PostgreSQL.
> Run these steps on your own laptop/workstation where Docker Desktop or Docker Engine is installed.
> **Windows 10/11 PowerShell users:** Follow the dedicated step-by-step guide in [`docs/windows-docker-postgresql-setup.md`](./windows-docker-postgresql-setup.md) or run `.\scripts\windows-setup-pg.ps1`.

```bash
docker compose -f docker-compose.dev.yml up -d
docker compose -f docker-compose.dev.yml exec postgres pg_isready -U begflow_admin -d begflow_dev

# Apply migrations 0001..0008 in strict order (includes 0008_seed_roles.sql)
for f in db/migrations/*.sql; do
  docker compose -f docker-compose.dev.yml exec -T postgres \
    psql -U begflow_admin -d begflow_dev -v ON_ERROR_STOP=1 < "$f"
done

# Set a local random password for begflow_app (never commit passwords to git)
docker compose -f docker-compose.dev.yml exec postgres \
  psql -U begflow_admin -d begflow_dev \
  -c "ALTER ROLE begflow_app WITH PASSWORD '<your_local_random_password>';"

# Execute REAL PostgreSQL RLS isolation tests
DATABASE_URL="postgres://begflow_app:<your_local_random_password>@127.0.0.1:5432/begflow_dev" \
  npm run test:rls
```

---

## 2. Local Print Bridge Compatibility Matrix (Primary Architecture)

| OS Platform | USB Printers | Bluetooth Printers | Wi-Fi / LAN (`TCP 9100`) | Notes |
| :--- | :--- | :--- | :--- | :--- |
| Windows 10/11 | Raw spooler / WinUSB | Paired BT SPP (COM port) | Direct TCP `9100` | Disable USB sleep; allow outbound HTTPS |
| Linux (x64/ARM/RPi) | `libusb` / `/dev/usb/lp*` | BlueZ `rfcomm` / SPP | Direct TCP `9100` | Configure `udev` rules for non-root USB |
| macOS | CUPS raw / driver | Select BT SPP models | Direct TCP `9100` | Code-sign distributed bridge binary |
| Android Tablet/POS | USB OTG host | BT Classic SPP | Direct TCP `9100` | Exempt bridge service from battery kill |
| iOS / iPadOS | Restricted | BT Classic SPP blocked (MFi only) | Direct TCP `9100` | Recommend Wi-Fi LAN printers for iPads |

Browser limitations: browser JS cannot open raw TCP `9100` sockets to Wi-Fi thermal printers, cannot print reliably from sleeping tabs, and WebUSB/WebBluetooth are restricted to Chromium HTTPS user gestures (unsupported on Firefox/Safari and often blocked in iframes).

---

## 3. Provider-Independent Backup Evaluation Checklist (No Provider Committed Yet)

Compare before live deployment (never commit to Cloudflare R2 or Backblaze B2 early):
- Actual monthly storage & egress pricing (including restore download cost)
- Whether a credit/debit card is required for signup/free tier
- Free-tier GB caps, operation caps, and pause/expiry terms
- Region / India latency & data residency suitability
- Immutability / object lock support against accidental deletion
- Standard S3-compatible exit portability
