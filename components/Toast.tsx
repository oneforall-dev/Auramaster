import React, { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

export type ToastTone = 'info' | 'success' | 'error';

export interface ToastMessage {
  id: number;
  text: string;
  tone: ToastTone;
}

type ToastListener = (toast: ToastMessage) => void;
const listeners = new Set<ToastListener>();
let nextId = 1;

export function showToast(text: string, tone: ToastTone = 'info'): void {
  const toast: ToastMessage = { id: nextId++, text, tone };
  listeners.forEach(listener => listener(toast));
}

export const ToastContainer: React.FC = () => {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  useEffect(() => {
    const onToast: ToastListener = (toast) => {
      setToasts(prev => [...prev.slice(-3), toast]);
      window.setTimeout(() => {
        setToasts(prev => prev.filter(item => item.id !== toast.id));
      }, 5000);
    };
    listeners.add(onToast);
    return () => {
      listeners.delete(onToast);
    };
  }, []);

  if (toasts.length === 0) return null;

  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-[110] flex w-full max-w-sm flex-col gap-2 px-4 sm:px-0">
      {toasts.map(toast => {
        const isError = toast.tone === 'error';
        const isSuccess = toast.tone === 'success';
        const Icon = isError ? AlertCircle : isSuccess ? CheckCircle2 : Info;
        const style = isError
          ? 'border-rose-500/40 bg-slate-950/95 text-rose-100'
          : isSuccess
            ? 'border-lime-400/40 bg-slate-950/95 text-lime-100'
            : 'border-cyan-400/40 bg-slate-950/95 text-cyan-100';

        return (
          <div
            key={toast.id}
            role={isError ? 'alert' : 'status'}
            aria-live={isError ? 'assertive' : 'polite'}
            className={`pointer-events-auto flex items-start gap-3 rounded-2xl border px-4 py-3 text-xs shadow-2xl backdrop-blur-xl ${style}`}
          >
            <Icon size={16} className="mt-0.5 shrink-0" />
            <span className="flex-1 leading-relaxed">{toast.text}</span>
            <button
              type="button"
              onClick={() => setToasts(prev => prev.filter(item => item.id !== toast.id))}
              aria-label="Cerrar notificación"
              className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
