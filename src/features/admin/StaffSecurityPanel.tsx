import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Copy, ExternalLink, KeyRound, LogOut, ShieldCheck, UserPlus } from 'lucide-react';
import { apiRequest, ApiRequestError } from '../../lib/apiClient.ts';
import { formatDateTimeInTimeZone, getEffectiveTimeZone } from '../../../shared/datetime.ts';
import type { RoleKey } from '../../../shared/constants/domain.ts';
import type {
  ActiveSessionDto,
  SessionInfoDto,
  StaffInviteDto,
  StaffMemberDto,
} from '../../../shared/types/contracts.ts';

interface Props {
  session: ActiveSessionDto;
  timeZone?: string | null;
  canManageStaff: boolean;
  onOpenInvitePath: (invitePath: string) => void;
  onSignedOut: () => void;
  onRefreshAudit: () => void;
}

const TENANT_ROLES: Exclude<RoleKey, 'SUPER_ADMIN'>[] = [
  'OWNER',
  'ADMIN',
  'MANAGER',
  'ORDER_MANAGER',
  'CASHIER',
  'WAITER',
  'KITCHEN_STAFF',
];

export function StaffSecurityPanel({
  session,
  timeZone,
  canManageStaff,
  onOpenInvitePath,
  onSignedOut,
  onRefreshAudit,
}: Props) {
  const [members, setMembers] = useState<StaffMemberDto[]>([]);
  const [invites, setInvites] = useState<StaffInviteDto[]>([]);
  const [sessions, setSessions] = useState<SessionInfoDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Invite form state
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState<Exclude<RoleKey, 'SUPER_ADMIN'>>('WAITER');
  const [inviteHours, setInviteHours] = useState(48);
  const [latestInvitePath, setLatestInvitePath] = useState<string | null>(null);

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const sessList = await apiRequest<SessionInfoDto[]>('/auth/sessions');
      setSessions(sessList);
      if (canManageStaff) {
        const staffRes = await apiRequest<{ members: StaffMemberDto[]; invites: StaffInviteDto[] }>(
          '/staff',
        );
        setMembers(staffRes.members);
        setInvites(staffRes.invites);
      } else {
        setMembers([]);
        setInvites([]);
      }
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to load security details.');
    } finally {
      setLoading(false);
    }
  }, [canManageStaff]);

  useEffect(() => {
    void loadData();
  }, [loadData, session.sessionId, session.role]);

  const assignableRoles =
    session.role === 'OWNER'
      ? TENANT_ROLES
      : TENANT_ROLES.filter((r) => r !== 'OWNER' && r !== 'ADMIN');

  const handleInvite = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    setLatestInvitePath(null);
    try {
      const res = await apiRequest<{
        invite: StaffInviteDto;
        invitePath: string;
      }>('/staff/invites', {
        method: 'POST',
        body: {
          email: inviteEmail.trim(),
          fullName: inviteName.trim(),
          role: inviteRole,
          expiresInHours: inviteHours,
        },
      });
      setInviteEmail('');
      setInviteName('');
      setLatestInvitePath(res.invitePath);
      setNotice(`Invitation created for ${res.invite.email} (${res.invite.role}).`);
      onRefreshAudit();
      await loadData();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to create invitation.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/staff/invites/${inviteId}`, { method: 'DELETE' });
      setNotice('Invitation revoked.');
      onRefreshAudit();
      await loadData();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to revoke invitation.');
    } finally {
      setBusy(false);
    }
  };

  const handleChangeRole = async (
    membershipId: string,
    role: Exclude<RoleKey, 'SUPER_ADMIN'>,
  ) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await apiRequest<StaffMemberDto>(`/staff/${membershipId}/role`, {
        method: 'PATCH',
        body: { role },
      });
      if (updated.membershipId === session.membershipId) {
        onSignedOut();
        return;
      }
      setNotice(
        `Updated ${updated.fullName} to ${updated.role}. Active sessions revoked so new permissions apply immediately.`,
      );
      onRefreshAudit();
      await loadData();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to change role.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleMemberStatus = async (member: StaffMemberDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await apiRequest<StaffMemberDto>(`/staff/${member.membershipId}/status`, {
        method: 'PATCH',
        body: { isActive: !member.isActive },
      });
      setNotice(
        updated.isActive
          ? `${updated.fullName} reactivated.`
          : `${updated.fullName} deactivated and all active sessions revoked immediately.`,
      );
      onRefreshAudit();
      await loadData();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update staff status.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ revoked: boolean; signedOutCurrent: boolean }>(
        `/auth/sessions/${sessionId}`,
        { method: 'DELETE' },
      );
      if (res.signedOutCurrent) {
        onSignedOut();
        return;
      }
      setNotice('Device session revoked.');
      onRefreshAudit();
      await loadData();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to revoke session.');
    } finally {
      setBusy(false);
    }
  };

  const handleLogoutAll = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest('/auth/logout-all', { method: 'POST' });
      onSignedOut();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to revoke sessions.');
      setBusy(false);
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ updated: boolean; message: string }>('/auth/change-password', {
        method: 'POST',
        body: { currentPassword, newPassword },
      });
      setCurrentPassword('');
      setNewPassword('');
      setNotice(res.message);
      onRefreshAudit();
      await loadData();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update password.');
    } finally {
      setBusy(false);
    }
  };

  const copyInviteUrl = async (invitePath: string) => {
    const fullUrl = `${window.location.origin}${invitePath}`;
    await navigator.clipboard.writeText(fullUrl).catch(() => undefined);
    setNotice('Invite link copied to clipboard.');
  };

  return (
    <div className="space-y-6">
      {notice && (
        <div className="border border-teal-200 bg-teal-50 px-4 py-3 text-xs font-medium text-teal-900">
          {notice}
        </div>
      )}
      {error && (
        <div className="border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
          {error}
        </div>
      )}

      {canManageStaff && (
        <div className="grid gap-6 lg:grid-cols-2">
          <form onSubmit={handleInvite} className="space-y-4 border border-slate-200 bg-white p-6">
            <div className="flex items-center gap-2 border-b border-slate-200 pb-3">
              <UserPlus className="h-4 w-4 text-teal-700" />
              <div>
                <h2 className="text-base font-semibold text-slate-900">Invite staff member</h2>
                <p className="text-xs text-slate-500">
                  Stores only a SHA-256 hash of the one-time invitation token.
                </p>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Full name</span>
                <input
                  required
                  minLength={2}
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  placeholder="Alex Rivera"
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Email</span>
                <input
                  required
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="staff@restaurant.example"
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Role</span>
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as Exclude<RoleKey, 'SUPER_ADMIN'>)}
                  className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                >
                  {assignableRoles.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Expiry (hours)</span>
                <input
                  type="number"
                  min={1}
                  max={168}
                  value={inviteHours}
                  onChange={(e) => setInviteHours(Number(e.target.value) || 48)}
                  className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>
            </div>

            <button
              type="submit"
              disabled={busy}
              className="rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
            >
              Generate invite link
            </button>

            {latestInvitePath && (
              <div className="space-y-2 border border-teal-200 bg-teal-50 p-3 text-xs">
                <p className="font-medium text-teal-900">
                  One-time invite link generated (shown once — copy or open now):
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void copyInviteUrl(latestInvitePath)}
                    className="inline-flex items-center gap-1 rounded border border-teal-700 bg-white px-2.5 py-1 font-medium text-teal-800 hover:bg-teal-100"
                  >
                    <Copy className="h-3 w-3" />
                    Copy invite link
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenInvitePath(latestInvitePath)}
                    className="inline-flex items-center gap-1 rounded bg-teal-700 px-2.5 py-1 font-medium text-white hover:bg-teal-800"
                  >
                    <ExternalLink className="h-3 w-3" />
                    Open accept page
                  </button>
                </div>
              </div>
            )}
          </form>

          <section className="border border-slate-200 bg-white p-6">
            <div className="flex items-center justify-between gap-3 border-b border-slate-200 pb-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Invitations</h2>
                <p className="text-xs text-slate-500">{invites.length} total invitation record(s)</p>
              </div>
            </div>
            {loading ? (
              <p className="pt-4 text-xs text-slate-500">Loading invitations...</p>
            ) : invites.length === 0 ? (
              <p className="pt-4 text-sm text-slate-500">No invitations sent yet.</p>
            ) : (
              <div className="mt-3 max-h-72 divide-y divide-slate-100 overflow-y-auto">
                {invites.map((inv) => (
                  <div key={inv.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-slate-900">
                        {inv.fullName} · <span className="font-mono">{inv.role}</span>
                      </p>
                      <p className="truncate text-slate-500">
                        {inv.email} · {inv.status}
                        {inv.expiresAt
                          ? ` · Expires ${formatDateTimeInTimeZone(inv.expiresAt, timeZone)}`
                          : ''}
                      </p>
                    </div>
                    {inv.status === 'PENDING' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRevokeInvite(inv.id)}
                        className="shrink-0 rounded border border-slate-300 px-2 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {canManageStaff && (
        <section className="overflow-x-auto border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-6 py-4">
            <h2 className="text-base font-semibold text-slate-900">Team members</h2>
            <p className="text-xs text-slate-500">
              Changing a role or deactivating a member immediately revokes all of their active sessions.
            </p>
          </div>
          {members.length === 0 ? (
            <p className="p-6 text-sm text-slate-500">No staff members found.</p>
          ) : (
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-xs text-slate-500">
                  <th className="px-6 py-3 font-medium">Member</th>
                  <th className="px-6 py-3 font-medium">Role</th>
                  <th className="px-6 py-3 font-medium">Status</th>
                  <th className="px-6 py-3 font-medium">
                    Last sign-in ({getEffectiveTimeZone(timeZone)})
                  </th>
                  <th className="px-6 py-3 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {members.map((m) => {
                  const locked = m.membershipId === session.membershipId;
                  const canManageRow =
                    session.role === 'OWNER' || (m.role !== 'OWNER' && m.role !== 'ADMIN');
                  return (
                    <tr key={m.membershipId}>
                      <td className="px-6 py-3">
                        <p className="font-medium text-slate-900">
                          {m.fullName} {locked ? <span className="text-xs text-slate-500">(you)</span> : null}
                        </p>
                        <p className="font-mono text-xs text-slate-500">{m.email}</p>
                      </td>
                      <td className="px-6 py-3">
                        <select
                          aria-label={`Role for ${m.fullName}`}
                          disabled={busy || !canManageRow}
                          value={m.role}
                          onChange={(e) =>
                            void handleChangeRole(
                              m.membershipId,
                              e.target.value as Exclude<RoleKey, 'SUPER_ADMIN'>,
                            )
                          }
                          className="rounded border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-900 disabled:opacity-60"
                        >
                          {TENANT_ROLES.filter(
                            (r) => session.role === 'OWNER' || (r !== 'OWNER' && r !== 'ADMIN') || r === m.role,
                          ).map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-6 py-3 text-xs">
                        <span className={m.isActive ? 'font-medium text-teal-800' : 'font-medium text-red-700'}>
                          {m.isActive ? 'Active' : 'Deactivated'}
                        </span>
                        {m.lockedUntil && (
                          <span className="ml-2 text-amber-700">
                            (Locked until {formatDateTimeInTimeZone(m.lockedUntil, timeZone)})
                          </span>
                        )}
                      </td>
                      <td className="px-6 py-3 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                        {m.lastLoginAt
                          ? formatDateTimeInTimeZone(m.lastLoginAt, timeZone)
                          : 'Never signed in'}
                      </td>
                      <td className="px-6 py-3 text-right">
                        <button
                          type="button"
                          disabled={busy || locked || !canManageRow}
                          onClick={() => void handleToggleMemberStatus(m)}
                          className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                        >
                          {m.isActive ? 'Deactivate' : 'Reactivate'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="border border-slate-200 bg-white p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-teal-700" />
              <div>
                <h2 className="text-base font-semibold text-slate-900">Your active sessions</h2>
                <p className="text-xs text-slate-500">
                  Short-lived HttpOnly access cookie + rotating refresh family · Times in{' '}
                  <span className="font-mono">{getEffectiveTimeZone(timeZone)}</span>
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleLogoutAll()}
              className="inline-flex items-center gap-1 rounded border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
            >
              <LogOut className="h-3 w-3" />
              Sign out all devices
            </button>
          </div>

          {loading ? (
            <p className="pt-4 text-xs text-slate-500">Loading sessions...</p>
          ) : (
            <div className="mt-3 divide-y divide-slate-100">
              {sessions.map((s) => (
                <div key={s.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-slate-900">
                      {s.isCurrent ? 'Current session' : 'Other device session'}
                    </p>
                    <p className="truncate font-mono text-[11px] text-slate-500">
                      Started {formatDateTimeInTimeZone(s.createdAt, timeZone)}
                      {s.expiresAt
                        ? ` · Expires ${formatDateTimeInTimeZone(s.expiresAt, timeZone)}`
                        : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRevokeSession(s.id)}
                    className="shrink-0 rounded border border-slate-300 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <form onSubmit={handleChangePassword} className="space-y-4 border border-slate-200 bg-white p-6">
          <div className="flex items-center gap-2 border-b border-slate-200 pb-3">
            <KeyRound className="h-4 w-4 text-teal-700" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">Change password</h2>
              <p className="text-xs text-slate-500">
                Updating your password automatically revokes all other active device sessions.
              </p>
            </div>
          </div>

          <label className="block space-y-1 text-xs font-medium text-slate-700">
            <span>Current password</span>
            <input
              required
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
            />
          </label>

          <label className="block space-y-1 text-xs font-medium text-slate-700">
            <span>New password (min 10 chars, upper, lower, number)</span>
            <input
              required
              type="password"
              minLength={10}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
            />
          </label>

          <button
            type="submit"
            disabled={busy}
            className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            Update password
          </button>
        </form>
      </div>
    </div>
  );
}
