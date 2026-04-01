import { useSyncExternalStore } from 'react';

const listeners = new Map<string, Set<() => void>>();
const counts = new Map<string, number>();

export function extractionProgressEmit(itemId: string, count: number) {
  if (!Number.isFinite(count) || count < 0) return;
  const prev = counts.get(itemId);
  if (prev === count) return;
  counts.set(itemId, count);
  listeners.get(itemId)?.forEach((l) => l());
}

export function extractionProgressClear(itemId: string) {
  if (!counts.has(itemId) && !listeners.has(itemId)) return;
  counts.delete(itemId);
  listeners.get(itemId)?.forEach((l) => l());
}

function subscribe(itemId: string, onChange: () => void) {
  let set = listeners.get(itemId);
  if (!set) {
    set = new Set();
    listeners.set(itemId, set);
  }
  const wrapped = () => onChange();
  set.add(wrapped);
  return () => {
    set!.delete(wrapped);
    if (set!.size === 0) listeners.delete(itemId);
  };
}

function getSnapshot(itemId: string, seed: number) {
  return counts.get(itemId) ?? seed;
}

const spinStyle = { animation: 'extraction-spin 0.85s linear infinite' } as const;

type ExtractionProgressProps = {
  itemId: string;
  seedWordCount: number;
  /** שורת סטטוס קומפקטית (ליד עצור עיבוד) | אזור מרכזי גדול (במקום טקסט) */
  variant?: 'inline' | 'hero';
};

/**
 * מונה חילוץ גולם — מתעדכן דרך extractionProgressEmit ב-applyHistoryItemPatch (נתיב rAF).
 */
export function ExtractionProgress({ itemId, seedWordCount, variant = 'inline' }: ExtractionProgressProps) {
  const count = useSyncExternalStore(
    (onStoreChange) => subscribe(itemId, onStoreChange),
    () => getSnapshot(itemId, seedWordCount),
    () => seedWordCount
  );

  const formatted = count.toLocaleString();
  const statusLine = `מחלץ טקסט גולמי… (${formatted} מילים חולצו)`;

  const keyframes = `
    @keyframes extraction-spin {
      to { transform: rotate(360deg); }
    }
  `;

  if (variant === 'hero') {
    return (
      <>
        <div
          className="flex min-h-[160px] flex-col items-center justify-center gap-3 py-8 md:min-h-[220px] md:gap-4 md:py-12"
          dir="rtl"
        >
          <div className="relative flex h-16 w-16 items-center justify-center md:h-24 md:w-24" aria-hidden>
            <div
              className="absolute inset-0 rounded-full border-[3px] border-emerald-100 md:border-[4px] border-t-emerald-600"
              style={spinStyle}
            />
          </div>
          <p className="max-w-md px-3 text-center text-sm font-medium text-emerald-900 md:text-base" aria-live="polite">
            {statusLine}
          </p>
        </div>
        <style>{keyframes}</style>
      </>
    );
  }

  return (
    <>
      <div
        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-emerald-200/80 bg-emerald-50/70 px-2 py-1 shadow-sm md:gap-2.5 md:px-2.5 md:py-1.5"
        dir="rtl"
      >
        <div className="relative h-5 w-5 shrink-0 md:h-6 md:w-6" aria-hidden>
          <div
            className="absolute inset-0 rounded-full border-2 border-emerald-200/90 border-t-emerald-600"
            style={spinStyle}
          />
        </div>
        <p className="min-w-0 truncate text-[8px] font-semibold text-emerald-900 md:text-[10px]" aria-live="polite">
          {statusLine}
        </p>
      </div>
      <style>{keyframes}</style>
    </>
  );
}
