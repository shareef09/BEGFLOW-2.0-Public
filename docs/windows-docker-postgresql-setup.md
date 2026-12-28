# BEGFLOW 2.0 — Beginner-Friendly Windows 10/11 Local Verification Guide (Option A)

Zero cloud database, zero billing, zero deployments, and zero external credentials required. Everything runs safely on your own Windows 10/11 PC using **Docker Desktop** and **PowerShell**.

> **Honesty Rule:** Real PostgreSQL RLS tests have **NOT** been run inside Google AI Studio because Docker/PostgreSQL are not available there. Do **not** treat Phase 3 as approved until you run this script locally and review the actual `begflow-local-verification.log`.

---

## Step 1 — One-Time Prerequisites (Windows 10/11)

1. **Install Docker Desktop for Windows**
   - Download from `https://www.docker.com/products/docker-desktop/` and install with the default **WSL 2** backend.
   - Open **Docker Desktop** and wait until the bottom-left status says **Engine running** (green).
2. **Install Node.js 22 LTS**
   - Download from `https://nodejs.org/` (LTS installer, keep defaults including *Add to PATH*).
3. **Download/open the BEGFLOW 2.0 project folder**
   - Make sure the folder contains `docker-compose.dev.yml`, `package.json`, `db\migrations\`, and `scripts\windows-setup-pg.ps1`.

*(You do NOT need to create a `.env` file or enter any passwords to run verification.)*

---

## Step 2 — Run the Verification Script in PowerShell

1. Open the **BEGFLOW 2.0** folder in File Explorer.
2. Click the address bar, type `powershell`, and press **Enter**.
3. Copy and run this single command:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\windows-setup-pg.ps1
```

Wait 1–3 minutes for it to finish (first run downloads the free `postgres:16-alpine` Docker image once).

### What the Script Does Safely
- Checks Docker Desktop is running, Node.js/npm are installed, and installs `node_modules` only if missing.
- Starts local **PostgreSQL 16** (`127.0.0.1:5432` only) using `docker-compose.dev.yml` **without** deleting or wiping your existing Docker volume (`begflow_pg_data`).
- Creates the `begflow_dev` database **only if it does not already exist**.
- Verifies all 9 migration files (`0001` through `0009`) exist and applies them in strict order (CRLF-safe, `ON_ERROR_STOP=1`).
- Generates a random in-memory password for the unprivileged runtime role `begflow_app` (compatible with built-in Windows PowerShell 5.1 & PowerShell 7+). It pipes the password via stdin so it never appears in process lists, logs, `.env`, or disk.
- Verifies directly in PostgreSQL:
  - PostgreSQL version is `16.x`
  - `begflow_app` has `rolsuper=f`, `rolbypassrls=f`, `rolinherit=f`
  - At least `18` public tables have **both** `ENABLE` and `FORCE ROW LEVEL SECURITY`
  - All `8` RBAC roles exist (`ADMIN`, `CASHIER`, `KITCHEN_STAFF`, `MANAGER`, `ORDER_MANAGER`, `OWNER`, `SUPER_ADMIN`, `WAITER`)
- Runs every automated check with **zero** faked passes:
  1. `npm run test:unit` (money math, GST, crypto, CSRF, Zod, `scrypt`, QR, migrations parity)
  2. `npm run test:integration` (full Phase 2 & Phase 3 API flows, refresh reuse detection, lockout, staff invites, RBAC)
  3. `npm run test:rls` (**Real PostgreSQL 16** two-restaurant cross-tenant **READ / WRITE / UPDATE / DELETE** isolation + Phase 3 auth/staff flows under `FORCE RLS`)
  4. `npm run lint` (TypeScript check)
  5. `npm run build` (production build check)
- Writes a **secret-free** report to `begflow-local-verification.log` in the project root with exact **`PASS`**, **`FAIL`**, and **`PENDING`** results and real test counts.

---

## Step 3 — Safe to Rerun Anytime

You can run the exact same command again whenever you want — it is **idempotent**:
- Never runs `docker compose down -v`
- Never drops tables or deletes existing data
- Never overwrites `.env` or source files
- Safely preserves existing rows in `begflow_dev`

