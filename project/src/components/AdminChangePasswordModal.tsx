import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, KeyRound, Loader2, Lock, X } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useAdminAuth } from '@/context/AdminAuthContext';
import { useToast } from '@/components/Toast';
import {
  executeAdminPasswordChange,
  MIN_ADMIN_PASSWORD_LENGTH,
  validateChangePassword,
} from '@/lib/adminPasswordReset';

interface AdminChangePasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface PasswordFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  show: boolean;
  onToggleShow: () => void;
  showLabel: string;
  hideLabel: string;
  autoComplete: string;
  disabled: boolean;
  inputRef?: React.RefObject<HTMLInputElement>;
  helperText?: string;
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  show,
  onToggleShow,
  showLabel,
  hideLabel,
  autoComplete,
  disabled,
  inputRef,
  helperText,
}: PasswordFieldProps) {
  return (
    <div>
      <label htmlFor={id} className="block text-xs font-bold text-slate-800 mb-1.5">
        {label}
      </label>
      <div className="relative">
        <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none" />
        <input
          ref={inputRef}
          id={id}
          type={show ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="••••••••"
          autoComplete={autoComplete}
          disabled={disabled}
          className="w-full rounded-xl border-2 border-slate-200 bg-white pl-10 pr-11 py-2.5 text-sm text-slate-900 outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-50 disabled:text-slate-500 transition-colors"
        />
        <button
          type="button"
          onClick={onToggleShow}
          disabled={disabled}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 grid place-items-center h-7 w-7 rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:opacity-50 transition-colors"
          aria-label={show ? hideLabel : showLabel}
        >
          {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
      {helperText && <p className="mt-1 text-[11px] text-slate-500">{helperText}</p>}
    </div>
  );
}

export default function AdminChangePasswordModal({
  isOpen,
  onClose,
}: AdminChangePasswordModalProps) {
  const { admin, syncSession } = useAdminAuth();
  const { push } = useToast();

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const currentPasswordRef = useRef<HTMLInputElement>(null);

  const resetForm = useCallback(() => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setShowCurrent(false);
    setShowNew(false);
    setShowConfirm(false);
    setFormError(null);
  }, []);

  const handleClose = useCallback(() => {
    if (submitting) return;
    resetForm();
    onClose();
  }, [submitting, resetForm, onClose]);

  useEffect(() => {
    if (!isOpen) return;

    const focusTimer = window.setTimeout(() => {
      currentPasswordRef.current?.focus();
    }, 10);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        handleClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, submitting, handleClose]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const validation = validateChangePassword(currentPassword, newPassword, confirmPassword);
    if (!validation.valid) {
      setFormError(validation.error ?? 'Please check your password fields.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await executeAdminPasswordChange({
        adminEmail: admin?.email,
        currentPassword,
        newPassword,
        signInWithPassword: (creds) => supabase.auth.signInWithPassword(creds),
        updateUser: (attrs) => supabase.auth.updateUser(attrs),
        getSession: () => supabase.auth.getSession(),
        onSessionUpdated: syncSession,
      });

      if (!result.ok) {
        setFormError(result.error);
        return;
      }

      push('Password updated successfully', 'success');
      resetForm();
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] overflow-y-auto bg-slate-900/70 backdrop-blur-sm p-4 flex items-center justify-center animate-fade-in">
      <div className="fixed inset-0 -z-10" onClick={handleClose} aria-hidden="true" />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="admin-change-password-title"
        className="relative w-full max-w-md bg-white rounded-3xl shadow-2xl overflow-hidden border border-slate-100 p-6 space-y-5 animate-scale-in"
      >
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div className="flex items-center gap-3 min-w-0">
            <span className="grid place-items-center h-10 w-10 rounded-2xl border border-brand-200 bg-brand-50 text-brand-700 shadow-xs shrink-0">
              <KeyRound className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h2
                id="admin-change-password-title"
                className="text-base font-bold text-slate-900 tracking-tight"
              >
                Change Password
              </h2>
              {admin?.email && (
                <p className="text-[11px] font-medium text-slate-500 truncate">{admin.email}</p>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            className="p-1.5 rounded-xl text-slate-400 hover:text-slate-600 hover:bg-slate-100 disabled:opacity-40 transition"
            aria-label="Close change password dialog"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-700"
            >
              {formError}
            </div>
          )}

          <PasswordField
            id="admin-current-password"
            label="Current Password"
            value={currentPassword}
            onChange={(val) => {
              setCurrentPassword(val);
              if (formError) setFormError(null);
            }}
            show={showCurrent}
            onToggleShow={() => setShowCurrent((v) => !v)}
            showLabel="Show current password"
            hideLabel="Hide current password"
            autoComplete="current-password"
            disabled={submitting}
            inputRef={currentPasswordRef}
          />

          <PasswordField
            id="admin-change-new-password"
            label="New Password"
            value={newPassword}
            onChange={(val) => {
              setNewPassword(val);
              if (formError) setFormError(null);
            }}
            show={showNew}
            onToggleShow={() => setShowNew((v) => !v)}
            showLabel="Show new password"
            hideLabel="Hide new password"
            autoComplete="new-password"
            disabled={submitting}
            helperText={`Minimum ${MIN_ADMIN_PASSWORD_LENGTH} characters, different from your current password.`}
          />

          <PasswordField
            id="admin-change-confirm-password"
            label="Confirm New Password"
            value={confirmPassword}
            onChange={(val) => {
              setConfirmPassword(val);
              if (formError) setFormError(null);
            }}
            show={showConfirm}
            onToggleShow={() => setShowConfirm((v) => !v)}
            showLabel="Show confirm new password"
            hideLabel="Hide confirm new password"
            autoComplete="new-password"
            disabled={submitting}
          />

          <div className="flex items-center justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={handleClose}
              disabled={submitting}
              className="px-4 py-2 text-xs font-bold text-slate-600 hover:text-slate-900 rounded-xl hover:bg-slate-100 disabled:opacity-50 transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-xl bg-gradient-to-r from-brand-600 to-brand-700 text-white hover:shadow-glow-sm disabled:opacity-60 disabled:cursor-not-allowed transition"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Updating…</span>
                </>
              ) : (
                <span>Update Password</span>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
