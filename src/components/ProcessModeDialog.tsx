import React from 'react';
import { X, Layers, FileText } from 'lucide-react';

interface ProcessModeDialogProps {
  isOpen: boolean;
  /** שם פריט אחד, או מספר פריטים אם בוחרים רבים */
  title: string;
  count?: number;
  /** האם יש טקסט גולמי קיים — אם לא, "עיצוב בלבד" לא רלוונטי */
  hasRawText: boolean;
  onSelectFull: () => void;
  onSelectFormatOnly: () => void;
  onCancel: () => void;
}

export const ProcessModeDialog: React.FC<ProcessModeDialogProps> = ({
  isOpen,
  title,
  count,
  hasRawText,
  onSelectFull,
  onSelectFormatOnly,
  onCancel,
}) => {
  if (!isOpen) return null;

  const label = count && count > 1 ? `${count} פריטים` : `"${title}"`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" dir="rtl">
      {/* Backdrop */}
      <div className="fixed inset-0 bg-black/50 backdrop-blur-sm" onClick={onCancel} />

      {/* Panel */}
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4">
        {/* Header */}
        <div className="flex items-start justify-between">
          <h2 className="text-base font-bold text-slate-800">בחר סוג עיבוד</h2>
          <button onClick={onCancel} className="text-slate-400 hover:text-slate-600 transition-colors">
            <X size={18} />
          </button>
        </div>

        <p className="text-sm text-slate-600">
          כיצד ברצונך לעבד את {label}?
        </p>

        <div className="space-y-2">
          {/* Full processing */}
          <button
            onClick={onSelectFull}
            className="w-full flex items-start gap-3 p-3 rounded-xl border-2 border-blue-200 hover:border-blue-400 hover:bg-blue-50 text-right transition-all"
          >
            <Layers size={20} className="mt-0.5 shrink-0 text-blue-500" />
            <div>
              <div className="font-semibold text-sm text-slate-800">עיבוד מלא</div>
              <div className="text-xs text-slate-500">שלב 1 (תמלול) + שלב 2 (עיצוב) מהתחלה</div>
            </div>
          </button>

          {/* Format-only — available only when raw text exists */}
          <button
            onClick={hasRawText ? onSelectFormatOnly : undefined}
            disabled={!hasRawText}
            className={`w-full flex items-start gap-3 p-3 rounded-xl border-2 text-right transition-all ${
              hasRawText
                ? 'border-emerald-200 hover:border-emerald-400 hover:bg-emerald-50 cursor-pointer'
                : 'border-slate-100 bg-slate-50 opacity-50 cursor-not-allowed'
            }`}
          >
            <FileText size={20} className={`mt-0.5 shrink-0 ${hasRawText ? 'text-emerald-500' : 'text-slate-300'}`} />
            <div>
              <div className="font-semibold text-sm text-slate-800">עיצוב בלבד</div>
              <div className="text-xs text-slate-500">
                {hasRawText
                  ? 'שלב 2 בלבד על הטקסט הגולמי הקיים'
                  : 'אין טקסט גולמי — יש לבצע עיבוד מלא תחילה'}
              </div>
            </div>
          </button>
        </div>

        <button
          onClick={onCancel}
          className="w-full text-sm text-slate-500 hover:text-slate-700 py-1.5 transition-colors"
        >
          ביטול
        </button>
      </div>
    </div>
  );
};