If you only want to start PostgreSQL and run migrations **without** running tests (tests will be marked **`PENDING`**, never faked as `PASS`):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\windows-setup-pg.ps1 -SetupOnly
```

---

## Step 4 — Read & Share Your Actual Results

1. Open `begflow-local-verification.log` in Notepad (it lives in the main project folder).
2. Scroll to **`=== FINAL VERIFICATION SUMMARY ===`**.
3. Check that every line says **`[PASS]`** and `Totals: ... | FAIL=0 | PENDING=0`.
   - If any line says **`[FAIL]`**, do **not** ignore it — copy the section showing the failure and share it so we can fix it.
   - `begflow-local-verification.log` automatically redacts passwords and `postgres://...` URLs, so it is safe to share. *(Still, never paste your `.env` file or any personal password.)*

---

## Step 5 — Optional: Start BEGFLOW 2.0 Against Your Local PostgreSQL

If you want to click around the live app connected to your real local PostgreSQL database, run these lines in the **same PowerShell window** right after the script finishes:

```powershell
$env:COOKIE_SECURE = "false"
$env:APP_URL = "http://localhost:3000"
$env:QR_SIGNING_SECRET = (node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
npm run dev
```

Open `http://localhost:3000` in your browser. Verify DB mode by opening:
`http://localhost:3000/api/v1/health/ready` → confirm `"configured": true`.

---

## Included Migrations (`0001`–`0009`)

- `0001_roles_and_extensions.sql` — `pgcrypto`, `begflow_app` (`NOINHERIT`, `NOBYPASSRLS`), `begflow_migrator`
- `0002_core_tenants_auth_sessions.sql` — `tenants`, `users`, `roles`, `role_permissions`, `tenant_memberships`, `sessions`, `refresh_tokens`, `staff_invites`
- `0003_tables_and_menu.sql` — `dining_tables`, `menu_categories`, `menu_items`, `menu_item_variants`
- `0004_orders_payments_kitchen.sql` — `orders`, `order_items`, `order_status_history`, `payments`, `payment_webhook_events`, `kitchen_tickets`
- `0005_printers_audit_backups.sql` — `print_bridge_devices`, `printers`, `print_jobs`, `audit_logs`, `backup_runs`, `ai_diagnostic_reports`
- `0006_rls_policies.sql` — Least-privilege grants, `FORCE ROW LEVEL SECURITY`, append-only `audit_logs`
- `0007_phase2_restaurant_menu_qr.sql` — Restaurant profile/GST columns, soft archive, sort order, `qr_revoked_at`
- `0008_seed_roles.sql` — Idempotent seed of initial 6 RBAC roles and permissions
- `0009_phase3_auth_staff_rbac.sql` — Expands roles to 8 (`ADMIN`, `ORDER_MANAGER`), adds account lockout & login metadata on `users`, adds `revoked_reason` on `sessions`, creates hashed-only `password_reset_tokens`

---

## Windows 10/11 Troubleshooting

1. **Error: "Docker engine is not running"**
   - Open Docker Desktop from the Start menu and wait until it shows green *Engine running*, then rerun the script. If prompted about WSL 2, run `wsl --update` in an Administrator PowerShell window and reboot.
2. **Error: Port `5432` is already in use**
   - You may already have a local Windows PostgreSQL service running. Run `Get-NetTCPConnection -LocalPort 5432` to check. Stop that service temporarily, or ask before changing the port in `docker-compose.dev.yml`.
3. **Error: Script blocked by execution policy**
   - Always include `-ExecutionPolicy Bypass` exactly as shown in Step 2 (it applies only to that single command and does not change Windows system settings).
4. **Error: `node` or `npm` is not recognized**
   - Close PowerShell, reopen a fresh PowerShell window after installing Node.js 22 LTS, and check `node -v`.
5. **Want a completely fresh local database later?** *(WARNING: this deletes ONLY your local Docker dev test database volume, never your code)*
   ```powershell
   docker compose -f docker-compose.dev.yml down -v
   powershell -ExecutionPolicy Bypass -File .\scripts\windows-setup-pg.ps1
   ```
6. **Note about test rows:** Each run of `npm run test:rls` creates 2 uniquely tagged test restaurants (`rls-a-*`, `rls-b-*`, `rls-p3-*`) because `audit_logs` is append-only by design. That is normal and proves immutability works.
