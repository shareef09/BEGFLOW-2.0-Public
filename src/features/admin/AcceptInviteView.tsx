import { useEffect, useState, type FormEvent } from 'react';
import { apiRequest, ApiRequestError, setCsrfToken } from '../../lib/apiClient.ts';
import { formatDateTimeInTimeZone } from '../../../shared/datetime.ts';
import type { ActiveSessionDto, PublicInvitePreviewDto } from '../../../shared/types/contracts.ts';

interface Props {
  token: string;
  onAccepted: (session: ActiveSessionDto) => void;
  onCancel: () => void;
}

export function AcceptInviteView({ token, onAccepted, onCancel }: Props) {
  const [preview, setPreview] = useState<PublicInvitePreviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    apiRequest<PublicInvitePreviewDto>(`/public/invites/${encodeURIComponent(token)}`, {
      skipAutoRefresh: true,
    })
      .then((data) => {
        if (!active) return;
        setPreview(data);
        setFullName(data.fullName);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(
          err instanceof ApiRequestError
            ? err.message
            : 'This invitation link is invalid or expired.',
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const session = await apiRequest<ActiveSessionDto>('/auth/accept-invite', {
        method: 'POST',
        body: {
          token,
          fullName: fullName.trim() || undefined,
          password,
        },
        skipAutoRefresh: true,
      });
      setCsrfToken(session.csrfToken);
      onAccepted(session);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to accept invitation.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-10">
      <section className="w-full max-w-md border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-6 py-5">
          <p className="text-xs font-medium text-teal-800">BEGFLOW 2.0 · Staff invitation</p>
          <h1 className="mt-1 font-display text-xl font-bold tracking-tight text-slate-900">
            Accept team invite
          </h1>
        </div>

        <div className="px-6 py-6">
          {loading ? (
            <p className="text-sm text-slate-600">Verifying invitation token...</p>
          ) : loadError || !preview ? (
            <div className="space-y-4">
              <p className="text-sm text-red-700">{loadError ?? 'Invitation unavailable.'}</p>
              <button
                type="button"
                onClick={onCancel}
                className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Go to sign in
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700 space-y-1">
                <p>
                  Restaurant: <span className="font-semibold text-slate-900">{preview.restaurantName}</span>
                </p>
                <p>
                  Email: <span className="font-mono text-slate-900">{preview.email}</span>
                </p>
                <p>
                  Assigned role: <span className="font-mono font-semibold text-teal-800">{preview.role}</span>
                </p>
                <p className="text-slate-500">
                  Expires: {formatDateTimeInTimeZone(preview.expiresAt, null)}
                </p>
              </div>

              <label className="block space-y-1 text-xs font-medium text-slate-700">
                <span>Full name</span>
                <input
                  required
                  minLength={2}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>

              <label className="block space-y-1 text-xs font-medium text-slate-700">
                <span>Create password (min 10 chars, upper, lower, number)</span>
                <input
                  required
                  type="password"
                  minLength={10}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>

              <label className="block space-y-1 text-xs font-medium text-slate-700">
                <span>Confirm password</span>
                <input
                  required
                  type="password"
                  minLength={10}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>

              {error && <p className="text-xs font-medium text-red-700">{error}</p>}

              <div className="flex items-center justify-between gap-3 pt-2">
                <button
                  type="button"
                  onClick={onCancel}
                  className="text-xs font-medium text-slate-600 underline hover:text-slate-900"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
                >
                  {busy ? 'Joining...' : 'Join restaurant'}
                </button>
              </div>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}
