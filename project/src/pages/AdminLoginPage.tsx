import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import {
  Lock,
  User,
  Eye,
  EyeOff,
  ShieldCheck,
  ArrowRight,
  ArrowLeft,
  Gift,
  Mail,
  CheckCircle2,
} from 'lucide-react';
import { useAdminAuth } from '@/context/AdminAuthContext';
import { useToast } from '@/components/Toast';
import { sanitizeEmail, checkRateLimit, resetRateLimit } from '@/lib/security';
import { supabase } from '@/lib/supabase';
import {
  formatPasswordResetRequestError,
  validateForgotPasswordEmail,
} from '@/lib/adminPasswordReset';

export default function AdminLoginPage() {
  const { login } = useAdminAuth();
  const { push } = useToast();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);

  const [mode, setMode] = useState<'login' | 'forgot'>('login');
  const [resetEmail, setResetEmail] = useState('');
  const [resetLoading, setResetLoading] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const openForgotPassword = () => {
    const prefill = email.trim() ? sanitizeEmail(email) : '';
    setResetEmail(prefill);
    setResetSent(false);
    setResetError(null);
    setMode('forgot');
  };

  const backToLogin = () => {
    setMode('login');
    setResetSent(false);
    setResetError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = sanitizeEmail(email);
    if (!cleanEmail || !password) {
      push('Enter your email and password', 'error');
      return;
    }

    // Rate-limiting: maximum 5 login attempts per minute
    const rateCheck = checkRateLimit('admin:login', 5, 60);
    if (!rateCheck.allowed) {
      push(`Too many login attempts. Please wait ${rateCheck.retryAfterSeconds} seconds before trying again.`, 'error');
      return;
    }

    setLoading(true);
    const res = await login(cleanEmail, password);
    setLoading(false);
    if (res.ok) {
      resetRateLimit('admin:login');
      push('Welcome back, admin', 'success');
      navigate('/admin/dashboard', { replace: true });
    } else {
      push(res.error ?? 'Login failed', 'error');
    }
  };

  const handleForgotSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setResetError(null);

    const validation = validateForgotPasswordEmail(resetEmail);
    if (!validation.valid) {
      const msg = validation.error ?? 'Enter a valid admin email address.';
      setResetError(msg);
      push(msg, 'error');
      return;
    }

    const rateCheck = checkRateLimit('admin:password-reset', 5, 60);
    if (!rateCheck.allowed) {
      const msg = `Too many password reset attempts. Please wait ${rateCheck.retryAfterSeconds} seconds before trying again.`;
      setResetError(msg);
      push(msg, 'error');
      return;
    }

    setResetLoading(true);
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(validation.email, {
        redirectTo: `${window.location.origin}/admin/reset-password`,
      });
      if (error) {
        const msg = formatPasswordResetRequestError(error);
        setResetError(msg);
        push(msg, 'error');
        return;
      }
      setResetSent(true);
      push('Password reset link sent to your email. Please check your inbox.', 'success');
    } catch (err) {
      const msg = formatPasswordResetRequestError(err);
      setResetError(msg);
      push(msg, 'error');
    } finally {
      setResetLoading(false);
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
            <ShieldCheck className="h-3.5 w-3.5" /> Admin Console
          </span>
          <h1 className="mt-5 font-display text-4xl font-extrabold leading-tight">
            Run your marketplace,<br />one dashboard away.
          </h1>
          <p className="mt-4 text-brand-100 max-w-md leading-relaxed">
            Track gift card sales, review corporate inquiries and manage your
            marketplace — all from a single secure admin panel.
          </p>

          <div className="mt-10 space-y-3">
            {[
              'Real-time sales analytics',
              'Corporate inquiry pipeline',
              'Customer & order management',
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

      {/* Right login form */}
      <div className="flex items-center justify-center p-6 sm:p-10 bg-gradient-to-b from-brand-50/40 to-white">
        <div className="w-full max-w-md">
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-500 hover:text-brand-700 mb-8 transition-colors"
          >
            <ArrowLeft className="h-4 w-4" /> Back to site
          </Link>

          <div className="lg:hidden flex items-center gap-2.5 mb-8">
            <span className="grid place-items-center h-10 w-10 rounded-2xl bg-gradient-to-br from-brand-600 to-brand-800 text-white">
              <Gift className="h-5 w-5" />
            </span>
            <span className="font-display text-xl font-extrabold text-slate-900">
              Gyft<span className="text-gradient">Kart</span>
            </span>
          </div>

          {mode === 'login' ? (
            <>
              <h2 className="font-display text-3xl font-extrabold text-slate-900">Admin sign in</h2>
              <p className="mt-2 text-sm text-slate-500">
                Enter your credentials to access the GyftKart admin console.
              </p>

              <form onSubmit={handleSubmit} className="mt-8 space-y-5">
                <div>
                  <label
                    htmlFor="admin-email"
                    className="block text-sm font-bold text-slate-800 mb-2"
                  >
                    Email
                  </label>
                  <div className="relative">
                    <User className="absolute left-4 top-1/2 -translate-y-1/2 h-5 w-5 text-slate-400" />
                    <input
                      id="admin-email"
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="admin@company.com"
                      autoComplete="username"
                      className="w-full rounded-2xl border-2 border-slate-200 bg-white pl-11 pr-4 py-3.5 text-sm outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-100 transition-colors"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label
                      htmlFor="admin-password"
                      className="block text-sm font-bold text-slate-800"
                    >
                      Password
                    </label>
                    <button
                      type="button"
                      onClick={openForgotPassword}
                      className="text-xs font-semibold text-brand-600 hover:text-brand-700 transition-colors"
                    >
                      Forgot password?
                    </button>
                  </div>
                  <div className="relative">
                    <Lock className="absolute left-4 top-1/2 -translate-y-1/2 h-5 w-5 text-slate-400" />
                    <input
                      id="admin-password"
                      type={show ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      autoComplete="current-password"
                      className="w-full rounded-2xl border-2 border-slate-200 bg-white pl-11 pr-12 py-3.5 text-sm outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-100 transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setShow((v) => !v)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 grid place-items-center h-8 w-8 rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                      aria-label={show ? 'Hide password' : 'Show password'}
                    >
                      {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-brand-600 to-brand-700 px-5 py-4 text-sm font-bold text-white hover:shadow-glow transition-shadow disabled:opacity-70 disabled:cursor-not-allowed"
                >
                  {loading ? (
                    <>
                      <span className="h-4 w-4 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                      Signing in…
                    </>
                  ) : (
                    <>
                      Sign in to console <ArrowRight className="h-4 w-4" />
                    </>
                  )}
                </button>
              </form>
            </>
          ) : (
            <>
              <h2 className="font-display text-3xl font-extrabold text-slate-900">
                Reset admin password
              </h2>
              <p className="mt-2 text-sm text-slate-500">
                Enter your registered admin email and we&apos;ll send a link to reset your password.
              </p>

              {resetSent ? (
                <div className="mt-8 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-6">
                  <div className="flex items-start gap-3">
                    <span className="grid place-items-center h-10 w-10 shrink-0 rounded-xl bg-emerald-100 text-emerald-600">
                      <CheckCircle2 className="h-5 w-5" />
                    </span>
                    <div>
                      <p className="text-sm font-bold text-slate-900">Check your inbox</p>
                      <p className="mt-1 text-sm text-slate-600 leading-relaxed">
                        Password reset link sent to your email. Please check your inbox and follow
                        the link to set a new password.
                      </p>
                    </div>
                  </div>
                  <div className="mt-6 flex flex-col gap-3">
                    <button
                      type="button"
                      onClick={backToLogin}
                      className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-brand-600 to-brand-700 px-5 py-3.5 text-sm font-bold text-white hover:shadow-glow transition-shadow"
                    >
                      <ArrowLeft className="h-4 w-4" /> Back to sign in
                    </button>
                    <button
                      type="button"
                      onClick={() => setResetSent(false)}
                      className="w-full text-xs font-semibold text-slate-500 hover:text-brand-700 py-1.5 transition-colors"
                    >
                      Use a different email address
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleForgotSubmit} className="mt-8 space-y-5">
                  {resetError && (
                    <div
                      role="alert"
                      className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-700"
                    >
                      {resetError}
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="admin-reset-email"
                      className="block text-sm font-bold text-slate-800 mb-2"
                    >
                      Admin Email
                    </label>
                    <div className="relative">
                      <Mail className="absolute left-4 top-1/2 -translate-y-1/2 h-5 w-5 text-slate-400" />
                      <input
                        id="admin-reset-email"
                        type="email"
                        value={resetEmail}
                        onChange={(e) => {
                          setResetEmail(e.target.value);
                          if (resetError) setResetError(null);
                        }}
                        placeholder="admin@company.com"
                        autoComplete="email"
                        className="w-full rounded-2xl border-2 border-slate-200 bg-white pl-11 pr-4 py-3.5 text-sm outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-100 transition-colors"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={resetLoading}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-brand-600 to-brand-700 px-5 py-4 text-sm font-bold text-white hover:shadow-glow transition-shadow disabled:opacity-70 disabled:cursor-not-allowed"
                  >
                    {resetLoading ? (
                      <>
                        <span className="h-4 w-4 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                        Sending reset link…
                      </>
                    ) : (
                      <>
                        Send reset link <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={backToLogin}
                    className="w-full inline-flex items-center justify-center gap-1.5 text-sm font-semibold text-slate-500 hover:text-brand-700 py-2 transition-colors"
                  >
                    <ArrowLeft className="h-4 w-4" /> Back to sign in
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
