import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Gift,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useToast } from '@/components/Toast';
import {
  clearCachedAdminSession,
  formatPasswordResetRequestError,
  MIN_ADMIN_PASSWORD_LENGTH,
  parseRecoveryParams,
  resolveRecoverySession,
  validateResetPassword,
  type RecoveryResolution,
} from '@/lib/adminPasswordReset';

type ResetPageState = 'checking' | 'ready' | 'invalid' | 'success';

// Deduplicates one-time recovery token exchanges (code / verifyOtp / setSession)
// across React StrictMode's mount -> unmount -> remount cycle in development.
const inFlightRecoveryByUrl = new Map<string, Promise<RecoveryResolution>>();

function resolveRecoveryOnce(
  key: string,
  runner: () => Promise<RecoveryResolution>
): Promise<RecoveryResolution> {
  if (!key || key === '|') {
    return runner();
  }
  const existing = inFlightRecoveryByUrl.get(key);
  if (existing) return existing;

  const promise = runner();
  inFlightRecoveryByUrl.set(key, promise);
  return promise;
}

export default function AdminResetPasswordPage() {
  const { push } = useToast();
  const navigate = useNavigate();

  const initialUrlRef = useRef<{ search: string; hash: string } | null>(null);
  if (initialUrlRef.current === null && typeof window !== 'undefined') {
    initialUrlRef.current = {
      search: window.location.search,
      hash: window.location.hash,
    };
  }

  const [status, setStatus] = useState<ResetPageState>('checking');
  const statusRef = useRef<ResetPageState>('checking');
  const updateStatus = (next: ResetPageState) => {
    statusRef.current = next;
    setStatus(next);
  };

  const [linkError, setLinkError] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const redirectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    const snapshot = initialUrlRef.current ?? {
      search: typeof window !== 'undefined' ? window.location.search : '',
      hash: typeof window !== 'undefined' ? window.location.hash : '',
    };
    const params = parseRecoveryParams(snapshot);

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active || statusRef.current === 'success') return;
      if ((event === 'PASSWORD_RECOVERY' || event === 'SIGNED_IN') && session) {
        updateStatus('ready');
      }
    });

    resolveRecoveryOnce(params.rawKey, () =>
      resolveRecoverySession({
        params,
        getSession: () => supabase.auth.getSession(),
        setSession: (tokens) => supabase.auth.setSession(tokens),
        exchangeCodeForSession: (code) => supabase.auth.exchangeCodeForSession(code),
        verifyOtp: (input) => supabase.auth.verifyOtp(input),
      })
    ).then((result) => {
      if (!active || statusRef.current === 'success') return;

      if (result.ok) {
        updateStatus('ready');
        if (typeof window !== 'undefined' && (window.location.hash || window.location.search)) {
          window.history.replaceState(window.history.state, '', window.location.pathname);
        }
      } else {
        setLinkError(result.error);
        updateStatus('invalid');
      }
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
      }
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const validation = validateResetPassword(newPassword, confirmPassword);
    if (!validation.valid) {
      const msg = validation.error ?? 'Please check your password.';
      setFormError(msg);
      push(msg, 'error');
      return;
    }

    setSubmitting(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) {
        const msg = formatPasswordResetRequestError(
          error,
          'Could not update password. Please request a new reset link.'
        );
        setFormError(msg);
        push(msg, 'error');
        return;
      }

      clearCachedAdminSession();
      if (initialUrlRef.current) {
        inFlightRecoveryByUrl.delete(`${initialUrlRef.current.search}|${initialUrlRef.current.hash}`);
      }
      await supabase.auth.signOut();

      updateStatus('success');
      push('Password updated successfully. Please sign in with your new password.', 'success');

      redirectTimerRef.current = window.setTimeout(() => {
        navigate('/admin', { replace: true });
      }, 1500);
    } catch (err) {
      const msg = formatPasswordResetRequestError(err, 'Unexpected error updating password.');
      setFormError(msg);
      push(msg, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen grid lg:grid-cols-2">
      {/* Left visual panel */}
      <div className="relative hidden lg:flex flex-col justify-between bg-brand-950 text-white p-12 overflow-hidden">
        <div className="absolute inset-0 bg-grid opacity-[0.08] pointer-events-none" />
        <div className="absolute -top-24 -left-16 h-80 w-80 rounded-full bg-brand-600/40 blur-3xl pointer-events-none" />
        <div className="absolute bottom-0 -right-20 h-96 w-96 rounded-full bg-gold-400/20 blur-3xl pointer-events-none" />

        <Link to="/" className="relative flex items-center gap-2.5 w-fit">
          <span className="grid place-items-center h-10 w-10 rounded-2xl bg-gradient-to-br from-brand-400 to-brand-600 text-white">
            <Gift className="h-5 w-5" />
          </span>
          <span className="font-display text-xl font-extrabold">
            Gyft<span className="text-gradient">Kart</span>
          </span>
        </Link>

        <div className="relative">
          <span className="inline-flex items-center gap-2 rounded-full bg-white/10 px-4 py-1.5 text-xs font-semibold text-brand-200 border border-white/10">
            <ShieldCheck className="h-3.5 w-3.5" /> Admin Console Security
          </span>
          <h1 className="mt-5 font-display text-4xl font-extrabold leading-tight">
            Secure your admin<br />credentials.
          </h1>
          <p className="mt-4 text-brand-100 max-w-md leading-relaxed">
            Set a strong new password to regain access to the GyftKart marketplace
            admin console.
          </p>

          <div className="mt-10 space-y-3">
            {[
              `Minimum ${MIN_ADMIN_PASSWORD_LENGTH} characters required`,
              'Single-use verified recovery link',
              'Fresh sign-in required after reset',
            ].map((item) => (
              <div key={item} className="flex items-center gap-3 text-sm text-brand-100">
                <span className="grid place-items-center h-6 w-6 rounded-full bg-white/15">
                  <ShieldCheck className="h-3.5 w-3.5" />
                </span>
                {item}
              </div>
            ))}
          </div>
        </div>

        <p className="relative text-xs text-brand-300">
          © {new Date().getFullYear()} GyftKart Technologies. Authorized access only.
        </p>
      </div>

      {/* Right recovery panel */}
      <div className="flex items-center justify-center p-6 sm:p-10 bg-gradient-to-b from-brand-50/40 to-white">
        <div className="w-full max-w-md">
          <Link
            to="/admin"
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-500 hover:text-brand-700 mb-8 transition-colors"
          >
            <ArrowLeft className="h-4 w-4" /> Back to Admin Sign In
          </Link>

          <div className="lg:hidden flex items-center gap-2.5 mb-8">
            <span className="grid place-items-center h-10 w-10 rounded-2xl bg-gradient-to-br from-brand-600 to-brand-800 text-white">
              <Gift className="h-5 w-5" />
            </span>
            <span className="font-display text-xl font-extrabold text-slate-900">
              Gyft<span className="text-gradient">Kart</span>
            </span>
          </div>

          {status === 'checking' && (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-xs">
              <div className="mx-auto h-8 w-8 rounded-full border-2 border-brand-200 border-t-brand-600 animate-spin" />
              <h2 className="mt-4 font-display text-xl font-extrabold text-slate-900">
                Verifying reset link…
              </h2>
              <p className="mt-2 text-sm text-slate-500">
                Please wait while we validate your password recovery session.
              </p>
            </div>
          )}

          {status === 'invalid' && (
            <div className="rounded-2xl border border-rose-200 bg-rose-50/70 p-6">
              <div className="flex items-start gap-3">
                <span className="grid place-items-center h-10 w-10 shrink-0 rounded-xl bg-rose-100 text-rose-600">
                  <AlertTriangle className="h-5 w-5" />
                </span>
                <div>
                  <h2 className="font-display text-xl font-extrabold text-slate-900">
                    Reset link invalid or expired
                  </h2>
                  <p className="mt-2 text-sm text-slate-600 leading-relaxed">{linkError}</p>
                </div>
              </div>
              <Link
                to="/admin"
                className="mt-6 w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-brand-600 to-brand-700 px-5 py-3.5 text-sm font-bold text-white hover:shadow-glow transition-shadow"
              >
                Back to Admin Sign In <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          )}

          {status === 'success' && (
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-6">
              <div className="flex items-start gap-3">
                <span className="grid place-items-center h-10 w-10 shrink-0 rounded-xl bg-emerald-100 text-emerald-600">
                  <CheckCircle2 className="h-5 w-5" />
                </span>
                <div>
                  <h2 className="font-display text-xl font-extrabold text-slate-900">
                    Password updated
                  </h2>
                  <p className="mt-2 text-sm text-slate-600 leading-relaxed">
                    Your admin password has been changed and your temporary recovery session has
                    been signed out. Redirecting to Admin Sign In…
                  </p>
                </div>
              </div>
              <Link
                to="/admin"
                className="mt-6 w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-brand-600 to-brand-700 px-5 py-3.5 text-sm font-bold text-white hover:shadow-glow transition-shadow"
              >
                Continue to Admin Sign In <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          )}

          {status === 'ready' && (
            <>
              <h2 className="font-display text-3xl font-extrabold text-slate-900">
                Set new password
              </h2>
              <p className="mt-2 text-sm text-slate-500">
                Enter and confirm a new password for your GyftKart admin account.
              </p>

              <form onSubmit={handleSubmit} className="mt-8 space-y-5">
                {formError && (
                  <div
                    role="alert"
                    className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-700"
                  >
                    {formError}
                  </div>
                )}

                <div>
                  <label
                    htmlFor="admin-new-password"
                    className="block text-sm font-bold text-slate-800 mb-2"
                  >
                    New Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-4 top-1/2 -translate-y-1/2 h-5 w-5 text-slate-400" />
                    <input
                      id="admin-new-password"
                      type={showNew ? 'text' : 'password'}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="••••••••"
                      autoComplete="new-password"
                      className="w-full rounded-2xl border-2 border-slate-200 bg-white pl-11 pr-12 py-3.5 text-sm outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-100 transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setShowNew((v) => !v)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 grid place-items-center h-8 w-8 rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                      aria-label={showNew ? 'Hide new password' : 'Show new password'}
                    >
                      {showNew ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="admin-confirm-password"
                    className="block text-sm font-bold text-slate-800 mb-2"
                  >
                    Confirm Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-4 top-1/2 -translate-y-1/2 h-5 w-5 text-slate-400" />
                    <input
                      id="admin-confirm-password"
                      type={showConfirm ? 'text' : 'password'}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="••••••••"
                      autoComplete="new-password"
                      className="w-full rounded-2xl border-2 border-slate-200 bg-white pl-11 pr-12 py-3.5 text-sm outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-100 transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirm((v) => !v)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 grid place-items-center h-8 w-8 rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                      aria-label={showConfirm ? 'Hide confirm password' : 'Show confirm password'}
                    >
                      {showConfirm ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-brand-600 to-brand-700 px-5 py-4 text-sm font-bold text-white hover:shadow-glow transition-shadow disabled:opacity-70 disabled:cursor-not-allowed"
                >
                  {submitting ? (
                    <>
                      <span className="h-4 w-4 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                      Updating password…
                    </>
                  ) : (
                    <>
                      Update password <ArrowRight className="h-4 w-4" />
                    </>
                  )}
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
