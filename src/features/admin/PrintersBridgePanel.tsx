import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Check,
  Copy,
  Eye,
  KeyRound,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest } from '../../lib/apiClient.ts';
import {
  hasPermission,
  PRINT_BRIDGE_PLATFORMS,
  PRINTER_DRIVER_PROTOCOLS,
  PRINTER_TRANSPORTS,
  type PrintBridgePlatform,
  type PrinterDriverProtocol,
  type PrinterTransport,
  type RoleKey,
} from '../../../shared/constants/domain.ts';
import type {
  PrintBridgeDeviceDto,
  PrintBridgeProvisionedDto,
  PrinterDriverCapabilityDto,
  PrinterDto,
  PrintJobDto,
  RestaurantProfileDto,
} from '../../../shared/types/contracts.ts';

interface PrintersBridgePanelProps {
  restaurant: RestaurantProfileDto;
  role: RoleKey;
}

const STATUS_BADGE: Record<string, string> = {
  ONLINE: 'text-teal-800 bg-teal-50 border-teal-200',
  DEGRADED: 'text-amber-800 bg-amber-50 border-amber-200',
  OFFLINE: 'text-red-800 bg-red-50 border-red-200',
  UNKNOWN: 'text-slate-600 bg-slate-100 border-slate-200',
  QUEUED: 'text-slate-700 bg-slate-100 border-slate-200',
  PROCESSING: 'text-sky-800 bg-sky-50 border-sky-200',
  CLAIMED: 'text-sky-800 bg-sky-50 border-sky-200',
  PRINTED: 'text-teal-800 bg-teal-50 border-teal-200',
  FAILED: 'text-red-800 bg-red-50 border-red-200',
  CANCELLED: 'text-slate-500 bg-slate-100 border-slate-200',
};

function formatDateTime(iso: string | null, timeZone: string | null): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

