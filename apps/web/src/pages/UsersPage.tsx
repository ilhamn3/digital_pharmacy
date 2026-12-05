import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../utils/api.js';
import { getFriendlyErrorMessage } from '../utils/errors.js';
import { UserRole } from '../types/auth.js';
import { Plus, Edit2, KeyRound, Power, X, Loader2, AlertTriangle, CheckCircle2 } from 'lucide-react';

interface StaffUser {
  id: string;
  username: string;
  email: string | null;
  fullName: string;
  role: UserRole;
  isActive: boolean;
  mustChangePassword: boolean;
  createdAt: string;
}

export const UsersPage: React.FC = () => {
  const [users, setUsers] = useState<StaffUser[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Create / Edit modal
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editing, setEditing] = useState<StaffUser | null>(null);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [role, setRole] = useState<UserRole>('cashier');
  const [password, setPassword] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Reset password modal
  const [resetTarget, setResetTarget] = useState<StaffUser | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [resetError, setResetError] = useState<string | null>(null);
  const [isResetting, setIsResetting] = useState(false);

  const loadUsers = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await api.get<{ users: StaffUser[] }>('/users');
      setUsers(res.users || []);
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to load staff users'));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!fullName.trim()) {
      setFormError('Full name is required.');
      return;
    }

    if (!editing) {
      if (username.trim().length < 3) {
        setFormError('Username must be at least 3 characters.');
        return;
      }
      if (password.length < 8 || password.length > 72) {
        setFormError('Password must be between 8 and 72 characters.');
        return;
      }
    }

    setIsSaving(true);
    try {
      if (editing) {
        await api.put(`/users/${editing.id}`, {
          fullName: fullName.trim(),
          role
        });
        setStatusMessage(`Updated user "${editing.username}".`);
      } else {
        await api.post('/users', {
          username: username.trim(),
          email: email.trim() || undefined,
          password,
          fullName: fullName.trim(),
          role
        });
        setStatusMessage(`Created user "${username.trim()}".`);
      }
      setIsFormOpen(false);
      await loadUsers();
    } catch (err) {
      setFormError(getFriendlyErrorMessage(err, 'Failed to save user'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleActive = async (u: StaffUser) => {
    if (!window.confirm(`Are you sure you want to ${u.isActive ? 'deactivate' : 'reactivate'} "${u.username}"?`)) return;
    try {
      await api.put(`/users/${u.id}`, { isActive: !u.isActive });
      setStatusMessage(`User "${u.username}" ${u.isActive ? 'deactivated' : 'reactivated'}.`);
      await loadUsers();
    } catch (err) {
      setError(getFriendlyErrorMessage(err, 'Failed to update user status'));
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setResetError(null);
    if (newPassword.length < 8 || newPassword.length > 72) {
      setResetError('New password must be between 8 and 72 characters.');
      return;
    }

    setIsResetting(true);
    try {
      await api.post(`/users/${resetTarget.id}/reset-password`, { newPassword });
      setStatusMessage(`Password reset for "${resetTarget.username}". They must change it on next login.`);
      setResetTarget(null);
      await loadUsers();
    } catch (err) {
      setResetError(getFriendlyErrorMessage(err, 'Failed to reset password'));
    } finally {
      setIsResetting(false);
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto p-4 space-y-4">
      <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-sm flex items-center justify-between">
        <div>
          <h2 className="text-sm font-bold text-slate-800">Staff & User Management</h2>
          <p className="text-xs text-slate-500">Create staff accounts, assign roles, reset passwords, and manage active status.</p>
        </div>
        <button
          type="button"
          onClick={() => {
            setEditing(null);
            setUsername('');
            setEmail('');
            setFullName('');
            setRole('cashier');
            setPassword('');
            setFormError(null);
            setIsFormOpen(true);
          }}
          className="flex items-center space-x-1.5 px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold"
        >
          <Plus className="w-4 h-4" />
          <span>New User</span>
        </button>
      </div>

      {statusMessage && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-lg flex items-center space-x-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600" />
          <span>{statusMessage}</span>
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center space-x-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-hidden">
        <table className="w-full text-left text-xs">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
            <tr>
              <th className="px-4 py-2.5">Username</th>
              <th className="px-3 py-2.5">Full Name</th>
              <th className="px-3 py-2.5">Role</th>
              <th className="px-3 py-2.5 text-center">Status</th>
              <th className="px-3 py-2.5 text-center">Password Flag</th>
              <th className="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {isLoading ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin inline mr-2" />
                  Loading users...
                </td>
              </tr>
            ) : (
              users.map((u) => (
                <tr key={u.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-2.5 font-mono font-semibold text-slate-900">{u.username}</td>
                  <td className="px-3 py-2.5">
                    <div>{u.fullName}</div>
                    <div className="text-[11px] text-slate-500">{u.email || '—'}</div>
                  </td>
                  <td className="px-3 py-2.5 uppercase font-semibold text-[11px]">{u.role}</td>
                  <td className="px-3 py-2.5 text-center">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        u.isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {u.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="px-3 py-2.5 text-center text-[11px]">
                    {u.mustChangePassword ? (
                      <span className="text-amber-700 font-semibold">Must Change</span>
                    ) : (
                      <span className="text-slate-400">OK</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right space-x-1">
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(u);
                        setFullName(u.fullName);
                        setRole(u.role);
                        setFormError(null);
                        setIsFormOpen(true);
                      }}
                      title="Edit Role / Name"
                      className="p-1.5 border border-slate-200 rounded hover:bg-slate-100"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setResetTarget(u);
                        setNewPassword('');
                        setResetError(null);
                      }}
                      title="Reset Password"
                      className="p-1.5 border border-slate-200 rounded hover:bg-slate-100"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleActive(u)}
                      title={u.isActive ? 'Deactivate User' : 'Reactivate User'}
                      className="p-1.5 border border-slate-200 rounded hover:bg-slate-100"
                    >
                      <Power className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Create / Edit User Modal */}
      {isFormOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">{editing ? `Edit User — ${editing.username}` : 'Create Staff User'}</h2>
              <button type="button" onClick={() => setIsFormOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveUser} className="p-5 space-y-3 text-xs">
              {formError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{formError}</div>}
              {!editing && (
                <>
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Username *</label>
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-lg font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Email</label>
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                    />
                  </div>
                </>
              )}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Full Name *</label>
                <input
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Role *</label>
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="cashier">Cashier</option>
                  <option value="pharmacist">Pharmacist</option>
                  <option value="owner">Owner</option>
                </select>
              </div>
              {!editing && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Initial Password * (8–72 chars)</label>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                  />
                </div>
              )}
              <div className="pt-2 flex justify-end space-x-2">
                <button type="button" onClick={() => setIsFormOpen(false)} className="px-3 py-1.5 border border-slate-300 rounded-lg">
                  Cancel
                </button>
                <button type="submit" disabled={isSaving} className="px-4 py-1.5 bg-emerald-600 text-white font-semibold rounded-lg">
                  {isSaving ? 'Saving...' : 'Save User'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reset Password Modal */}
      {resetTarget && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h2 className="font-bold text-sm">Reset Password — {resetTarget.username}</h2>
              <button type="button" onClick={() => setResetTarget(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleResetPassword} className="p-5 space-y-3 text-xs">
              <p className="text-slate-600">
                User will be forced to change this temporary password on their next login and existing sessions will be revoked.
              </p>
              {resetError && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">{resetError}</div>}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">New Temporary Password * (8–72 chars)</label>
                <input
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="pt-2 flex justify-end space-x-2">
                <button type="button" onClick={() => setResetTarget(null)} className="px-3 py-1.5 border border-slate-300 rounded-lg">
                  Cancel
                </button>
                <button type="submit" disabled={isResetting} className="px-4 py-1.5 bg-emerald-600 text-white font-semibold rounded-lg">
                  {isResetting ? 'Resetting...' : 'Reset Password'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
