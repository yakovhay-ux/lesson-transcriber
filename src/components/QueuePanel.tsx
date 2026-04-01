import React from 'react';
import { X, Loader2, CheckCircle2, AlertCircle, Clock, ListOrdered } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';

export type QueueItemStatus = 'waiting' | 'active' | 'done' | 'error';
export type QueueItemMode = 'full' | 'format-only';

export interface WorkQueueItem {
  id: string;
  title: string;
  mode: QueueItemMode;
  status: QueueItemStatus;
  forceRestart: boolean;
}

export type QueuePanelVariant = 'page';

interface QueuePanelProps {
  items: WorkQueueItem[];
  onRemove: (id: string) => void;
  onClearDone: () => void;
  /** תצוגת עמוד מלא (לשונית תור) — ללא fixed, מרווח ונקי */
  variant?: QueuePanelVariant;
}

const StatusIcon: React.FC<{ status: QueueItemStatus }> = ({ status }) => {
  switch (status) {
    case 'waiting':
      return <Clock size={13} className="text-slate-400 shrink-0" />;
    case 'active':
      return <Loader2 size={13} className="text-blue-400 animate-spin shrink-0" />;
    case 'done':
      return <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />;
    case 'error':
      return <AlertCircle size={13} className="text-red-400 shrink-0" />;
  }
};

const statusLabel = (s: QueueItemStatus) => {
  switch (s) {
    case 'waiting': return 'ממתין';
    case 'active':  return 'פעיל';
    case 'done':    return 'הסתיים';
    case 'error':   return 'שגיאה';
  }
};

export const QueuePanel: React.FC<QueuePanelProps> = ({ items, onRemove, onClearDone, variant = 'page' }) => {
  const waitingCount = items.filter(i => i.status === 'waiting').length;
  const activeCount  = items.filter(i => i.status === 'active').length;
  const doneCount    = items.filter(i => i.status === 'done' || i.status === 'error').length;

  const summaryParts: string[] = [];
  if (activeCount)  summaryParts.push(`${activeCount} פעיל`);
  if (waitingCount) summaryParts.push(`${waitingCount} ממתין`);
  if (doneCount)    summaryParts.push(`${doneCount} הסתיים`);

  if (variant === 'page') {
    if (items.length === 0) {
      return (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/80 p-10 text-center text-slate-500 text-sm" dir="rtl">
          <ListOrdered className="w-10 h-10 mx-auto mb-3 text-slate-300" />
          <p className="font-medium text-slate-600">אין פריטים בתור</p>
          <p className="text-xs mt-2 text-slate-400">הוסף תמלולים מהרשימה כדי שיופיעו כאן.</p>
        </div>
      );
    }

    return (
      <div className="w-full" dir="rtl">
        <div className="bg-slate-900 text-white rounded-2xl shadow-xl border border-slate-700 overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 bg-slate-800 border-b border-slate-700">
            <div className="flex items-center gap-3 min-w-0">
              <ListOrdered size={18} className="text-slate-300 shrink-0" />
              <div className="min-w-0">
                <span className="text-sm font-bold text-slate-100 block">ממתינים בתור</span>
                {summaryParts.length > 0 && (
                  <span className="text-xs text-slate-400">{summaryParts.join(' · ')}</span>
                )}
              </div>
            </div>
            {doneCount > 0 && (
              <button
                type="button"
                onClick={onClearDone}
                className="text-xs text-slate-400 hover:text-white transition-colors shrink-0"
              >
                נקה הסתיים
              </button>
            )}
          </div>

          <div className="max-h-[min(70vh,32rem)] overflow-y-auto divide-y divide-slate-800/60">
            <AnimatePresence initial={false}>
              {items.map(item => (
                <motion.div
                  key={item.id}
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.15 }}
                  className="flex items-center gap-3 px-4 py-3"
                >
                  <StatusIcon status={item.status} />
                  <span className="flex-1 text-sm text-slate-200 break-words min-w-0">{item.title}</span>
                  <span className={`text-[10px] px-2 py-1 rounded-full shrink-0 ${
                    item.mode === 'full'
                      ? 'bg-blue-900 text-blue-200'
                      : 'bg-emerald-900 text-emerald-200'
                  }`}>
                    {item.mode === 'full' ? 'מלא' : 'עיצוב'}
                  </span>
                  <span className="text-xs text-slate-500 shrink-0 w-14 text-center">{statusLabel(item.status)}</span>
                  {item.status === 'waiting' && (
                    <button
                      type="button"
                      onClick={() => onRemove(item.id)}
                      className="text-slate-500 hover:text-red-400 transition-colors shrink-0 p-1"
                      aria-label="הסר מהתור"
                    >
                      <X size={16} />
                    </button>
                  )}
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        </div>
      </div>
    );
  }

  return null;
};