export function PrintersBridgePanel({ restaurant, role }: PrintersBridgePanelProps) {
  const canManage = hasPermission(role, 'printers:manage');
  const canReprint = hasPermission(role, 'printers:reprint');

  const [devices, setDevices] = useState<PrintBridgeDeviceDto[]>([]);
  const [printers, setPrinters] = useState<PrinterDto[]>([]);
  const [jobs, setJobs] = useState<PrintJobDto[]>([]);
  const [drivers, setDrivers] = useState<PrinterDriverCapabilityDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // One-time token modal (only populated directly after register or rotate)
  const [provisionedToken, setProvisionedToken] = useState<PrintBridgeProvisionedDto | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  // Ticket preview modal
  const [previewJob, setPreviewJob] = useState<PrintJobDto | null>(null);

  // Register bridge form
  const [deviceName, setDeviceName] = useState('');
  const [osPlatform, setOsPlatform] = useState<PrintBridgePlatform>('WINDOWS');
  const [tokenTtlDays, setTokenTtlDays] = useState(90);

  // Add printer form
  const [printerName, setPrinterName] = useState('');
  const [bridgeDeviceId, setBridgeDeviceId] = useState('');
  const [transport, setTransport] = useState<PrinterTransport>('USB');
  const [driverProtocol, setDriverProtocol] = useState<PrinterDriverProtocol>('ESCPOS');
  const [endpointHint, setEndpointHint] = useState('');
  const [paperWidthMm, setPaperWidthMm] = useState<58 | 80>(80);
  const [copies, setCopies] = useState(1);
  const [isDefaultKitchen, setIsDefaultKitchen] = useState(true);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [devRes, prRes, jobRes, drvRes] = await Promise.all([
        apiRequest<PrintBridgeDeviceDto[]>('/print-bridges'),
        apiRequest<PrinterDto[]>('/printers'),
        apiRequest<PrintJobDto[]>('/print-jobs?limit=50'),
        apiRequest<PrinterDriverCapabilityDto[]>('/printers/drivers'),
      ]);
      setDevices(devRes);
      setPrinters(prRes);
      setJobs(jobRes);
      setDrivers(drvRes);
      if (!bridgeDeviceId) {
        const active = devRes.find((d) => !d.revokedAt);
        if (active) setBridgeDeviceId(active.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load print bridge data.');
    } finally {
      setLoading(false);
    }
  }, [bridgeDeviceId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleRegisterBridge = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusyId('register-bridge');
    try {
      const res = await apiRequest<PrintBridgeProvisionedDto>('/print-bridges', {
        method: 'POST',
        body: JSON.stringify({
          deviceName: deviceName.trim(),
          osPlatform,
          tokenTtlDays: Number(tokenTtlDays) || 90,
        }),
      });
      setProvisionedToken(res);
      setCopiedToken(false);
      setDeviceName('');
      setBridgeDeviceId(res.device.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to register print bridge.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRotateToken = async (deviceId: string) => {
    setError(null);
    setNotice(null);
    setBusyId(deviceId);
    try {
      const res = await apiRequest<PrintBridgeProvisionedDto>(
        `/print-bridges/${encodeURIComponent(deviceId)}/rotate-token`,
        {
          method: 'POST',
          body: JSON.stringify({ tokenTtlDays: 90 }),
        },
      );
      setProvisionedToken(res);
      setCopiedToken(false);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to rotate bridge token.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    setError(null);
    setNotice(null);
    setBusyId(deviceId);
    try {
      await apiRequest<PrintBridgeDeviceDto>(
        `/print-bridges/${encodeURIComponent(deviceId)}/revoke`,
        { method: 'POST' },
      );
      setNotice('Bridge device revoked. Its credentials are permanently invalidated.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to revoke bridge device.');
    } finally {
      setBusyId(null);
    }
  };

  const handleCreatePrinter = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusyId('create-printer');
    try {
      await apiRequest<PrinterDto>('/printers', {
        method: 'POST',
        body: JSON.stringify({
          bridgeDeviceId,
          name: printerName.trim(),
          transport,
          driverProtocol,
          endpointHint: endpointHint.trim(),
          paperWidthMm,
          copies,
          isDefaultKitchen,
          isActive: true,
        }),
      });
      setPrinterName('');
      setEndpointHint('');
      setNotice('Kitchen printer saved.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create printer.');
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleDefaultPrinter = async (printer: PrinterDto) => {
    setError(null);
    setBusyId(printer.id);
    try {
      await apiRequest<PrinterDto>(`/printers/${encodeURIComponent(printer.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ isDefaultKitchen: true, isActive: true }),
      });
      setNotice(`"${printer.name}" is now the default kitchen printer.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update default printer.');
    } finally {
      setBusyId(null);
    }
  };

  const handleTestSlip = async (printer: PrinterDto) => {
    setError(null);
    setBusyId(`test-${printer.id}`);
    try {
      await apiRequest<PrintJobDto>(`/printers/${encodeURIComponent(printer.id)}/test-slip`, {
        method: 'POST',
      });
      setNotice(`Test slip queued for "${printer.name}". Awaiting Local Print Bridge acknowledgement.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to queue test slip.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRetryJob = async (jobId: string) => {
    setError(null);
    setBusyId(jobId);
    try {
      await apiRequest<PrintJobDto>(`/print-jobs/${encodeURIComponent(jobId)}/retry`, {
        method: 'POST',
      });
      setNotice('Print job re-queued for retry.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to retry print job.');
    } finally {
      setBusyId(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    setError(null);
    setBusyId(jobId);
    try {
      await apiRequest<PrintJobDto>(`/print-jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Cancelled from Printers console' }),
      });
      setNotice('Print job cancelled.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to cancel print job.');
    } finally {
      setBusyId(null);
    }
  };

  const activeDevices = devices.filter((d) => !d.revokedAt);

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Local Print Bridge & Kitchen Printers
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Connect restaurant-side USB, Wi-Fi/Ethernet, and Bluetooth thermal printers using rotatable bridge credentials. Printing never modifies order or payment status.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div>
      )}
      {notice && (
        <div className="flex items-center justify-between border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-900">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-xs font-medium underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Bridge Devices */}
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h2 className="text-sm font-semibold text-slate-900">Registered Bridge Devices</h2>
          </div>
          {devices.length === 0 ? (
            <p className="px-5 py-6 text-sm text-slate-500">
              No Local Print Bridge devices registered yet. Register your restaurant computer or tablet host to enable kitchen printing.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Device</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="px-4 py-2.5 font-medium">Token</th>
                    <th className="px-4 py-2.5 font-medium">Last Seen</th>
                    {canManage && <th className="px-4 py-2.5 text-right font-medium">Actions</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {devices.map((d) => (
                    <tr key={d.id}>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900">{d.deviceName}</div>
                        <div className="text-slate-500">{d.osPlatform}</div>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-block border px-2 py-0.5 font-mono text-[11px] font-medium ${
                            d.revokedAt ? STATUS_BADGE.OFFLINE : STATUS_BADGE[d.healthStatus] ?? STATUS_BADGE.UNKNOWN
                          }`}
                        >
                          {d.revokedAt ? 'REVOKED' : d.healthStatus}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-600">
                        <div>{d.tokenPrefix ? `${d.tokenPrefix}…` : '—'}</div>
                        <div className="text-[11px] text-slate-400">
                          Exp: {formatDateTime(d.tokenExpiresAt, restaurant.timeZone)}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {formatDateTime(d.lastSeenAt, restaurant.timeZone)}
                      </td>
                      {canManage && (
                        <td className="px-4 py-3 text-right whitespace-nowrap space-x-2">
                          {!d.revokedAt && (
                            <>
                              <button
                                type="button"
                                disabled={busyId === d.id}
                                onClick={() => void handleRotateToken(d.id)}
                                className="inline-flex items-center gap-1 border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                              >
                                <KeyRound className="h-3 w-3" />
                                Rotate
                              </button>
                              <button
                                type="button"
                                disabled={busyId === d.id}
                                onClick={() => void handleRevokeDevice(d.id)}
                                className="inline-flex items-center gap-1 border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100"
                              >
                                <Trash2 className="h-3 w-3" />
                                Revoke
                              </button>
                            </>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {canManage && (
          <form onSubmit={(e) => void handleRegisterBridge(e)} className="border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">Register Bridge Host</h2>
            <div>
              <label className="block text-xs font-medium text-slate-700">Device Name</label>
              <input
                required
                minLength={2}
                maxLength={80}
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                placeholder="Kitchen Counter PC"
                className="mt-1 w-full border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700">OS Platform</label>
                <select
                  value={osPlatform}
                  onChange={(e) => setOsPlatform(e.target.value as PrintBridgePlatform)}
                  className="mt-1 w-full border border-slate-300 px-2.5 py-2 text-sm"
                >
                  {PRINT_BRIDGE_PLATFORMS.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700">Token TTL (days)</label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={tokenTtlDays}
                  onChange={(e) => setTokenTtlDays(Number(e.target.value))}
                  className="mt-1 w-full border border-slate-300 px-2.5 py-2 text-sm"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={busyId === 'register-bridge'}
              className="inline-flex w-full items-center justify-center gap-1.5 bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" />
              Register & Issue Token
            </button>
          </form>
        )}
      </div>

      {/* Printers */}
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h2 className="text-sm font-semibold text-slate-900">Configured Kitchen Printers</h2>
          </div>
          {printers.length === 0 ? (
            <p className="px-5 py-6 text-sm text-slate-500">
              No printers configured yet. Physical hardware verification requires running the Local Print Bridge host on the restaurant LAN/USB network.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Printer</th>
                    <th className="px-4 py-2.5 font-medium">Transport / Driver</th>
                    <th className="px-4 py-2.5 font-medium">Paper</th>
                    <th className="px-4 py-2.5 font-medium">Health</th>
                    {canManage && <th className="px-4 py-2.5 text-right font-medium">Actions</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {printers.map((p) => (
                    <tr key={p.id}>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2 font-semibold text-slate-900">
                          <Printer className="h-3.5 w-3.5 text-slate-500" />
                          <span>{p.name}</span>
                          {p.isDefaultKitchen && (
                            <span className="border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[10px] font-semibold text-teal-800">
                              DEFAULT
                            </span>
                          )}
                        </div>
                        <div className="text-slate-500">{p.bridgeDeviceName} · {p.endpointHint}</div>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-700">
                        <div>{p.transport}</div>
                        <div className="text-[11px] text-slate-500">{p.driverProtocol}</div>
                      </td>
                      <td className="px-4 py-3 text-slate-700">
                        {p.paperWidthMm}mm · {p.copies}x
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-block border px-2 py-0.5 font-mono text-[11px] font-medium ${STATUS_BADGE[p.healthStatus] ?? STATUS_BADGE.UNKNOWN}`}>
                          {p.healthStatus}
                        </span>
                        {p.lastError && <div className="mt-1 max-w-[180px] truncate text-[11px] text-red-700">{p.lastError}</div>}
                      </td>
                      {canManage && (
                        <td className="px-4 py-3 text-right whitespace-nowrap space-x-2">
                          {!p.isDefaultKitchen && (
                            <button
                              type="button"
                              disabled={busyId === p.id}
                              onClick={() => void handleToggleDefaultPrinter(p)}
                              className="border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                            >
                              Set Default
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busyId === `test-${p.id}`}
                            onClick={() => void handleTestSlip(p)}
                            className="border border-teal-300 bg-teal-50 px-2.5 py-1 text-[11px] font-medium text-teal-800 hover:bg-teal-100"
                          >
                            Test Slip
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {canManage && (
          <form onSubmit={(e) => void handleCreatePrinter(e)} className="border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">Add Kitchen Printer</h2>
            <div>
              <label className="block text-xs font-medium text-slate-700">Bridge Device</label>
              <select
                required
                value={bridgeDeviceId}
                onChange={(e) => setBridgeDeviceId(e.target.value)}
                className="mt-1 w-full border border-slate-300 px-2.5 py-2 text-sm"
              >
                <option value="">Select bridge device…</option>
                {activeDevices.map((d) => (
                  <option key={d.id} value={d.id}>{d.deviceName} ({d.osPlatform})</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700">Printer Name</label>
              <input
                required
                minLength={2}
                maxLength={80}
                value={printerName}
                onChange={(e) => setPrinterName(e.target.value)}
                placeholder="Hot Kitchen Thermal"
                className="mt-1 w-full border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700">Transport</label>
                <select
                  value={transport}
                  onChange={(e) => setTransport(e.target.value as PrinterTransport)}
                  className="mt-1 w-full border border-slate-300 px-2.5 py-2 text-sm"
                >
                  {PRINTER_TRANSPORTS.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700">Protocol</label>
                <select
                  value={driverProtocol}
                  onChange={(e) => setDriverProtocol(e.target.value as PrinterDriverProtocol)}
                  className="mt-1 w-full border border-slate-300 px-2.5 py-2 text-sm"
                >
                  {PRINTER_DRIVER_PROTOCOLS.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700">Local Endpoint Hint</label>
              <input
                required
                value={endpointHint}
                onChange={(e) => setEndpointHint(e.target.value)}
                placeholder="USB001 or 192.168.1.50:9100"
                className="mt-1 w-full border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700">Paper Width</label>
                <select
                  value={paperWidthMm}
                  onChange={(e) => setPaperWidthMm(Number(e.target.value) === 58 ? 58 : 80)}
                  className="mt-1 w-full border border-slate-300 px-2.5 py-2 text-sm"
                >
                  <option value={80}>80mm (48 cols)</option>
                  <option value={58}>58mm (32 cols)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700">Copies</label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  value={copies}
                  onChange={(e) => setCopies(Number(e.target.value))}
                  className="mt-1 w-full border border-slate-300 px-2.5 py-2 text-sm"
                />
              </div>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={isDefaultKitchen}
                onChange={(e) => setIsDefaultKitchen(e.target.checked)}
              />
              Set as default kitchen printer (auto-queues on KDS Accept)
            </label>
            <button
              type="submit"
              disabled={busyId === 'create-printer' || !bridgeDeviceId}
              className="inline-flex w-full items-center justify-center gap-1.5 bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" />
              Save Printer
            </button>
          </form>
        )}
      </div>

      {/* Print Jobs Queue */}
      <div className="border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-5 py-3.5">
          <h2 className="text-sm font-semibold text-slate-900">Print Job Queue & History</h2>
        </div>
        {jobs.length === 0 ? (
          <p className="px-5 py-6 text-sm text-slate-500">
            No print jobs queued yet. Jobs appear when KDS accepts a verified PAID order or when you send a test slip.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Type / Ref</th>
                  <th className="px-4 py-2.5 font-medium">Printer</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium">Attempts</th>
                  <th className="px-4 py-2.5 font-medium">Last Error</th>
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {jobs.map((j) => (
                  <tr key={j.id}>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900">{j.jobType}</div>
                      <div className="font-mono text-[11px] text-slate-500">
                        {j.ticketPayload?.orderNumber ?? j.id.slice(0, 8)}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      <div>{j.printerName}</div>
                      <div className="text-[11px] text-slate-500">{j.driverProtocol} · {j.paperWidthMm}mm</div>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-block border px-2 py-0.5 font-mono text-[11px] font-medium ${STATUS_BADGE[j.status] ?? STATUS_BADGE.QUEUED}`}>
                        {j.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-700">
                      {j.attempts}/{j.maxAttempts}
                    </td>
                    <td className="px-4 py-3 text-red-700 max-w-[220px] truncate">
                      {j.lastError ?? '—'}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap space-x-2">
                      <button
                        type="button"
                        onClick={() => setPreviewJob(j)}
                        className="inline-flex items-center gap-1 border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Eye className="h-3 w-3" />
                        Slip
                      </button>
                      {canReprint && j.status === 'FAILED' && j.attempts < j.maxAttempts && (
                        <button
                          type="button"
                          disabled={busyId === j.id}
                          onClick={() => void handleRetryJob(j.id)}
                          className="inline-flex items-center gap-1 border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Retry
                        </button>
                      )}
                      {canManage && (j.status === 'QUEUED' || j.status === 'FAILED') && (
                        <button
                          type="button"
                          disabled={busyId === j.id}
                          onClick={() => void handleCancelJob(j.id)}
                          className="inline-flex items-center gap-1 border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100"
                        >
                          <X className="h-3 w-3" />
                          Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Supported Protocols Reference */}
      {drivers.length > 0 && (
        <div className="border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h2 className="text-sm font-semibold text-slate-900">Supported Printer Protocols (Hardware Verification Pending)</h2>
          </div>
          <div className="grid divide-y divide-slate-100 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-3">
            {drivers.map((drv) => (
              <div key={drv.protocol} className="p-4 border-b border-slate-100">
                <div className="font-mono text-xs font-semibold text-slate-900">{drv.protocol}</div>
                <div className="mt-0.5 text-xs text-slate-700">{drv.displayName}</div>
                <div className="mt-1 text-[11px] text-slate-500">
                  {drv.supportedTransports.join(' · ')} · {drv.supportedPaperWidthsMm.join('/')}mm
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* One-Time Bridge Token Modal */}
      {provisionedToken && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-lg border border-slate-300 bg-white p-6 space-y-4">
            <div className="flex items-start gap-3">
              <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Bridge Device Token (Shown Once)
                </h3>
                <p className="mt-1 text-xs text-slate-600">{provisionedToken.tokenWarning}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 border border-slate-300 bg-slate-50 p-3">
              <code className="flex-1 break-all font-mono text-xs text-slate-900">
                {provisionedToken.deviceToken}
              </code>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(provisionedToken.deviceToken);
                  setCopiedToken(true);
                }}
                className="inline-flex items-center gap-1 border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
              >
                {copiedToken ? <Check className="h-3.5 w-3.5 text-teal-700" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedToken ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setProvisionedToken(null)}
                className="bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
              >
                I have stored this token securely
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Kitchen Ticket Preview Modal */}
      {previewJob && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md border border-slate-300 bg-white p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                Kitchen Ticket Preview ({previewJob.paperWidthMm}mm · {previewJob.driverProtocol})
              </h3>
              <button
                type="button"
                onClick={() => setPreviewJob(null)}
                className="text-slate-500 hover:text-slate-900"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="max-h-96 overflow-auto border border-slate-200 bg-slate-50 p-4 font-mono text-xs leading-relaxed text-slate-900 whitespace-pre">
              {previewJob.ticketText ?? 'No plain-text preview available.'}
            </pre>
            <p className="text-[11px] text-slate-500">
              Kitchen slips include PAID confirmation and preparation details only — zero prices, taxes, or customer payment details.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
