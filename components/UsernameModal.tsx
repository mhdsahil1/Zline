"use client";

import React, { useState, useEffect } from "react";
import { useSession } from "next-auth/react";
import { AtSign, CheckCircle2, AlertCircle, Loader2, X, ShieldCheck } from "lucide-react";
import { isValidUsername, normalizeUsername } from "@/lib/username";

interface UsernameModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUsername?: string | null;
  onSuccess?: (newUsername: string) => void;
  canDismiss?: boolean;
}

export default function UsernameModal({
  isOpen,
  onClose,
  currentUsername,
  onSuccess,
  canDismiss = true,
}: UsernameModalProps) {
  const { data: session, update: updateSession } = useSession();
  const [usernameInput, setUsernameInput] = useState("");
  const [status, setStatus] = useState<"idle" | "checking" | "available" | "unavailable">("idle");
  const [statusMsg, setStatusMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (isOpen) {
      setUsernameInput(currentUsername || "");
      setStatus("idle");
      setStatusMsg("");
      setError("");
    }
  }, [isOpen, currentUsername]);

  useEffect(() => {
    const cleaned = normalizeUsername(usernameInput);
    if (!cleaned) {
      setStatus("idle");
      setStatusMsg("");
      return;
    }

    if (currentUsername && cleaned === normalizeUsername(currentUsername)) {
      setStatus("available");
      setStatusMsg("This is your current username");
      return;
    }

    const validation = isValidUsername(cleaned);
    if (!validation.valid) {
      setStatus("unavailable");
      setStatusMsg(validation.error || "Invalid username");
      return;
    }

    setStatus("checking");
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/users/username/check?username=${encodeURIComponent(cleaned)}`);
        const data = await res.json();
        if (data.available) {
          setStatus("available");
          setStatusMsg(`@${cleaned} is available!`);
        } else {
          setStatus("unavailable");
          setStatusMsg(data.message || "Username is not available");
        }
      } catch {
        setStatus("idle");
        setStatusMsg("");
      }
    }, 400);

    return () => clearTimeout(timer);
  }, [usernameInput, currentUsername]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = normalizeUsername(usernameInput);
    const validation = isValidUsername(cleaned);
    if (!validation.valid) {
      setError(validation.error || "Invalid username");
      return;
    }

    if (currentUsername && cleaned === normalizeUsername(currentUsername)) {
      onClose();
      return;
    }

    setSaving(true);
    setError("");

    try {
      const res = await fetch("/api/users/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: cleaned }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || "Failed to set username");
      }

      if (updateSession) {
        try {
          await updateSession({ username: cleaned });
        } catch {}
      }

      if (session?.user) {
        session.user.username = cleaned;
      }

      if (onSuccess) {
        onSuccess(cleaned);
      }
      onClose();
    } catch (err: any) {
      setError(err.message || "Something went wrong saving your username");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-200">
      <div className="w-full max-w-md bg-white dark:bg-zinc-900 rounded-3xl shadow-2xl border border-gray-100 dark:border-zinc-800 overflow-hidden">
        {/* Header Banner */}
        <div className="relative bg-[#000000] border-b border-white/10 px-6 py-5 text-white">
          {canDismiss && (
            <button
              type="button"
              onClick={onClose}
              className="absolute top-4 right-4 text-white/80 hover:text-white p-1 rounded-full hover:bg-white/10 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          )}
          <div className="flex items-center gap-2 mb-1 text-white/90 text-xs font-semibold uppercase tracking-wider">
            <ShieldCheck className="w-4 h-4" />
            <span>Privacy & Identity v4.0</span>
          </div>
          <h3 className="text-xl font-bold">
            {currentUsername ? "Change Your Username" : "Claim Your @Username"}
          </h3>
          <p className="text-xs text-white/80 mt-1 leading-relaxed">
            In Zline, users can only discover and contact you if they know this unique handle. Your email and real name remain private.
          </p>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-5">
          {error && (
            <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
              <p className="text-xs text-red-700 dark:text-red-300 font-medium">{error}</p>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label htmlFor="username-modal-input" className="text-xs font-bold text-gray-700 dark:text-zinc-300">
                Choose Handle
              </label>
              {statusMsg && (
                <span
                  className={`text-[11px] font-semibold flex items-center gap-1 ${
                    status === "available"
                      ? "text-emerald-600 dark:text-emerald-400"
                      : status === "checking"
                      ? "text-gray-400 dark:text-zinc-500"
                      : "text-red-500 dark:text-red-400"
                  }`}
                >
                  {status === "checking" && <Loader2 className="w-3 h-3 animate-spin" />}
                  {status === "available" && <CheckCircle2 className="w-3 h-3" />}
                  {statusMsg}
                </span>
              )}
            </div>

            <div className="relative">
              <span className="absolute inset-y-0 left-0 flex items-center pl-4 text-gray-400 dark:text-zinc-500 font-semibold select-none pointer-events-none">
                <AtSign className="w-4 h-4" />
              </span>
              <input
                id="username-modal-input"
                type="text"
                autoFocus
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck="false"
                required
                value={usernameInput}
                onChange={(e) => setUsernameInput(e.target.value.toLowerCase().replace(/\s+/g, ""))}
                placeholder="alex_99"
                className="w-full pl-10 pr-4 py-3 rounded-2xl bg-gray-50 dark:bg-zinc-800/80 border border-gray-200 dark:border-zinc-700 text-sm font-semibold text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-600 transition-all"
              />
            </div>
            <p className="text-[11px] text-gray-500 dark:text-zinc-400 mt-1.5">
              3 to 30 lowercase letters, numbers, underscores, or periods.
            </p>
          </div>

          <div className="flex items-center gap-3 pt-2">
            {canDismiss && (
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="flex-1 py-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-800 transition-colors"
              >
                Cancel
              </button>
            )}
            <button
              type="submit"
              disabled={status !== "available" || saving}
              className="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition-all shadow-md shadow-blue-600/20 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 cursor-pointer"
            >
              {saving ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Saving Handle...
                </>
              ) : (
                "Claim Username"
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
