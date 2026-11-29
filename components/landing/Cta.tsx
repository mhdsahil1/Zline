"use client";

import Link from "next/link";
import { useSession } from "next-auth/react";
import { ArrowRight, MessageSquare, Sparkles } from "lucide-react";

export default function Cta() {
  const { status } = useSession();
  const isAuthenticated = status === "authenticated";

  return (
    <section className="relative py-20 md:py-28 overflow-hidden bg-[#000000] border-t border-white/10">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10 text-center space-y-6">
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#0a0a0d] border border-white/10 text-blue-400 text-xs font-semibold tracking-wide uppercase">
          <Sparkles className="w-3.5 h-3.5" />
          <span>Get Started Today</span>
        </div>

        <h2 className="text-3xl sm:text-4xl md:text-5xl font-extrabold text-white tracking-tight max-w-2xl mx-auto">
          Your next conversation starts here.
        </h2>

        <p className="text-base sm:text-lg text-neutral-300 max-w-xl mx-auto leading-relaxed">
          Experience a more connected way to communicate. Zero configuration required—connect directly in your browser.
        </p>

        <div className="pt-4 flex flex-col sm:flex-row items-center justify-center gap-3.5">
          {isAuthenticated ? (
            <Link
              href="/chat"
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-8 py-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-base shadow-lg shadow-blue-600/20 transition-all duration-150 transform hover:-translate-y-0.5"
            >
              <MessageSquare className="w-4 h-4" />
              <span>Launch Zline Chat</span>
              <ArrowRight className="w-4 h-4" />
            </Link>
          ) : (
            <>
              <Link
                href="/register"
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-8 py-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-base shadow-lg shadow-blue-600/20 hover:shadow-blue-600/30 transition-all duration-150 transform hover:-translate-y-0.5"
              >
                <span>Create Your Account</span>
                <ArrowRight className="w-4 h-4" />
              </Link>
              <Link
                href="/login"
                className="w-full sm:w-auto inline-flex items-center justify-center px-8 py-3.5 rounded-xl border border-white/15 hover:border-white/30 text-neutral-200 font-medium text-base bg-[#070709] hover:bg-white/5 transition-all duration-150"
              >
                Log In
              </Link>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

