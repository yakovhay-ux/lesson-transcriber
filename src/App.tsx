import React, { useState, useRef, useEffect, useTransition } from "react";
import { FileAudio, FileText, Loader2, Upload, CheckCircle2, Clock, Link as LinkIcon, Trash2, ChevronDown, ChevronUp, History, RefreshCw, Key, Play, GripVertical, ArrowUpDown, Download, Check, Columns, Music, Video, Copy, Undo2, BookOpen, Users, Sparkles, Edit2, MoreVertical, Share2, MessageCircle, Mail, Printer, Bug, X, Settings, AlertTriangle, Lightbulb, Cloud, Archive, ListOrdered } from "lucide-react";
import { Toaster, toast } from 'sonner';
import { formatLesson, continueTranscription, setApiKey } from "./services/geminiService";
import { DrivePicker } from "./DrivePicker";
import { ExtractionProgress, extractionProgressClear, extractionProgressEmit } from "./components/ExtractionProgress";
import { QueuePanel, WorkQueueItem, QueueItemMode } from "./components/QueuePanel";
import { ProcessModeDialog } from "./components/ProcessModeDialog";
import { exportToWord, exportToTxt, exportToPdf, shareToWhatsApp, shareToEmail, shareViaWebShare, exportToGoogleDrive, ExportItem } from "./utils/exportUtils";
import { buildHistoryBackupFile, mergeHistoryCollections, parseHistoryBackupFile, stripNonBackupFields } from "./utils/historyBackup";
import { clearLocalStorage, getLocalStorageItem, parseLocalStorageJSON, setLocalStorageItem, setLocalStorageJSONArray } from "./utils/storage";
import { set as idbSet, get as idbGet, del as idbDel } from 'idb-keyval';
import { auth, db, loginWithGoogle, logout as firebaseLogout } from "./firebase";
import { onAuthStateChanged, User } from "firebase/auth";
import { collection, query, where, onSnapshot, doc, setDoc, deleteDoc, writeBatch, getDocs, getDoc, updateDoc } from "firebase/firestore";
import { motion, AnimatePresence } from "motion/react";

declare global {
  interface Window {
    aistudio?: {
      hasSelectedApiKey: () => Promise<boolean>;
      openSelectKey: () => Promise<void>;
    };
    __appRuntimeErrorListenersRegistered?: boolean;
    __reportRuntimeError?: (type: string, msg: string, err?: unknown) => void;
    __deferredInstallPrompt?: any;
  }
}

type InputType = 'text' | 'file';
type TranscriptionType = 'lesson' | 'conversation' | 'song' | 'story' | 'custom';

interface TranscriptionItem {
  id: string;
  date: number;
  updatedAt?: number;
  title: string;
  inputType: InputType;
  transcriptionType?: TranscriptionType;
  originalWordCount: number | null;
  rawWordCount?: number;
  approximateWordCount?: number;
  resultWordCount: number;
  formattedWordCount?: number;
  elapsedTime: number;
  status: 'idle' | 'processing' | 'completed' | 'error';
  statusMsg: string | null;
  resultText: string;
  formattedText?: string;
  error?: string;
  isExpanded: boolean;
  rawContent?: string;
  originalText?: string;
  rawText?: string;
  rawFile?: File;
  processedChunks?: string[];
  totalChunks?: number;
  folder?: string;
  speakerNames?: string[];
  customPrompt?: string;
  lessonSpeaker?: string;
  lessonTopic?: string;
}

interface DebugLogEntry {
  id: string;
  type: string;
  message: string;
  details: string;
  timestamp: string;
  formatted: string;
}

interface ShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  items: TranscriptionItem[];
}

const APP_VERSION = '5.32';
const HISTORY_STORAGE_KEY = 'transcriptionHistory';
/** אם אין סנאפשוט תוך זמן זה — מאפשרים שמירת היסטוריה ל-localStorage בלי לחסום לנצח */
const FIRESTORE_HYDRATION_FALLBACK_MS = 12_000;
const IS_LOCAL_SERVER = typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

/** Parses "Processing segment 9 of 39..." → { current: 9, total: 39 } */
const parseSegmentProgress = (msg: string | null): { current: number; total: number } | null => {
  if (!msg) return null;
  const m = msg.match(/(\d+)\s+מתוך\s+(\d+)|segment\s+(\d+)\s+of\s+(\d+)/i);
  if (!m) return null;
  const current = parseInt(m[1] ?? m[3], 10);
  const total   = parseInt(m[2] ?? m[4], 10);
  return Number.isFinite(current) && Number.isFinite(total) && total > 0
    ? { current, total }
    : null;
};
const API_KEY_STORAGE_KEY = 'gemini_api_key';
const FOLDER_ORDER_STORAGE_KEY = 'customFolderOrder';
const INTERRUPTED_PROCESSING_ERROR = 'העיבוד הופסק באמצע';

const countWords = (text: string): number => text.trim() ? text.trim().split(/\s+/u).filter(Boolean).length : 0;

const toFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
};

const isInputType = (value: unknown): value is InputType => value === 'text' || value === 'file';

const isTranscriptionType = (value: unknown): value is TranscriptionType => {
  return value === 'lesson' || value === 'conversation' || value === 'song' || value === 'story' || value === 'custom';
};

const isTranscriptionStatus = (value: unknown): value is TranscriptionItem['status'] => {
  return value === 'idle' || value === 'processing' || value === 'completed' || value === 'error';
};

const getStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const normalized = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return normalized.length > 0 ? normalized : undefined;
};

const createHistoryBackupFileName = () => {
  const now = new Date();
  const parts = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ];

  return `transcription-history-backup-${parts.join('-')}.json`;
};

const downloadJsonFile = (fileName: string, jsonContent: string) => {
  const blob = new Blob([jsonContent], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

// Firestore document limit is 1MB. To be safe, truncate large string fields.
const FIRESTORE_MAX_STRING_CHARS = 400_000;
const LARGE_TEXT_FIELDS = new Set(['resultText', 'formattedText', 'rawText', 'rawContent', 'originalText']);

const sanitizeFirestorePayload = (value: Record<string, unknown>): Record<string, unknown> => {
  return Object.fromEntries(
    Object.entries(stripNonBackupFields(value))
      .filter(([, entryValue]) => entryValue !== undefined)
      .map(([k, v]) => [
        k,
        LARGE_TEXT_FIELDS.has(k) && typeof v === 'string' && v.length > FIRESTORE_MAX_STRING_CHARS
          ? v.slice(0, FIRESTORE_MAX_STRING_CHARS)
          : v,
      ])
  );
};

const getItemTimestamp = (item: Pick<TranscriptionItem, 'updatedAt' | 'date'> | Record<string, unknown>) => {
  return toFiniteNumber(item.updatedAt) ?? toFiniteNumber(item.date) ?? 0;
};

const normalizeHistoryItemRecord = (
  item: Record<string, unknown>,
  options: { treatProcessingAsError: boolean }
): TranscriptionItem => {
  const formattedText = typeof item.formattedText === 'string'
    ? item.formattedText
    : typeof item.resultText === 'string'
      ? item.resultText
      : '';
  const rawText = typeof item.rawText === 'string'
    ? item.rawText
    : typeof item.originalText === 'string'
      ? item.originalText
      : undefined;
  const rawContent = typeof item.rawContent === 'string' ? item.rawContent : undefined;
  const importedStatus = isTranscriptionStatus(item.status) ? item.status : formattedText ? 'completed' : 'idle';
  const status = options.treatProcessingAsError && importedStatus === 'processing' ? 'error' : importedStatus;
  const rawWordCount = toFiniteNumber(item.rawWordCount)
    ?? toFiniteNumber(item.originalWordCount)
    ?? countWords(rawText || rawContent || '');
  const formattedWordCount = toFiniteNumber(item.formattedWordCount)
    ?? toFiniteNumber(item.resultWordCount)
    ?? countWords(formattedText);

  return {
    id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : crypto.randomUUID(),
    date: toFiniteNumber(item.date) ?? toFiniteNumber(item.updatedAt) ?? Date.now(),
    updatedAt: toFiniteNumber(item.updatedAt) ?? toFiniteNumber(item.date) ?? Date.now(),
    title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'תמלול ללא כותרת',
    inputType: isInputType(item.inputType) ? item.inputType : 'text',
    transcriptionType: isTranscriptionType(item.transcriptionType) ? item.transcriptionType : undefined,
    originalWordCount: rawWordCount,
    rawWordCount,
    approximateWordCount: toFiniteNumber(item.approximateWordCount) ?? undefined,
    resultWordCount: formattedWordCount,
    formattedWordCount,
    elapsedTime: toFiniteNumber(item.elapsedTime) ?? 0,
    status,
    statusMsg: typeof item.statusMsg === 'string' && status === 'processing' ? item.statusMsg : null,
    resultText: formattedText,
    formattedText,
    error: status === 'error'
      ? (typeof item.error === 'string' && item.error.trim() ? item.error : importedStatus === 'processing' ? INTERRUPTED_PROCESSING_ERROR : undefined)
      : undefined,
    isExpanded: typeof item.isExpanded === 'boolean' ? item.isExpanded : false,
    rawContent,
    originalText: rawText,
    rawText,
    processedChunks: getStringArray(item.processedChunks),
    totalChunks: toFiniteNumber(item.totalChunks) ?? undefined,
    folder: typeof item.folder === 'string' && item.folder.trim() ? item.folder.trim() : 'ראשי',
    speakerNames: getStringArray(item.speakerNames),
    customPrompt: typeof item.customPrompt === 'string' ? item.customPrompt : undefined,
    lessonSpeaker: typeof item.lessonSpeaker === 'string' ? item.lessonSpeaker : undefined,
    lessonTopic: typeof item.lessonTopic === 'string' ? item.lessonTopic : undefined,
  };
};

const readCachedHistory = (): TranscriptionItem[] => {
  return parseLocalStorageJSON<Record<string, unknown>[]>(HISTORY_STORAGE_KEY, []).map((item) =>
    normalizeHistoryItemRecord(item, { treatProcessingAsError: true })
  );
};

const HEAVY_STORAGE_FIELDS = [
  'resultText', 'formattedText', 'originalText',
  'rawText', 'rawContent', 'processedChunks', 'rawFile',
] as const;

const slimForStorage = (item: TranscriptionItem): Omit<TranscriptionItem, typeof HEAVY_STORAGE_FIELDS[number]> => {
  const slim = { ...item } as Record<string, unknown>;
  for (const field of HEAVY_STORAGE_FIELDS) delete slim[field];
  return slim as Omit<TranscriptionItem, typeof HEAVY_STORAGE_FIELDS[number]>;
};

const normalizeFirestoreHistoryItem = (item: Record<string, unknown>, id: string): TranscriptionItem => {
  return normalizeHistoryItemRecord({ ...item, id }, { treatProcessingAsError: false });
};

/** Long transcript strings: compare length only to avoid scanning MB per snapshot. */
const LONG_TEXT_LEN_FOR_SNAPSHOT_EQ = 4096;

/** Same UI data → reuse object reference so list memo skips unchanged cards. */
const historyItemsVisualEqual = (a: TranscriptionItem, b: TranscriptionItem): boolean => {
  if (a === b) return true;
  const keys = new Set([
    ...(Object.keys(a) as (keyof TranscriptionItem)[]),
    ...(Object.keys(b) as (keyof TranscriptionItem)[]),
  ]);
  for (const key of keys) {
    const va = a[key];
    const vb = b[key];
    if (va === vb) continue;
    if (typeof va === 'string' && typeof vb === 'string') {
      if (va.length !== vb.length) return false;
      if (va.length > LONG_TEXT_LEN_FOR_SNAPSHOT_EQ) continue;
      if (va !== vb) return false;
      continue;
    }
    if (Array.isArray(va) && Array.isArray(vb)) {
      if (va.length !== vb.length) return false;
      for (let i = 0; i < va.length; i++) {
        if (va[i] !== vb[i]) return false;
      }
      continue;
    }
    return false;
  }
  return true;
};

const shouldPushLocalItemToCloud = (localItem: TranscriptionItem, cloudItem?: Record<string, unknown>) => {
  if (!cloudItem) {
    return true;
  }

  const cloudStatus = isTranscriptionStatus(cloudItem.status) ? cloudItem.status : undefined;
  const localTimestamp = getItemTimestamp(localItem);
  const cloudTimestamp = getItemTimestamp(cloudItem);
  const localWordCount = localItem.resultWordCount || 0;
  const cloudWordCount = toFiniteNumber(cloudItem.resultWordCount) ?? 0;

  if (localItem.error === INTERRUPTED_PROCESSING_ERROR && cloudStatus === 'processing') {
    return true;
  }

  if (localItem.status === 'completed' && cloudStatus !== 'completed') {
    return true;
  }

  if (localItem.status === cloudStatus && localWordCount > cloudWordCount) {
    return true;
  }

  if (localItem.status === cloudStatus && localWordCount === cloudWordCount && localTimestamp > cloudTimestamp) {
    return true;
  }

  return false;
};

const normalizeImportedHistoryItem = (item: Record<string, unknown>): TranscriptionItem => {
  return normalizeHistoryItemRecord(item, { treatProcessingAsError: true });
};

const ShareModal: React.FC<ShareModalProps> = ({ isOpen, onClose, items }) => {
  if (!isOpen) return null;
  const isBulk = items.length > 1;
  const combinedTitle = isBulk ? 'תמלולים_מאוגדים' : items[0]?.title || 'תמלול';
  const combinedText = items.map(item => 
    isBulk ? `--- ${item.title} ---\n\n${item.resultText}\n\n` : item.resultText
  ).join('');
  const exportItems: ExportItem[] = items.map(item => ({
    title: item.title || 'תמלול',
    text: item.resultText || ''
  }));
  const handleExport = async (type: 'word' | 'pdf' | 'txt') => {
    let success = false;
    // For Word and TXT, download separately if 10 or fewer items
    if (isBulk && items.length <= 10 && (type === 'word' || type === 'txt')) {
      toast.info(`מוריד ${items.length} קבצים נפרדים...`);
      let allSuccess = true;
      for (const item of exportItems) {
        let itemSuccess = false;
        if (type === 'word') {
          itemSuccess = await exportToWord(item.title, [item]);
        } else if (type === 'txt') {
          itemSuccess = exportToTxt(item.title, [item]);
        }
        if (!itemSuccess) allSuccess = false;
        // Small delay to prevent browser blocking multiple downloads
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      success = allSuccess;
    } else {
      // If more than 10 items, or if it's PDF, combine them into one file
      if (isBulk && items.length > 10 && (type === 'word' || type === 'txt')) {
        toast.info(`סומנו יותר מ-10 פריטים. התמלולים יורדו כקובץ אחד מרוכז.`);
      } else if (isBulk && type === 'pdf') {
        toast.info(`התמלולים יורדו כקובץ PDF אחד מרוכז.`);
      }
      
      if (type === 'word') {
        success = await exportToWord(combinedTitle, exportItems);
      } else if (type === 'pdf') {
        success = exportToPdf(combinedTitle, exportItems);
      } else if (type === 'txt') {
        success = exportToTxt(combinedTitle, exportItems);
      }
    }
    
    if (success) {
      toast.success(`יוצא בהצלחה כ-${type.toUpperCase()}`);
      onClose();
    } else {
      toast.error('שגיאה בייצוא הקובץ');
    }
  };
  const handleShare = async (type: 'whatsapp' | 'email' | 'web') => {
    let success = false;
    // Warn if text is too long for URL-based sharing
    if ((type === 'whatsapp' || type === 'email') && combinedText.length > 4000) {
      toast.warning('הטקסט ארוך מדי לשיתוף ישיר. מומלץ לשמור כקובץ ולשתף אותו.');
    }

    if (type === 'whatsapp') {
      success = shareToWhatsApp(combinedText);
    } else if (type === 'email') {
      success = shareToEmail(combinedTitle, combinedText);
    } else if (type === 'web') {
      success = await shareViaWebShare(combinedTitle, combinedText);
    }

    if (success) {
      toast.success('שותף בהצלחה');
      onClose();
    } else {
      toast.error('שגיאה בשיתוף');
    }
  };

  const handleDriveExport = async () => {
    try {
      if (!window.gapi || !window.gapi.client || !window.gapi.client.getToken) {
        toast.error('שגיאת התחברות ל-Google Drive. אנא נסה לרענן את העמוד.');
        return;
      }
      
      const token = window.gapi.client.getToken()?.access_token;
      if (!token) {
        toast.error('לא נמצא אסימון הרשאה. אנא התחבר לחשבון Google שלך בממשק ההגדרות למעלה.');
        return;
      }

      toast.info('מכין קובץ לשמירה ב-Drive...', { duration: 2000 });
      const success = await exportToGoogleDrive(combinedTitle, combinedText, token);
      
      if (success) {
        toast.success('נשמר בהצלחה ב-Google Drive');
        onClose();
      } else {
        toast.error('שגיאה בשמירה ל-Google Drive');
      }
    } catch (e) {
      console.error("Drive export error:", e);
      toast.error('אירעה שגיאה לא צפויה בשמירה ל-Google Drive');
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-2xl p-6 w-full max-w-md shadow-2xl border border-slate-100" dir="rtl">
        <h3 className="text-xl font-bold text-slate-800 mb-4">
          {isBulk ? `שתף/ייצא ${items.length} פריטים` : 'שתף/ייצא תמלול'}
        </h3>

        <div className="space-y-6">
          <div>
            <h4 className="text-sm font-semibold text-slate-500 mb-3">שמור כקובץ</h4>
            <div className="grid grid-cols-4 gap-2">
              <button onClick={() => handleExport('word')} className="flex flex-col items-center justify-center p-3 rounded-xl bg-blue-50 text-blue-600 hover:bg-blue-100 transition-colors">
                <FileText className="w-5 h-5 mb-2" />
                <span className="text-[10px] md:text-sm font-medium">Word</span>
              </button>
              <button onClick={() => handleExport('pdf')} className="flex flex-col items-center justify-center p-3 rounded-xl bg-red-50 text-red-600 hover:bg-red-100 transition-colors">
                <FileText className="w-5 h-5 mb-2" />
                <span className="text-[10px] md:text-sm font-medium">PDF</span>
              </button>
              <button onClick={() => handleExport('txt')} className="flex flex-col items-center justify-center p-3 rounded-xl bg-sky-50 text-slate-600 hover:bg-slate-100 transition-colors">
                <FileText className="w-5 h-5 mb-2" />
                <span className="text-[10px] md:text-sm font-medium">טקסט</span>
              </button>
              <button 
                onClick={handleDriveExport} 
                className="flex flex-col items-center justify-center p-3 rounded-xl bg-emerald-50 text-emerald-600 hover:bg-emerald-100 transition-colors col-span-1 border border-emerald-100/50 hover:shadow-sm"
                title="שמור ל-Google Drive"
              >
                <Cloud className="w-5 h-5 mb-2" />
                <span className="text-[10px] md:text-sm font-medium">Drive</span>
              </button>
            </div>
          </div>

          <div>
            <h4 className="text-sm font-semibold text-slate-500 mb-3">שתף</h4>
            <div className="grid grid-cols-3 gap-3">
              <button onClick={() => handleShare('whatsapp')} className="flex flex-col items-center justify-center p-3 rounded-xl bg-green-50 text-green-600 hover:bg-green-100 transition-colors">
                <MessageCircle className="w-6 h-6 mb-2" />
                <span className="text-xs font-medium">WhatsApp</span>
              </button>
              <button onClick={() => handleShare('email')} className="flex flex-col items-center justify-center p-3 rounded-xl bg-yellow-50 text-yellow-600 hover:bg-yellow-100 transition-colors">
                <Mail className="w-6 h-6 mb-2" />
                <span className="text-xs font-medium">Email</span>
              </button>
              {navigator.share && (
                <button onClick={() => handleShare('web')} className="flex flex-col items-center justify-center p-3 rounded-xl bg-purple-50 text-purple-600 hover:bg-purple-100 transition-colors">
                  <Share2 className="w-6 h-6 mb-2" />
                  <span className="text-xs font-medium">אחר</span>
                </button>
              )}
            </div>
            {combinedText.length > 4000 && (
              <p className="text-xs text-amber-600 mt-3 text-center">
                * הטקסט ארוך. ייתכן שחלק מאפשרויות השיתוף לא יעבדו כראוי. מומלץ לשמור כקובץ.
              </p>
            )}
          </div>
        </div>

        <div className="mt-6 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-sky-50 rounded-lg transition-colors"
          >
            ביטול
          </button>
        </div>
      </div>
    </div>
  );
};

// Global error logger
const debugLogs: string[] = [];
const debugLogEntries: DebugLogEntry[] = [];
const debugLogSubscribers = new Set<(entry: DebugLogEntry) => void>();

const formatDebugErrorDetails = (err?: unknown) => {
  if (!err) {
    return '';
  }

  if (err instanceof Error) {
    return `${err.name}: ${err.message}${err.stack ? `\n${err.stack}` : ''}`;
  }

  if (typeof err === 'object') {
    try {
      return JSON.stringify(err, null, 2);
    } catch {
      return '[Unstringifiable Object]';
    }
  }

  return String(err);
};

const subscribeToDebugLogs = (listener: (entry: DebugLogEntry) => void) => {
  debugLogSubscribers.add(listener);
  return () => {
    debugLogSubscribers.delete(listener);
  };
};

const getLatestDebugLogEntry = () => {
  return debugLogEntries[debugLogEntries.length - 1] ?? null;
};

const writeTextToClipboard = async (text: string) => {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textArea = document.createElement('textarea');
  textArea.value = text;
  textArea.setAttribute('readonly', '');
  textArea.style.position = 'fixed';
  textArea.style.opacity = '0';
  document.body.appendChild(textArea);
  textArea.select();

  const copied = document.execCommand('copy');
  document.body.removeChild(textArea);

  if (!copied) {
    throw new Error('Clipboard copy failed');
  }
};

export const reportRuntimeError = (type: string, msg: string, err?: unknown) => {
  const timestamp = new Date().toISOString();
  const details = formatDebugErrorDetails(err);
  const formatted = `[${timestamp}] [${type}] ${msg}${details ? `\n${details}` : ''}`;
  const entry: DebugLogEntry = {
    id: `${timestamp}-${debugLogEntries.length + 1}`,
    type,
    message: msg,
    details,
    timestamp,
    formatted,
  };

  debugLogEntries.push(entry);
  debugLogs.push(formatted);

  if (debugLogEntries.length > 100) {
    debugLogEntries.shift();
  }

  if (debugLogs.length > 100) {
    debugLogs.shift();
  }

  debugLogSubscribers.forEach((listener) => listener(entry));
  return entry;
};

/** Fetch / Firestore / AI Studio may reject with AbortError on refresh or React Strict Mode teardown — not a user-facing bug. */
const isAbortLikeRejection = (reason: unknown): boolean => {
  if (reason == null) {
    return false;
  }
  if (typeof DOMException !== 'undefined' && reason instanceof DOMException && reason.name === 'AbortError') {
    return true;
  }
  if (reason instanceof Error && reason.name === 'AbortError') {
    return true;
  }
  const name =
    typeof reason === 'object' && reason !== null && 'name' in reason
      ? String((reason as { name: unknown }).name)
      : '';
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : typeof reason === 'object' && reason !== null && 'message' in reason
          ? String((reason as { message: unknown }).message)
          : '';
  if (name === 'AbortError' || message === 'AbortError') {
    return true;
  }
  const lower = message.toLowerCase();
  if (lower.includes('user aborted') || lower.includes('the user aborted a request')) {
    return true;
  }
  return false;
};

window.__reportRuntimeError = reportRuntimeError;

if (!window.__appRuntimeErrorListenersRegistered) {
  window.__appRuntimeErrorListenersRegistered = true;

  window.addEventListener('error', (event) => {
    reportRuntimeError('ERROR', event.message || 'Unhandled browser error', event.error ?? event.message);
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    if (isAbortLikeRejection(reason)) {
      event.preventDefault();
      return;
    }
    const message = reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : 'Promise rejected';

    reportRuntimeError('UNHANDLED_REJECTION', message, reason);
  });
}

const ErrorOverlay: React.FC<{
  entry: DebugLogEntry | null;
  isVisible: boolean;
  onClose: () => void;
  onOpenLog: () => void;
}> = ({ entry, isVisible, onClose, onOpenLog }) => {
  if (!entry || !isVisible) {
    return null;
  }

  const handleCopy = async () => {
    try {
      await writeTextToClipboard(entry.formatted);
      toast.success('השגיאה הועתקה ללוח');
    } catch {
      toast.error('לא ניתן להעתיק את השגיאה כרגע');
    }
  };

  return (
    <div className="error-overlay" dir="rtl" role="alert" aria-live="assertive">
      <div className="error-overlay__header">
        <div className="error-overlay__title-wrap">
          <AlertTriangle className="w-5 h-5" />
          <div>
            <p className="error-overlay__title">זוהתה שגיאה לא מטופלת בדפדפן</p>
            <p className="error-overlay__meta">{new Date(entry.timestamp).toLocaleString('he-IL')}</p>
          </div>
        </div>
        <button type="button" onClick={onClose} className="error-overlay__icon-button" aria-label="סגור תיבת שגיאה">
          <X className="w-4 h-4" />
        </button>
      </div>
      <pre className="error-overlay__message">{entry.formatted}</pre>
      <div className="error-overlay__actions">
        <button type="button" onClick={handleCopy} className="error-overlay__button error-overlay__button--primary">
          <Copy className="w-4 h-4" />
          העתק שגיאה
        </button>
        <button type="button" onClick={onOpenLog} className="error-overlay__button error-overlay__button--secondary">
          <Bug className="w-4 h-4" />
          פתח יומן מלא
        </button>
      </div>
    </div>
  );
};

const DebugLogModal: React.FC<{ isOpen: boolean; onClose: () => void }> = ({ isOpen, onClose }) => {
  if (!isOpen) return null;
  const handleCopy = async () => {
    try {
      await writeTextToClipboard(debugLogs.join('\n\n'));
      toast.success('יומן השגיאות הועתק ללוח');
    } catch {
      toast.error('לא ניתן להעתיק את יומן השגיאות כרגע');
    }
  };
  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-2xl p-6 w-full max-w-3xl h-[80vh] shadow-2xl border border-slate-100 flex flex-col" dir="rtl">
        <div className="flex justify-between items-center mb-4">
          <h3 className="text-xl font-bold text-slate-800 flex items-center gap-2">
            <Bug className="w-5 h-5 text-red-500" />
            יומן שגיאות (Debug Log)
          </h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600">
            <X className="w-6 h-6" />
          </button>
        </div>
        
        <div className="flex-1 bg-sky-900 text-green-400 p-4 rounded-lg overflow-auto font-mono text-xs text-left" dir="ltr">
          {debugLogs.length === 0 ? (
            <span className="text-slate-500">No errors logged yet.</span>
          ) : (
            debugLogs.map((log, i) => (
              <div key={i} className="mb-4 whitespace-pre-wrap border-b border-sky-800 pb-2">{log}</div>
            ))
          )}
        </div>

        <div className="mt-4 flex justify-between">
          <button
            onClick={handleCopy}
            className="px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 transition-colors flex items-center gap-2"
          >
            <Copy className="w-4 h-4" /> העתק הכל
          </button>
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-sky-50 rounded-lg transition-colors"
          >
            סגור
          </button>
        </div>
      </div>
    </div>
  );
};

function isFirestorePermissionLikeError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code: unknown }).code)
      : '';
  return code === 'permission-denied' || code === 'unauthenticated';
}

export default function App() {
  const [inputType, setInputType] = useState<InputType>('text');
  const [transcriptionType, setTranscriptionType] = useState<TranscriptionType>('lesson');
  const [inputText, setInputText] = useState("");
  const [user, setUser] = useState<User | null>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  /** אחרי סנאפשוט ראשון מ-Firestore או timeout — מאפשר שמירת cache ל-localStorage בלי לדרוס לפני ענן */
  const [historyCloudHydrated, setHistoryCloudHydrated] = useState(false);
  /** נקבע רק אחרי onSnapshot מוצלח ראשון — מפעיל דחיפה מקומית→ענן עם state מעודכן (לא readCachedHistory ישן) */
  const [firestoreInitialSnapshotDone, setFirestoreInitialSnapshotDone] = useState(false);
  const isFirstFirestoreHistorySnapshotRef = useRef(true);
  const mergeLocalAfterHydrationDoneRef = useRef(false);
  const [mainTab, setMainTab] = useState<'new' | 'history' | 'queue'>('new');
  const [inputFile, setInputFile] = useState<File | null>(null);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [isWizardOpen, setIsWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState(1);
  const [showTipsModal, setShowTipsModal] = useState(false);
  const [lessonSpeaker, setLessonSpeaker] = useState("");
  const [lessonTopic, setLessonTopic] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");
  const [speakerNames, setSpeakerNames] = useState<string[]>(['', '', '']);
  const abortControllers = useRef<Record<string, AbortController>>({});
  const activeTimers = useRef<Record<string, ReturnType<typeof setInterval>>>({});
  const [history, setHistory] = useState<TranscriptionItem[]>(() => readCachedHistory());
  const historyRef = useRef<TranscriptionItem[]>(history);
  useEffect(() => { historyRef.current = history; }, [history]);
  const [, startHistoryTransition] = useTransition();
  /** Coalesce high-frequency UI patches during processing (one setState per animation frame). */
  const processingUiPendingRef = useRef<Record<string, Partial<TranscriptionItem>>>({});
  const processingUiRafRef = useRef<Record<string, number>>({});

  const flushProcessingUiRafForId = (itemId: string) => {
    const handle = processingUiRafRef.current[itemId];
    if (handle != null) {
      cancelAnimationFrame(handle);
      delete processingUiRafRef.current[itemId];
    }
  };

  const applyHistoryItemPatch = (itemId: string, patch: Partial<TranscriptionItem>) => {
    if (patch.status === 'completed' || patch.status === 'error') {
      extractionProgressClear(itemId);
    }
    const extractedWords = patch.rawWordCount ?? patch.originalWordCount;
    if (typeof extractedWords === 'number' && Number.isFinite(extractedWords)) {
      extractionProgressEmit(itemId, extractedWords);
    }
    startHistoryTransition(() => {
      setHistory((prev) =>
        prev.map((item) => (item.id === itemId ? { ...item, ...patch } : item))
      );
    });
  };

  const scheduleProcessingUiFlush = (itemId: string) => {
    if (processingUiRafRef.current[itemId] != null) {
      return;
    }
    processingUiRafRef.current[itemId] = requestAnimationFrame(() => {
      delete processingUiRafRef.current[itemId];
      const pending = processingUiPendingRef.current[itemId];
      delete processingUiPendingRef.current[itemId];
      if (pending == null) {
        return;
      }
      applyHistoryItemPatch(itemId, pending);
    });
  };

  // Load files from IndexedDB on mount
  useEffect(() => {
    const loadFiles = async () => {
      const updatedHistory = await Promise.all(history.map(async (item) => {
        if (item.inputType === 'file' && !item.rawFile) {
          try {
            const file = await idbGet(`file_${item.id}`);
            if (file) {
              return { ...item, rawFile: file };
            }
          } catch (e) {
            console.error("Failed to load file from DB", e);
          }
        }
        return item;
      }));
      
      // Only update if there were changes to avoid infinite loops
      const hasChanges = updatedHistory.some((item, index) => item.rawFile !== history[index].rawFile);
      if (hasChanges) {
        setHistory(updatedHistory);
      }
    };
    
    if (history.length > 0) {
      loadFiles();
    }
  }, []);
  // Run once on mount
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyBackupInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isExportingHistoryBackup, setIsExportingHistoryBackup] = useState(false);
  const [isImportingHistoryBackup, setIsImportingHistoryBackup] = useState(false);
  const [showApiKeyDialog, setShowApiKeyDialog] = useState(false);
  const [manualApiKey, setManualApiKey] = useState("");
  const [hasApiKey, setHasApiKey] = useState(() => {
    return !!getLocalStorageItem(API_KEY_STORAGE_KEY);
  });
  
  const [sortBy, setSortBy] = useState<'date' | 'title' | 'words' | 'type' | 'custom'>('title');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);
  const [showBackupSection, setShowBackupSection] = useState(false);
  const [showFolderDropdown, setShowFolderDropdown] = useState(false);
  const [showFloatingCopyMenu, setShowFloatingCopyMenu] = useState(false);
  const [showBackupDropdown, setShowBackupDropdown] = useState(false);
  const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (selectedItems.size === 0) setShowFloatingCopyMenu(false);
  }, [selectedItems]);
  const [approxWordCount, setApproxWordCount] = useState<string>("");
  const [activeTab, setActiveTab] = useState<string>('ראשי');
  const [lastFolder, setLastFolder] = useState<string>(() => getLocalStorageItem('lastFolder') || '');
  const [showMoveMenu, setShowMoveMenu] = useState(false);
  const [isCreatingTab, setIsCreatingTab] = useState(false);
  const [newTabName, setNewTabName] = useState("");
  const [draggedTab, setDraggedTab] = useState<string | null>(null);
  const [showOptionalSettings, setShowOptionalSettings] = useState(false);
  const [customFolderOrder, setCustomFolderOrder] = useState<string[]>(() => {
    const saved = getLocalStorageItem(FOLDER_ORDER_STORAGE_KEY);
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch (e) {
        return [];
      }
    }
    return [];
  });
  const [editingFolder, setEditingFolder] = useState<string | null>(null);
  const [editFolderName, setEditFolderName] = useState("");
  const [folderToDelete, setFolderToDelete] = useState<string | null>(null);
  const [deleteFolderAction, setDeleteFolderAction] = useState<'move' | 'trash'>('move');
  const [deleteFolderTarget, setDeleteFolderTarget] = useState<string>('ראשי');
  const [activeFolderMenu, setActiveFolderMenu] = useState<string | null>(null);
  const [showShareModal, setShowShareModal] = useState(false);
  const [itemsToShare, setItemsToShare] = useState<TranscriptionItem[]>([]);
  const [showDebugModal, setShowDebugModal] = useState(false);
  const [latestRuntimeError, setLatestRuntimeError] = useState<DebugLogEntry | null>(() => getLatestDebugLogEntry());
  const [showRuntimeErrorOverlay, setShowRuntimeErrorOverlay] = useState(() => getLatestDebugLogEntry() !== null);
  const [activeMenuId, setActiveMenuId] = useState<string | null>(null);

  // ─── תור עבודה sequential ───────────────────────────────────────────────
  const workQueueRef = useRef<WorkQueueItem[]>([]);
  const [workQueue, setWorkQueue] = useState<WorkQueueItem[]>([]);
  const isRunningQueueRef = useRef(false);
  // refs לפונקציות העיבוד — מבטיח שה-queue runner תמיד קורא לגרסה העדכנית
  const handleProcessItemRef   = useRef<(id: string, forceRestart?: boolean) => Promise<void>>(async () => {});
  const handleReprocessTextRef = useRef<(id: string) => Promise<void>>(async () => {});
  // dialog בחירת מצב עיבוד
  const [showProcessModeDialog, setShowProcessModeDialog] = useState(false);
  const [pendingQueueIds, setPendingQueueIds] = useState<string[]>([]);
  // ────────────────────────────────────────────────────────────────────────

  const [rightPaneWidth, setRightPaneWidth] = useState(40);
  const [isResizing, setIsResizing] = useState(false);
  useEffect(() => {
    const unsubscribe = subscribeToDebugLogs((entry) => {
      setLatestRuntimeError(entry);
      setShowRuntimeErrorOverlay(true);
    });

    return unsubscribe;
  }, []);

  const startResizing = React.useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsResizing(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  }, []);
  const stopResizing = React.useCallback(() => {
    setIsResizing(false);
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  }, []);
  const resize = React.useCallback((e: MouseEvent) => {
    if (isResizing) {
      const newWidth = ((window.innerWidth - e.clientX) / window.innerWidth) * 100;
      if (newWidth >= 20 && newWidth <= 70) {
        setRightPaneWidth(newWidth);
      }
    }
  }, [isResizing]);
  useEffect(() => {
    if (isResizing) {
      window.addEventListener('mousemove', resize);
      window.addEventListener('mouseup', stopResizing);
    }
    return () => {
      window.removeEventListener('mousemove', resize);
      window.removeEventListener('mouseup', stopResizing);
    };
  }, [isResizing, resize, stopResizing]);

  // Listen for localStorage changes from other tabs/windows
  useEffect(() => {
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === 'transcriptionHistory' && event.newValue) {
        try {
          const updatedHistory = (JSON.parse(event.newValue) as Record<string, unknown>[]).map((item) =>
            normalizeHistoryItemRecord(item, { treatProcessingAsError: true })
          );
          setHistory(updatedHistory);
          console.log('History synced from another tab/window');
        } catch (e) {
          console.error('Failed to parse synced history:', e);
        }
      } else if (event.key === 'customFolderOrder' && event.newValue) {
        try {
          const updatedFolders = JSON.parse(event.newValue);
          setCustomFolderOrder(updatedFolders);
          console.log('Folders synced from another tab/window');
        } catch (e) {
          console.error('Failed to parse synced folders:', e);
        }
      }
    };

    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);
  useEffect(() => {
    setLocalStorageItem(FOLDER_ORDER_STORAGE_KEY, JSON.stringify(customFolderOrder));
  }, [customFolderOrder]);
  useEffect(() => {
    // Pick up any prompt captured before React mounted
    if (window.__deferredInstallPrompt) {
      setDeferredPrompt(window.__deferredInstallPrompt);
    }

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      window.__deferredInstallPrompt = e;
      setDeferredPrompt(e);
    };
    const handleAppInstalled = () => {
      window.__deferredInstallPrompt = null;
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setIsAuthReady(true);
    });
    return () => unsubscribe();
  }, []);

  // Sync with Firestore
  useEffect(() => {
    if (!isAuthReady) return;

    if (user) {
      setIsSyncing(true);
      setHistoryCloudHydrated(false);
      setFirestoreInitialSnapshotDone(false);
      mergeLocalAfterHydrationDoneRef.current = false;
      isFirstFirestoreHistorySnapshotRef.current = true;

      let hydrationFallbackTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        hydrationFallbackTimer = null;
        setHistoryCloudHydrated((prev) => (prev ? prev : true));
      }, FIRESTORE_HYDRATION_FALLBACK_MS);

      const clearHydrationFallbackTimer = () => {
        if (hydrationFallbackTimer != null) {
          clearTimeout(hydrationFallbackTimer);
          hydrationFallbackTimer = null;
        }
      };

      // 2. Listen for changes in Firestore with retry logic
      let retryCount = 0;
      let retryTimeout: ReturnType<typeof setTimeout> | undefined;
      // Track the active listener so retries cancel the previous one (no leak).
      let activeUnsubscribe: (() => void) | null = null;

      const setupSync = () => {
        // Cancel any previous listener before creating a new one.
        if (activeUnsubscribe) {
          activeUnsubscribe();
          activeUnsubscribe = null;
        }
        const q = query(collection(db, "transcriptions"), where("uid", "==", user.uid));
        const unsubscribe = onSnapshot(
          q,
          (snapshot) => {
            retryCount = 0; // Reset on successful connection
            const isFirstSnapshot = isFirstFirestoreHistorySnapshotRef.current;
            const changedDocIds = new Set(snapshot.docChanges().map((c) => c.doc.id));
            setHistory(prev => {
              const cloudItems = snapshot.docs.map((cloudDoc) => normalizeFirestoreHistoryItem(cloudDoc.data(), cloudDoc.id));
              const cloudIds = new Set(cloudItems.map((item) => item.id));

              // Firestore is authoritative for synced records; keep only local UI-only fields.
              const merged = cloudItems.map((cloudItem) => {
                const localItem = prev.find((item) => item.id === cloudItem.id);
                if (!isFirstSnapshot && localItem && !changedDocIds.has(cloudItem.id)) {
                  return localItem;
                }
                const mergedItem = localItem
                  ? {
                      ...cloudItem,
                      rawFile: localItem.rawFile || cloudItem.rawFile,
                      isExpanded: localItem.isExpanded ?? cloudItem.isExpanded,
                    }
                  : cloudItem;
                if (localItem && historyItemsVisualEqual(localItem, mergedItem)) {
                  return localItem;
                }
                return mergedItem;
              });

              const localOnly = prev.filter((localItem) => !cloudIds.has(localItem.id));
              return [...merged, ...localOnly].sort((a, b) => b.date - a.date);
            });
            if (isFirstSnapshot) {
              isFirstFirestoreHistorySnapshotRef.current = false;
              clearHydrationFallbackTimer();
              setHistoryCloudHydrated(true);
              setFirestoreInitialSnapshotDone(true);
            }
            setIsSyncing(false);
          },
          (error: any) => {
            // Quota exceeded or other errors - don't stop syncing, try to reconnect
            if (error?.code === 'failed-precondition' || error?.code === 'resource-exhausted') {
              console.warn('Firestore quota exceeded or unavailable. Retrying...', error);
              if (retryCount < 5) {
                retryCount++;
                const backoffMs = Math.min(1000 * Math.pow(2, retryCount), 30000);
                retryTimeout = setTimeout(() => setupSync(), backoffMs);
              }
            } else {
              console.error('Firestore sync error:', error);
              setIsSyncing(false);
            }
          }
        );
        activeUnsubscribe = unsubscribe;
      };

      setupSync();

      return () => {
        clearHydrationFallbackTimer();
        if (retryTimeout !== undefined) clearTimeout(retryTimeout);
        if (activeUnsubscribe) activeUnsubscribe();
        activeUnsubscribe = null;
      };
    } else {
      // Load from local storage when logged out
      setHistory(readCachedHistory());
      setHistoryCloudHydrated(false);
      setFirestoreInitialSnapshotDone(false);
    }
  }, [user, isAuthReady]);

  // אחרי סנאפשוט ראשון מוצלח — דחיפת מקומי→ענן לפי state מעודכן (לא cache דיסק לפני הידרציה)
  useEffect(() => {
    if (!isAuthReady || !user || !firestoreInitialSnapshotDone) return;
    if (mergeLocalAfterHydrationDoneRef.current) return;
    mergeLocalAfterHydrationDoneRef.current = true;

    const mergeLocalDataAfterHydration = async () => {
      try {
        const localHistory = historyRef.current;

        if (localHistory.length > 0) {
          const cloudDocs = await getDocs(query(collection(db, "transcriptions"), where("uid", "==", user.uid)));
          const cloudItemsMap = new Map<string, Record<string, unknown>>();
          cloudDocs.forEach((d) => cloudItemsMap.set(d.id, d.data()));

          const batch = writeBatch(db);
          let itemsPushed = 0;

          for (const localItem of localHistory) {
            const cloudItem = cloudItemsMap.get(localItem.id);
            if (shouldPushLocalItemToCloud(localItem, cloudItem)) {
              const docRef = doc(db, "transcriptions", localItem.id);
              batch.set(docRef, sanitizeFirestorePayload({ ...localItem, uid: user.uid, updatedAt: getItemTimestamp(localItem) || Date.now() }), { merge: true });
              itemsPushed++;
            }
          }

          if (itemsPushed > 0) {
            try {
              await batch.commit();
              toast.success(itemsPushed === localHistory.length ? 'התמלולים המקומיים סונכרנו בהצלחה לענן' : `סונכרנו ${itemsPushed} תמלולים עדכניים לענן`);
            } catch (batchError: any) {
              if (batchError?.code === 'failed-precondition' || batchError?.code === 'resource-exhausted') {
                toast.info(`${itemsPushed} תמלולים בהמתנה לעלויה לענן בעת שיהיה זמין`);
              } else {
                throw batchError;
              }
            }
          }
        }

        const localFolders = parseLocalStorageJSON<string[]>(FOLDER_ORDER_STORAGE_KEY, []);
        if (localFolders.length > 0) {
          const docSnap = await getDoc(doc(db, "users", user.uid));
          const cloudFolders = docSnap.exists() ? docSnap.data()?.customFolderOrder || [] : [];
          const hasNewFolders = localFolders.some((f: string) => !cloudFolders.includes(f));
          if (hasNewFolders) {
            const mergedFolders = Array.from(new Set([...cloudFolders, ...localFolders]));
            try {
              await setDoc(doc(db, "users", user.uid), { customFolderOrder: mergedFolders }, { merge: true });
            } catch (folderError: any) {
              if (folderError?.code === 'failed-precondition' || folderError?.code === 'resource-exhausted') {
                console.warn('Folder sync queued for later');
              } else {
                throw folderError;
              }
            }
          }
        }
      } catch (error: any) {
        if (error?.code !== 'failed-precondition' && error?.code !== 'resource-exhausted') {
          console.error("Error merging local data:", error);
          toast.error('שגיאה בסנכרון התמלולים');
        }
      }
    };

    void mergeLocalDataAfterHydration();
  }, [user, isAuthReady, firestoreInitialSnapshotDone]);

  // Save to Firestore or LocalStorage
  const saveItem = async (item: TranscriptionItem) => {
    const itemToSave: TranscriptionItem = {
      ...item,
      updatedAt: item.updatedAt ?? item.date ?? Date.now(),
    };

    // Always update local state for immediate feedback
    setHistory(prev => {
      const exists = prev.find(i => i.id === itemToSave.id);
      if (exists) {
        return prev.map(i => i.id === itemToSave.id ? itemToSave : i);
      }
      return [itemToSave, ...prev];
    });
    
    if (user) {
      try {
        await setDoc(doc(db, "transcriptions", itemToSave.id), sanitizeFirestorePayload({ ...itemToSave, uid: user.uid }));
      } catch (error: any) {
        // If quota exceeded or network error, just use localStorage as fallback
        if (error?.code === 'failed-precondition' || error?.code === 'resource-exhausted' || error?.code === 'PERMISSION_DENIED') {
          console.warn('Firestore unavailable, saving to localStorage:', error?.code);
        } else {
          console.error('Error saving item to Firestore:', error);
        }
      }
    }
  };

  const deleteItem = async (id: string) => {
    // Always update local state
    setHistory(prev => prev.filter(i => i.id !== id));
    if (user) {
      try {
        await deleteDoc(doc(db, "transcriptions", id));
      } catch (error: any) {
        // If quota exceeded or network error, just log it - deletion happened locally
        if (error?.code === 'failed-precondition' || error?.code === 'resource-exhausted' || error?.code === 'PERMISSION_DENIED') {
          console.warn('Firestore unavailable for deletion, item deleted locally:', error?.code);
        } else {
          console.error('Error deleting item from Firestore:', error);
        }
      }
    }
  };

  /** setDoc merge מלא (כמו saveItem) — עדיף על batch.update שיכול להיכשל מול isValidTranscription אם המסמך בענן חסר שדות חובה */
  const mergeTranscriptionToCloud = async (item: TranscriptionItem, overrides: Partial<TranscriptionItem>) => {
    if (!user) return;
    const forCloud = stripNonBackupFields({
      ...item,
      ...overrides,
      uid: user.uid,
      id: item.id,
      updatedAt: Date.now(),
    } as TranscriptionItem & { uid: string });
    await setDoc(
      doc(db, 'transcriptions', item.id),
      sanitizeFirestorePayload(forCloud as Record<string, unknown>),
      { merge: true }
    );
  };

  const handleLogin = async () => {
    if (isLoggingIn) return;
    setIsLoggingIn(true);
    try {
      await loginWithGoogle();
      toast.success('התחברת בהצלחה');
    } catch (error: any) {
      if (error.code === 'auth/cancelled-popup-request' || error.code === 'auth/popup-closed-by-user') {
        // Silently ignore or log to console
        console.log('Login cancelled by user or multiple requests');
      } else {
        toast.error('שגיאה בהתחברות');
      }
    } finally {
      setIsLoggingIn(false);
    }
  };
  const handleLogout = async () => {
    try {
      await firebaseLogout();
      toast.success('התנתקת בהצלחה');
    } catch (error) {
      toast.error('שגיאה בהתנתקות');
    }
  };
  const isInstalledAsPwa = window.matchMedia('(display-mode: standalone)').matches
    || (window.navigator as any).standalone === true;

  const handleInstallApp = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        setDeferredPrompt(null);
      }
    } else if (!isInstalledAsPwa) {
      const isAndroid = /android/i.test(navigator.userAgent);
      const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
      if (isAndroid) {
        toast.info('לחץ על ⋮ בפינה העליונה ← "התקן אפליקציה"', { duration: 5000 });
      } else if (isIos) {
        toast.info('לחץ על כפתור השיתוף ⎙ ← "הוסף למסך הבית"', { duration: 5000 });
      } else {
        toast.info('לחץ על סמל ההתקנה בשורת הכתובת', { duration: 4000 });
      }
    }
  };

  const handleManualSync = async () => {
    setIsSyncing(true);
    toast.info('מתחיל סנכרון...');
    try {
      const localHistory = readCachedHistory();
      
      if (!user || localHistory.length === 0) {
        toast.info('אין מה לסנכרן');
        setIsSyncing(false);
        return;
      }

      const cloudDocs = await getDocs(query(collection(db, "transcriptions"), where("uid", "==", user.uid)));
      const cloudItemsMap = new Map<string, Record<string, unknown>>();
      cloudDocs.forEach(cloudDoc => cloudItemsMap.set(cloudDoc.id, cloudDoc.data()));

      const batch = writeBatch(db);
      let itemsPushed = 0;
      let itemsPulled = 0;

      // Push better local items to cloud
      for (const localItem of localHistory) {
        const cloudItem = cloudItemsMap.get(localItem.id);
        if (shouldPushLocalItemToCloud(localItem, cloudItem)) {
          const docRef = doc(db, "transcriptions", localItem.id);
          batch.set(docRef, sanitizeFirestorePayload({ ...localItem, uid: user.uid, updatedAt: getItemTimestamp(localItem) || Date.now() }), { merge: true });
          itemsPushed++;
        }
      }

      // Pull cloud items that are not local
      cloudDocs.forEach(cloudDoc => {
        const isLocal = localHistory.find((item: TranscriptionItem) => item.id === cloudDoc.id);
        if (!isLocal) {
          itemsPulled++;
        }
      });

      if (itemsPushed > 0) {
        try {
          await batch.commit();
          toast.success(`✓ העלה ${itemsPushed} תמלול לענן`);
        } catch (pushError: any) {
          if (pushError?.code === 'failed-precondition' || pushError?.code === 'resource-exhausted') {
            toast.error('Firestore זמינות מוגבלת - נסה שוב בעוד כמה דקות');
          } else {
            throw pushError;
          }
        }
      }
      
      if (itemsPulled > 0) {
        toast.success(`✓ הורד ${itemsPulled} תמלול מענן`);
      }

      if (itemsPushed === 0 && itemsPulled === 0) {
        toast.info('כל הנתונים סנכרנים כבר ✓');
      }
    } catch (error: any) {
      if (error?.code === 'failed-precondition' || error?.code === 'resource-exhausted') {
        toast.error('Firestore זמינות מוגבלת - נסה שוב בעוד כמה דקות');
      } else {
        toast.error('שגיאה בסנכרון: ' + (error?.message || 'לא ידוע'));
      }
    } finally {
      setIsSyncing(false);
    }
  };

  const syncHistoryItemsToCloud = async (items: TranscriptionItem[]) => {
    if (!user || items.length === 0) {
      return;
    }

    const chunkSize = 400;

    for (let index = 0; index < items.length; index += chunkSize) {
      const batch = writeBatch(db);
      const chunk = items.slice(index, index + chunkSize);

      chunk.forEach((item) => {
        const safeItem = sanitizeFirestorePayload({ ...item, uid: user.uid, updatedAt: item.updatedAt ?? item.date ?? Date.now() });
        batch.set(doc(db, 'transcriptions', item.id), safeItem, { merge: true });
      });

      await batch.commit();
    }
  };

  const handleExportHistoryBackup = async () => {
    if (!user) {
      toast.info('כדי להוריד גיבוי JSON מהענן צריך להתחבר לחשבון.');
      return;
    }

    setIsExportingHistoryBackup(true);

    try {
      const cloudDocs = await getDocs(query(collection(db, 'transcriptions'), where('uid', '==', user.uid)));
      const cloudItems = cloudDocs.docs.map((cloudDoc) => stripNonBackupFields({ ...cloudDoc.data(), id: cloudDoc.id }));

      if (cloudItems.length === 0) {
        toast.info('לא נמצאו תמלולים בענן לגיבוי.');
        return;
      }

      const backupFile = buildHistoryBackupFile(cloudItems, 'cloud', APP_VERSION);
      downloadJsonFile(createHistoryBackupFileName(), JSON.stringify(backupFile, null, 2));
      toast.success(`הגיבוי ירד למחשב (${cloudItems.length} תמלולים).`);
    } catch (error) {
      console.error('Failed to export history backup', error);
      toast.error('שגיאה בהורדת גיבוי JSON מהענן.');
    } finally {
      setIsExportingHistoryBackup(false);
    }
  };

  const openHistoryBackupImport = () => {
    historyBackupInputRef.current?.click();
  };

  const handleHistoryBackupImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    setIsImportingHistoryBackup(true);

    try {
      const rawText = await file.text();
      const parsedItems = parseHistoryBackupFile(rawText).map(normalizeImportedHistoryItem);

      if (parsedItems.length === 0) {
        toast.info('לא נמצאו תמלולים בקובץ JSON.');
        return;
      }

      const mergeResult = mergeHistoryCollections(history, parsedItems);
      const changedCount = mergeResult.addedCount + mergeResult.replacedCount + mergeResult.enrichedCount;

      if (changedCount === 0) {
        toast.info('לא נמצאו תמלולים חדשים או עדכניים יותר לייבוא.');
        return;
      }

      setHistory(mergeResult.mergedItems);

      if (user) {
        try {
          await syncHistoryItemsToCloud(mergeResult.changedItems);
          toast.success(`ייבוא הושלם: ${mergeResult.addedCount} נוספו, ${mergeResult.replacedCount} הוחלפו, ${mergeResult.enrichedCount} הושלמו, וסונכרנו לענן.`);
        } catch (syncError: any) {
          console.error('Failed to sync imported history to cloud', syncError);
          if (syncError?.code === 'failed-precondition' || syncError?.code === 'resource-exhausted') {
            toast.error('הייבוא נשמר מקומית, אבל הסנכרון לענן מוגבל כרגע. נסה שוב בעוד כמה דקות.');
          } else {
            toast.error('הייבוא נשמר מקומית, אבל הסנכרון לענן נכשל.');
          }
        }
      } else {
        toast.success(`ייבוא הושלם: ${mergeResult.addedCount} נוספו, ${mergeResult.replacedCount} הוחלפו, ${mergeResult.enrichedCount} הושלמו. הנתונים נשמרו מקומית ויסונכרנו לענן לאחר התחברות.`);
      }
    } catch (error) {
      console.error('Failed to import history backup', error);
      toast.error('קובץ JSON לא תקין או פגום.');
    } finally {
      event.target.value = '';
      setIsImportingHistoryBackup(false);
    }
  };

  useEffect(() => {
    const checkKey = async () => {
      try {
        // Check local storage first
        if (getLocalStorageItem(API_KEY_STORAGE_KEY)) {
          setHasApiKey(true);
          return;
        }

        // Then check AI Studio environment
        if (window.aistudio?.hasSelectedApiKey) {
          const hasKey = await window.aistudio.hasSelectedApiKey();

          if (hasKey) setHasApiKey(true);
        }
      } catch (e) {
        if (!isAbortLikeRejection(e)) {
          console.warn('API key probe failed', e);
        }
      }
    };
    void checkKey();
  }, []);
  const handleConnectKey = () => {
    console.log("Opening API Key Dialog");
    setShowApiKeyDialog(true);
  };
  const saveManualApiKey = () => {
    if (!manualApiKey.trim()) return;
    setApiKey(manualApiKey.trim());
    setHasApiKey(true);
    setShowApiKeyDialog(false);
    setManualApiKey("");
    toast.success('מפתח ה-API נשמר');
  };

  // Save history to local storage when it changes (always, to act as local cache)
  const HISTORY_LOCAL_SAVE_DEBOUNCE_MS = 500;
  useEffect(() => {
    const shouldPersistHistory =
      (!user && isAuthReady) || (isAuthReady && !!user && historyCloudHydrated && !isSyncing);

    let historySaveTimer: ReturnType<typeof setTimeout> | null = null;
    if (shouldPersistHistory) {
      historySaveTimer = setTimeout(() => {
        setLocalStorageJSONArray(HISTORY_STORAGE_KEY, history, slimForStorage);
      }, HISTORY_LOCAL_SAVE_DEBOUNCE_MS);
    }

    if (customFolderOrder.length > 0) {
      setLocalStorageItem(FOLDER_ORDER_STORAGE_KEY, JSON.stringify(customFolderOrder));
    }

    return () => {
      if (historySaveTimer != null) {
        clearTimeout(historySaveTimer);
      }
    };
  }, [history, customFolderOrder, isSyncing, isAuthReady, user, historyCloudHydrated]);
  // Sync folders to Firestore
  const lastSyncedFolders = useRef<string[]>([]);
  useEffect(() => {
    if (!isAuthReady || !user) return;

    const syncFolders = async () => {
      const currentUser = auth.currentUser;
      if (!currentUser || currentUser.uid !== user.uid) {
        return;
      }

      // Only sync if folders actually changed from last sync
      if (JSON.stringify(customFolderOrder) === JSON.stringify(lastSyncedFolders.current)) {
        return;
      }

      try {
        // מבטיח שטוקן האימות מצורף לבקשות Firestore (מונע מרוץ מול onAuthStateChanged)
        await currentUser.getIdToken();
        await setDoc(doc(db, "users", currentUser.uid), { customFolderOrder }, { merge: true });

        lastSyncedFolders.current = [...customFolderOrder];
      } catch (error: unknown) {
        if (isFirestorePermissionLikeError(error)) {
          return;
        }
        console.error('Failed to sync folders', error);
      }
    };

    void syncFolders();
  }, [customFolderOrder, user, isAuthReady]);
  // Listen for folder changes in Firestore
  useEffect(() => {
    if (!isAuthReady) return;

    if (!user) {
      const saved = getLocalStorageItem(FOLDER_ORDER_STORAGE_KEY);
      if (saved) {
        try {
          setCustomFolderOrder(JSON.parse(saved));
        } catch {
          setCustomFolderOrder([]);
        }
      } else {
        setCustomFolderOrder([]);
      }
      return;
    }

    const currentUser = auth.currentUser;
    if (!currentUser || currentUser.uid !== user.uid) {
      return;
    }

    const unsubscribe = onSnapshot(doc(db, 'users', currentUser.uid), (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        if (data && data.customFolderOrder) {
          const newFolders = data.customFolderOrder as string[];
          setCustomFolderOrder(newFolders);
          lastSyncedFolders.current = [...newFolders];
        }
      }
    }, (error) => {
      if (isFirestorePermissionLikeError(error)) {
        return;
      }
      console.error('Failed to listen for folders', error);
    });
    return () => unsubscribe();
  }, [user, isAuthReady]);
  const lastFirestoreUpdate = useRef<Record<string, number>>({});

  /** Latest heavy text fields applied synchronously; used for one-shot Firestore flush on completed/error (avoids huge writes during processing). */
  type FirestoreHeavySlice = Partial<
    Pick<
      TranscriptionItem,
      | 'originalText'
      | 'rawText'
      | 'originalWordCount'
      | 'rawWordCount'
      | 'resultText'
      | 'formattedText'
      | 'resultWordCount'
      | 'formattedWordCount'
    >
  >;
  const pendingFirestoreHeavyRef = useRef<Record<string, FirestoreHeavySlice>>({});

  const stopElapsedTimer = (id: string) => {
    const timer = activeTimers.current[id];
    if (timer) {
      clearInterval(timer);
      delete activeTimers.current[id];
    }
  };

  const startElapsedTimer = (id: string, getElapsedTime: () => number) => {
    stopElapsedTimer(id);
    activeTimers.current[id] = setInterval(() => {
      startHistoryTransition(() => {
        setHistory((prev) =>
          prev.map((item) => (item.id === id ? { ...item, elapsedTime: getElapsedTime() } : item))
        );
      });
    }, 1000);
  };

  const updateHistoryItem = async (id: string, updates: Partial<TranscriptionItem>, skipFirestore: boolean = false) => {
    const updatesWithTimestamp: Partial<TranscriptionItem> = {
      ...updates,
      updatedAt: Date.now(),
    };

    const heavyFirestoreFieldKeys: (keyof FirestoreHeavySlice)[] = [
      'originalText',
      'rawText',
      'originalWordCount',
      'rawWordCount',
      'resultText',
      'formattedText',
      'resultWordCount',
      'formattedWordCount',
    ];
    for (const key of heavyFirestoreFieldKeys) {
      if (key in updatesWithTimestamp && updatesWithTimestamp[key] !== undefined) {
        pendingFirestoreHeavyRef.current[id] = {
          ...pendingFirestoreHeavyRef.current[id],
          [key]: updatesWithTimestamp[key] as FirestoreHeavySlice[typeof key],
        };
      }
    }

    if ('status' in updatesWithTimestamp && updatesWithTimestamp.status && updatesWithTimestamp.status !== 'processing') {
      stopElapsedTimer(id);
    }

    const prevItem = historyRef.current.find(i => i.id === id);
    const wasProcessing = prevItem?.status === 'processing';
    const newStatus = updatesWithTimestamp.status;
    const isTerminalIncoming =
      newStatus === 'completed' ||
      newStatus === 'error' ||
      (newStatus !== undefined && newStatus !== 'processing');

    const throttleKeys: (keyof TranscriptionItem)[] = [
      'originalText',
      'rawText',
      'resultText',
      'formattedText',
      'statusMsg',
      'processedChunks',
      'originalWordCount',
      'rawWordCount',
      'resultWordCount',
      'formattedWordCount',
      'totalChunks',
    ];
    const touchesThrottleKey = throttleKeys.some(
      (k) => k in updatesWithTimestamp && updatesWithTimestamp[k] !== undefined
    );

    const shouldThrottleUi =
      wasProcessing && !isTerminalIncoming && touchesThrottleKey;

    if (shouldThrottleUi) {
      processingUiPendingRef.current[id] = {
        ...processingUiPendingRef.current[id],
        ...updatesWithTimestamp,
      };
      scheduleProcessingUiFlush(id);
    } else {
      flushProcessingUiRafForId(id);
      const priorPending = processingUiPendingRef.current[id];
      delete processingUiPendingRef.current[id];
      const combined =
        priorPending && Object.keys(priorPending).length > 0
          ? { ...priorPending, ...updatesWithTimestamp }
          : updatesWithTimestamp;
      applyHistoryItemPatch(id, combined);
    }

    if (!user || skipFirestore) {
      return;
    }

    const mergedForLogic = prevItem
      ? { ...prevItem, ...updatesWithTimestamp }
      : ({ id, ...updatesWithTimestamp } as TranscriptionItem);

    const isTerminalFirestore =
      updatesWithTimestamp.status === 'completed' || updatesWithTimestamp.status === 'error';

    if (isTerminalFirestore) {
      const pendingHeavy = pendingFirestoreHeavyRef.current[id] || {};
      delete pendingFirestoreHeavyRef.current[id];
      const base = prevItem ?? ({ id } as TranscriptionItem);
      const fullDocument = {
        ...base,
        ...updatesWithTimestamp,
        ...pendingHeavy,
        uid: user.uid,
        updatedAt: updatesWithTimestamp.updatedAt ?? Date.now(),
      };
      try {
        await setDoc(
          doc(db, 'transcriptions', id),
          sanitizeFirestorePayload(fullDocument as unknown as Record<string, unknown>),
          { merge: true }
        );
        lastFirestoreUpdate.current[id] = Date.now();
      } catch (error: any) {
        if (error?.code === 'failed-precondition' || error?.code === 'resource-exhausted' || error?.code === 'PERMISSION_DENIED') {
          console.warn('Firestore unavailable for terminal flush, item updated locally:', error?.code);
        } else {
          console.error('Error on terminal Firestore flush:', error);
        }
      }
      return;
    }

    const suppressHeavyForFirestore = mergedForLogic.status === 'processing';
    const firestorePayload: Partial<TranscriptionItem> = { ...updatesWithTimestamp };
    if (suppressHeavyForFirestore) {
      /** איפוס מקור מפורש בתחילת חילוץ מחדש — חייב להישלח לענן, אחרת onSnapshot מחזיר originalText ישן ודורס את ה-UI */
      const explicitClearRawSource =
        updatesWithTimestamp.originalText === '' && updatesWithTimestamp.rawText === '';
      delete firestorePayload.originalText;
      delete firestorePayload.rawText;
      delete firestorePayload.resultText;
      delete firestorePayload.formattedText;
      delete firestorePayload.originalWordCount;
      delete firestorePayload.rawWordCount;
      if (explicitClearRawSource) {
        firestorePayload.originalText = '';
        firestorePayload.rawText = '';
        firestorePayload.originalWordCount = updatesWithTimestamp.originalWordCount ?? 0;
        firestorePayload.rawWordCount = updatesWithTimestamp.rawWordCount ?? 0;
      }
    }

    const meaningfulKeys = Object.keys(firestorePayload).filter(
      (k) => k !== 'updatedAt' && firestorePayload[k as keyof typeof firestorePayload] !== undefined
    );
    if (meaningfulKeys.length === 0) {
      return;
    }

    const now = Date.now();
    const lastUpdate = lastFirestoreUpdate.current[id] || 0;
    const isFrequentUpdate =
      'processedChunks' in firestorePayload ||
      'elapsedTime' in firestorePayload ||
      'statusMsg' in firestorePayload ||
      'originalWordCount' in firestorePayload ||
      'rawWordCount' in firestorePayload;
    const isCriticalUpdate =
      'status' in firestorePayload ||
      'folder' in firestorePayload ||
      'isExpanded' in firestorePayload ||
      'title' in firestorePayload;

    if (isFrequentUpdate && !isCriticalUpdate && now - lastUpdate < 15000) {
      return;
    }

    lastFirestoreUpdate.current[id] = now;

    try {
      await updateDoc(doc(db, 'transcriptions', id), sanitizeFirestorePayload(firestorePayload as Record<string, unknown>));
    } catch (error: any) {
      if (error?.code === 'failed-precondition' || error?.code === 'resource-exhausted' || error?.code === 'PERMISSION_DENIED') {
        console.warn('Firestore unavailable for update, item updated locally:', error?.code);
      } else {
        try {
          const item = historyRef.current.find(i => i.id === id);
          if (item) {
            await setDoc(
              doc(db, 'transcriptions', id),
              sanitizeFirestorePayload({ ...item, ...firestorePayload, uid: user.uid }),
              { merge: true }
            );
          }
        } catch (innerError: any) {
          if (innerError?.code === 'failed-precondition' || innerError?.code === 'resource-exhausted' || innerError?.code === 'PERMISSION_DENIED') {
            console.warn('Firestore unavailable, update saved locally:', innerError?.code);
          } else {
            console.error('Error updating item:', innerError);
          }
        }
      }
    }
  };
  const handleApiError = (err: any, id: string) => {
    let msg = err.message || "אירעה שגיאה בעיבוד.";
    let isApiKeyError = false;
    const normalizedMessage = typeof msg === 'string' ? msg.toLowerCase() : '';
    
    try {
      if (msg.includes('API key not valid') || msg.includes('API_KEY_INVALID')) {
        isApiKeyError = true;
      } else if (msg.includes('{') && msg.includes('}')) {
        const match = msg.match(/\{.*\}/s);
        if (match) {
          const parsed = JSON.parse(match[0]);
          if (parsed.error) {
            if (parsed.error.message) {
              msg = parsed.error.message;
            } else if (parsed.error.status) {
              msg = `שגיאת שרת: ${parsed.error.status} (${parsed.error.code || 'לא ידוע'})`;
            }
            if (msg.includes('API key not valid') || msg.includes('API_KEY_INVALID')) {
              isApiKeyError = true;
            }
          }
        }
      }
    } catch (e) {
      // Ignore parsing errors
    }

    if (isApiKeyError) {
      msg = "מפתח ה-API שהוזן אינו תקין. אנא עדכן את המפתח בהגדרות (סמל המפתח למעלה).";
    } else if (normalizedMessage.includes('failed to fetch') || normalizedMessage.includes('fetch failed')) {
      msg = "שגיאת רשת בזמן הפניה לשרת התמלול (Failed to fetch). בדוק אינטרנט, VPN, חוסם פרסומות או עומס זמני ונסה שוב.";
    }

    reportRuntimeError('TRANSCRIPTION_ERROR', `Processing failed for item ${id}: ${msg}`, err);

    updateHistoryItem(id, { status: 'error', error: msg, statusMsg: null });
  };
  const handleProcess = async () => {
    if (inputType === 'text' && !inputText.trim()) return;
    if (inputType === 'file' && pendingFiles.length === 0) return;

    if (inputType === 'text') {
      const id = Date.now().toString();
      const title = 'טקסט מודבק';
      const content = inputText;

      const newItem: TranscriptionItem = {
        id,
        date: Date.now(),
        title,
        inputType,
        transcriptionType,
        originalWordCount: inputText.trim().split(/\s+/).filter(w => w.length > 0).length,
        rawWordCount: inputText.trim().split(/\s+/).filter(w => w.length > 0).length,
        approximateWordCount: approxWordCount ?
        parseInt(approxWordCount, 10) : undefined,
        resultWordCount: 0,
        formattedWordCount: 0,
        elapsedTime: 0,
        status: 'processing',
        statusMsg: 'מתחיל עיבוד...',
        resultText: '',
        formattedText: '',
        isExpanded: true,
        rawContent: inputText,
        folder: 'ראשי',
        speakerNames: speakerNames.filter(name => name.trim() !== ''),
        customPrompt,
    
        lessonSpeaker,
        lessonTopic
      };

      saveItem(newItem);
      toast.success("הפריט נוסף בהצלחה ומתחיל עיבוד");

      setInputText("");
      setApproxWordCount("");
      setSpeakerNames(['', '', '']);
      setLessonSpeaker("");
      setLessonTopic("");
      setCustomPrompt("");
      setMainTab('history');
      setIsWizardOpen(false);

      const startTime = Date.now();
      startElapsedTimer(id, () => Math.floor((Date.now() - startTime) / 1000));
      const abortController = new AbortController();
      abortControllers.current[id] = abortController;

      try {
        await formatLesson(
          content,
          inputType,
          (text) => updateHistoryItem(id, {
            resultText: text,
            formattedText: text,
            resultWordCount: countWords(text),
            formattedWordCount: countWords(text),
          }),
          (statusMsg) => updateHistoryItem(id, { statusMsg }),
          (origText) => updateHistoryItem(id, { 
            originalWordCount: countWords(origText),
            rawWordCount: countWords(origText),
            originalText: origText,
            rawText: origText
          }),
          (total) => updateHistoryItem(id, { totalChunks: total }),
          undefined,
          (chunks) => updateHistoryItem(id, { processedChunks: chunks }),
          approxWordCount ? parseInt(approxWordCount, 10) : undefined,
          abortController.signal,
     
          newItem.speakerNames,
          newItem.transcriptionType,
          newItem.customPrompt,
          newItem.lessonSpeaker,
          newItem.lessonTopic
        );
        // Flush final resultText to Firestore — included with status so isCriticalUpdate
        // bypasses the 15-second throttle and guarantees the text reaches the cloud.
        const finalItem = historyRef.current.find(i => i.id === id);
        updateHistoryItem(id, {
          status: 'completed',
          statusMsg: null,
          resultText: finalItem?.resultText ?? '',
          formattedText: finalItem?.formattedText ?? '',
          resultWordCount: finalItem?.resultWordCount ?? 0,
        });
      } catch (err: any) {
        if (err.name === 'AbortError' || err.message === 'AbortError') {
          updateHistoryItem(id, { status: 'error', error: 'העיבוד הופסק על ידי המשתמש', statusMsg: null });
        } else {
          console.error("Error processing lesson:", err);
          handleApiError(err, id);
        }
      } finally {
        stopElapsedTimer(id);
        delete abortControllers.current[id];
      }
    } else if (inputType === 'file') {
      const newItems: TranscriptionItem[] = pendingFiles.map((file, index) => {
        const id = Date.now().toString() + index.toString();
        idbSet(`file_${id}`, file).catch(e => console.error("Failed to save file to DB", e));
        return {
          id,
          date: Date.now(),
          title: file.name,
      
          inputType: 'file',
          transcriptionType,
          originalWordCount: null,
          rawWordCount: undefined,
          approximateWordCount: approxWordCount ? parseInt(approxWordCount, 10) : undefined,
          resultWordCount: 0,
          formattedWordCount: 0,
          elapsedTime: 0,
          status: 'idle',
          statusMsg: 'ממתין לתחילת עיבוד...',
          resultText: '',
          formattedText: '',
  
          isExpanded: false,
          rawFile: file,
          folder: activeTab !== 'all' && activeTab !== 'processing' ? activeTab : 'ראשי',
          speakerNames: speakerNames.filter(name => name.trim() !== ''),
          customPrompt,
          lessonSpeaker,
          lessonTopic
        };
      
      });
      setHistory(prev => [...newItems, ...prev]);
      toast.success(`${pendingFiles.length} קבצים נוספו בהצלחה`);
      
      setPendingFiles([]);
      setApproxWordCount("");
      setSpeakerNames(['', '', '']);
      setLessonSpeaker("");
      setLessonTopic("");
      setCustomPrompt("");
      setMainTab('history');
      setIsWizardOpen(false);
      // Start processing the newly added items
      await Promise.all(newItems.map(item => handleProcessItem(item.id)));
    }
  };
  const handleContinue = async (id: string) => {
    const item = history.find(i => i.id === id);
    if (!item) return;

    toast.info("ממשיך תמלול...");

    let content: string | File;
    if (item.inputType === 'text') {
      content = item.rawContent || '';
    } else {
      if (!item.rawFile || !item.rawFile.name) {
        toast.error("לא ניתן לשחזר את הקובץ לאחר רענון העמוד. אנא העלה את הקובץ מחדש דרך התפריט הראשי.");
        return;
      }
      content = item.rawFile;
    }

    if (!content) return;
    updateHistoryItem(id, {
      status: 'processing',
      statusMsg: 'ממשיך תמלול מהנקודה שהופסקה...',
      error: undefined,
      isExpanded: true
    });
    const startTime = Date.now();
    const initialElapsed = item.elapsedTime || 0;
    startElapsedTimer(id, () => initialElapsed + Math.floor((Date.now() - startTime) / 1000));
    const abortController = new AbortController();
    abortControllers.current[id] = abortController;

    try {
      const currentRawText = item.rawText || item.originalText || item.rawContent || '';
      const continuedRawText = await continueTranscription(
        content,
        item.inputType,
        currentRawText,
        (text) => updateHistoryItem(id, {
          originalText: text,
          rawText: text,
          originalWordCount: countWords(text),
          rawWordCount: countWords(text),
        }),
        (statusMsg) => updateHistoryItem(id, { statusMsg }),
        item.approximateWordCount,
        abortController.signal,
        item.speakerNames,
   
        item.transcriptionType,
        item.customPrompt
      );

      updateHistoryItem(id, {
        originalText: continuedRawText,
        rawText: continuedRawText,
        originalWordCount: countWords(continuedRawText),
        rawWordCount: countWords(continuedRawText),
        resultText: '',
        formattedText: '',
        resultWordCount: 0,
        formattedWordCount: 0,
        processedChunks: undefined,
      });

      await formatLesson(
        continuedRawText,
        'text',
        (text) => updateHistoryItem(id, {
          resultText: text,
          formattedText: text,
          resultWordCount: countWords(text),
          formattedWordCount: countWords(text),
        }),
        (statusMsg) => updateHistoryItem(id, { statusMsg }),
        (origText) => updateHistoryItem(id, {
          originalText: origText,
          rawText: origText,
          originalWordCount: countWords(origText),
          rawWordCount: countWords(origText),
        }),
        (total) => updateHistoryItem(id, { totalChunks: total }),
        undefined,
        (chunks) => updateHistoryItem(id, { processedChunks: chunks }),
        item.approximateWordCount,
        abortController.signal,
        item.speakerNames,
        item.transcriptionType,
        item.customPrompt,
        item.lessonSpeaker,
        item.lessonTopic
      );

      const finalItemC = historyRef.current.find(i => i.id === id);
      updateHistoryItem(id, { status: 'completed', statusMsg: null, resultText: finalItemC?.resultText ?? '', formattedText: finalItemC?.formattedText ?? '', resultWordCount: finalItemC?.resultWordCount ?? 0 });
    } catch (err: any) {
      if (err.name === 'AbortError' || err.message === 'AbortError') {
        updateHistoryItem(id, { status: 'error', error: 'העיבוד הופסק על ידי המשתמש', statusMsg: null });
      } else {
        console.error("Error continuing transcription:", err);
        handleApiError(err, id);
      }
    } finally {
      stopElapsedTimer(id);
      delete abortControllers.current[id];
    }
  };
  const handleReprocessText = async (id: string) => {
    const item = historyRef.current.find(i => i.id === id);
    if (!item || !item.originalText) return;

    toast.info("מתחיל עיבוד מחדש מהטקסט...");

    updateHistoryItem(id, {
      status: 'processing',
      statusMsg: 'מתחיל עיבוד מחדש מהטקסט...',
      error: undefined,
      isExpanded: true,
      resultText: '',
      formattedText: '',
      resultWordCount: 0,
      formattedWordCount: 0,
      elapsedTime: 0,
      processedChunks: undefined
    });
    const startTime = Date.now();
    startElapsedTimer(id, () => Math.floor((Date.now() - startTime) / 1000));
    const abortController = new AbortController();
    abortControllers.current[id] = abortController;

    // משתנים מקומיים לתפיסת הטקסט הסופי — מונעים race עם historyRef
    let _localText = '';
    let _localFormatted = '';
    let _localWordCount = 0;

    try {
      await formatLesson(
        item.originalText,
        'text',
        (text) => {
          _localText = text;
          _localFormatted = text;
          _localWordCount = countWords(text);
          updateHistoryItem(id, {
            resultText: text,
            formattedText: text,
            resultWordCount: _localWordCount,
            formattedWordCount: _localWordCount,
          });
        },
        (statusMsg) => updateHistoryItem(id, { statusMsg }),
        undefined,
        (total) => updateHistoryItem(id, { totalChunks: total }),
        undefined,
     
        (chunks) => updateHistoryItem(id, { processedChunks: chunks }),
        item.approximateWordCount,
        abortController.signal,
        item.speakerNames,
        item.transcriptionType,
        item.customPrompt,
        item.lessonSpeaker,
        item.lessonTopic
      );
      updateHistoryItem(id, { status: 'completed', statusMsg: null, resultText: _localText, formattedText: _localFormatted, resultWordCount: _localWordCount });
    } catch (err: any) {
      if (err.name === 'AbortError' || err.message === 'AbortError') {
        updateHistoryItem(id, { status: 'error', error: 'העיבוד הופסק על ידי המשתמש', statusMsg: null });
      } else {
        console.error("Error reprocessing text:", err);
        handleApiError(err, id);
      }
    } finally {
      stopElapsedTimer(id);
      delete abortControllers.current[id];
    }
  };
  const handleProcessItem = async (id: string, forceRestart: boolean = false) => {
    const item = historyRef.current.find(i => i.id === id);
    if (!item) return;

    if (forceRestart) {
      toast.info("מתחיל עיבוד מחדש...");
    } else if (item.status === 'error') {
      toast.info("מנסה שוב...");
    }

    let content: string | File;
    if (item.inputType === 'text') {
      content = item.rawContent ||
      '';
    } else {
      if (!item.rawFile || !item.rawFile.name) {
        toast.error("לא ניתן לשחזר את הקובץ לאחר רענון העמוד. אנא העלה את הקובץ מחדש דרך התפריט הראשי.");
        return;
      }
      content = item.rawFile;
    }

    if (!content) return;
    const isRestarting = forceRestart || item.status === 'completed';

    if (isRestarting) {
      /** פלוש UI: לא למזג טקסט ישן מ-RAF/pending לפני איפוס שדות התצוגה */
      flushProcessingUiRafForId(id);
      delete processingUiPendingRef.current[id];
      delete pendingFirestoreHeavyRef.current[id];
    }

    if (isRestarting && (item.inputType === 'file' || item.inputType === 'link')) {
      extractionProgressClear(id);
    }

    updateHistoryItem(id, {
      status: 'processing',
      statusMsg: isRestarting ? 'מתחיל עיבוד מחדש...' : (item.status === 'idle' ? 'מתחיל עיבוד...' : 'ממשיך עיבוד מהנקודה שהופסקה...'),
      error: undefined,
      isExpanded: true,
      ...(isRestarting ? {
        resultText: '',
        formattedText: '',
        resultWordCount: 0,
        formattedWordCount: 0,
        elapsedTime: 0,
        processedChunks: undefined,
        // קובץ/קישור: איפוס מיידי של מונה המקור והטקסט הגולמי — לא להשאיר את הנתון מהריצה הקודמת עד שיגיע פלט חדש משלב 1
        ...(item.inputType === 'file' || item.inputType === 'link'
          ? {
              originalWordCount: 0,
              rawWordCount: 0,
              originalText: '',
              rawText: '',
            }
          : {}),
       } : {})
    });

    const initialElapsed = isRestarting ? 0 : (item.elapsedTime || 0);
    const startTime = Date.now();
    startElapsedTimer(id, () => initialElapsed + Math.floor((Date.now() - startTime) / 1000));
    const abortController = new AbortController();
    abortControllers.current[id] = abortController;

    // משתנים מקומיים לתפיסת הטקסט הסופי — מונעים race עם historyRef stale snapshot
    let _localText = '';
    let _localFormatted = '';
    let _localWordCount = 0;

    try {
      await formatLesson(
        content,
        item.inputType,
        (text) => {
          _localText = text;
          _localFormatted = text;
          _localWordCount = countWords(text);
          updateHistoryItem(id, {
            resultText: text,
            formattedText: text,
            resultWordCount: _localWordCount,
            formattedWordCount: _localWordCount,
          });
        },
        (statusMsg) => updateHistoryItem(id, { statusMsg }),
        (origText) => updateHistoryItem(id, { 
          originalWordCount: countWords(origText),
          rawWordCount: countWords(origText),
          originalText: origText,
          rawText: origText
        }),
        (total) => updateHistoryItem(id, { totalChunks: total }),
        isRestarting ? undefined : item.processedChunks,
        (chunks) => updateHistoryItem(id, { processedChunks: chunks }),
        item.approximateWordCount,
        abortController.signal,
        item.speakerNames,
        item.transcriptionType,
        item.customPrompt,
        item.lessonSpeaker,
 
        item.lessonTopic
      );
      updateHistoryItem(id, { status: 'completed', statusMsg: null, resultText: _localText, formattedText: _localFormatted, resultWordCount: _localWordCount });
    } catch (err: any) {
      if (err.name === 'AbortError' || err.message === 'AbortError') {
        updateHistoryItem(id, { status: 'error', error: 'העיבוד הופסק על ידי המשתמש', statusMsg: null });
      } else {
        console.error("Error processing lesson:", err);
        handleApiError(err, id);
      }
    } finally {
      stopElapsedTimer(id);
      delete abortControllers.current[id];
    }
  };
  // עדכון refs לגרסה האחרונה (מאפשר ל-runQueue לקרוא תמיד לגרסה עדכנית)
  handleProcessItemRef.current = handleProcessItem;
  handleReprocessTextRef.current = handleReprocessText;

  // ─── לוגיקת תור sequential ────────────────────────────────────────────────

  /** עדכון ref + state ביחד */
  const updateWorkQueue = (updater: (prev: WorkQueueItem[]) => WorkQueueItem[]) => {
    const next = updater(workQueueRef.current);
    workQueueRef.current = next;
    setWorkQueue(next);
  };

  /** runner: מריץ פריטים אחד-אחרי-השני ע"פ workQueueRef */
  const runQueue = async () => {
    if (isRunningQueueRef.current) return;
    isRunningQueueRef.current = true;
    try {
      while (true) {
        const nextItem = workQueueRef.current.find(q => q.status === 'waiting');
        if (!nextItem) break;
        const { id, mode, forceRestart } = nextItem;
        updateWorkQueue(prev => prev.map(q => q.id === id ? { ...q, status: 'active' } : q));
        try {
          if (mode === 'full') {
            await handleProcessItemRef.current(id, forceRestart);
          } else {
            await handleReprocessTextRef.current(id);
          }
          updateWorkQueue(prev => prev.map(q => q.id === id ? { ...q, status: 'done' } : q));
        } catch {
          updateWorkQueue(prev => prev.map(q => q.id === id ? { ...q, status: 'error' } : q));
        }
      }
    } finally {
      isRunningQueueRef.current = false;
    }
  };

  /** הוספת פריטים לתור והפעלת ה-runner */
  const addToQueue = (ids: string[], mode: QueueItemMode, forceRestart = true) => {
    const newItems: WorkQueueItem[] = ids.map(id => {
      const item = historyRef.current.find(i => i.id === id);
      return { id, title: item?.title || id, mode, status: 'waiting', forceRestart };
    });
    const existingActive = new Set(
      workQueueRef.current.filter(q => q.status === 'waiting' || q.status === 'active').map(q => q.id)
    );
    const appended = newItems.filter(ni => !existingActive.has(ni.id));
    if (appended.length === 0) {
      setTimeout(() => runQueue(), 0);
      return;
    }
    updateWorkQueue(prev => [...prev, ...appended]);
    setMainTab('queue');
    setTimeout(() => runQueue(), 0);
  };

  /** הסרת פריט ממתין מהתור */
  const removeFromQueue = (id: string) => {
    updateWorkQueue(prev => prev.filter(q => !(q.id === id && q.status === 'waiting')));
  };

  /** ניקוי פריטים שסיימו */
  const clearDoneFromQueue = () => {
    updateWorkQueue(prev => prev.filter(q => q.status === 'waiting' || q.status === 'active'));
  };

  // ─────────────────────────────────────────────────────────────────────────

  const handleProcessAllIdle = () => {
    const idleItems = historyRef.current.filter(item => item.status === 'idle');
    const validItems = idleItems.filter(item => {
      if (item.inputType === 'file' && (!item.rawFile || !item.rawFile.name)) {
        return false;
      }
      return true;
    });
    if (validItems.length < idleItems.length) {
      toast.error("חלק מהקבצים חסרים (כנראה עקב רענון העמוד). אנא העלה אותם מחדש.");
    }

    if (validItems.length > 0) {
      addToQueue(validItems.map(i => i.id), 'full', true);
      toast.info(`${validItems.length} פריטים נוספו לתור...`);
    }
  };
  const handleFilesAdded = (files: File[]) => {
    if (!IS_LOCAL_SERVER) {
      const hasHeavyMedia = files.some(f => {
        const isMedia = f.type.startsWith('audio/') || f.type.startsWith('video/');
        const isLarge = f.size > 20 * 1024 * 1024; // > 20 MB
        return isMedia && isLarge;
      });
      if (hasHeavyMedia) {
        toast.info(
          'קבצי שמע/וידאו גדולים דורשים חיתוך מקדים שמתבצע רק כשהשרת המקומי פעיל. ' +
          'להפעלה מלאה — הרץ את האפליקציה מהמחשב. קבצים קצרים (עד ~20MB) יעובדו ישירות.',
          { duration: 8000 }
        );
      }
    }
    setPendingFiles(files);
    setInputType('file');
    setIsWizardOpen(true);
  };
  
  const handleDriveFileSelected = async (fileUrl: string, fileName: string, fileType: string, token: string) => {
    toast.info('מוריד קובץ מ-Google Drive...', { duration: 4000 });
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 120000); // 2 minute timeout for download
    try {
      const res = await fetch(fileUrl, {
        headers: {
          Authorization: `Bearer ${token}`
        },
        signal: controller.signal
      });

      if (!res.ok) {
        throw new Error(`Failed to download: ${res.statusText}`);
      }

      const blob = await res.blob();
      const driveFile = new File([blob], fileName, { type: fileType || blob.type });
      handleFilesAdded([driveFile]);
    } catch (error) {
      console.error("Drive download error:", error);
      toast.error('שגיאה בהורדת הקובץ מ-Google Drive. יש לוודא שהקובץ אינו גדול מדי או שהרשת יציבה.');
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const onDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };
  const onDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFilesAdded(Array.from(e.dataTransfer.files));
    }
  };
  const handleDragStartItem = (e: React.DragEvent, id: string) => {
    setDraggedItemId(id);
    // Required for Firefox
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
    }
  };

  const handleDragOverItem = (e: React.DragEvent, id: string) => {
    e.preventDefault();
    if (!draggedItemId || draggedItemId === id) return;
    
    const draggedIndex = history.findIndex(item => item.id === draggedItemId);
    const targetIndex = history.findIndex(item => item.id === id);
    
    if (draggedIndex === -1 || targetIndex === -1) return;
    const newHistory = [...history];
    const [draggedItem] = newHistory.splice(draggedIndex, 1);
    newHistory.splice(targetIndex, 0, draggedItem);
    
    setHistory(newHistory);
    setSortBy('custom');
  };
  const handleDragEndItem = () => {
    setDraggedItemId(null);
  };
  const allFolders = Array.from<string>(new Set(history.map(item => item.folder || 'ראשי'))).filter(f => f !== 'פח אשפה' && f !== 'ראשי');
  allFolders.sort((a, b) => {
    const indexA = customFolderOrder.indexOf(a);
    const indexB = customFolderOrder.indexOf(b);
    if (indexA !== -1 && indexB !== -1) return indexA - indexB;
    if (indexA !== -1) return -1;
    if (indexB !== -1) return 1;
    return 0;
  });
  const filteredHistory = history.filter(item => {
    const itemFolder = item.folder || 'ראשי';
    if (activeTab === 'פח אשפה') return itemFolder === 'פח אשפה';
    if (itemFolder === 'פח אשפה') return false;
    if (activeTab === 'all') return true;
    if (activeTab === 'processing') return item.status === 'processing';
    return itemFolder === activeTab;
  });
  const sortedHistory = [...filteredHistory].sort((a, b) => {
    if (sortBy === 'custom') return 0;
    
    let comparison = 0;
    if (sortBy === 'date') {
      comparison = a.date - b.date;
    } else if (sortBy === 'title') {
      comparison = a.title.localeCompare(b.title);
    } else if (sortBy === 'words') {
      const aWords = a.originalWordCount || 0;
      const bWords = b.originalWordCount || 0;
      
      comparison = aWords - bWords;
    } else if (sortBy === 'type') {
      comparison = a.inputType.localeCompare(b.inputType);
    }
    
    return sortOrder === 'asc' ? comparison : -comparison;
  });
  const handleDelete = async (id: string) => {
    const item = history.find(i => i.id === id);
    if (!item) return;
    
    if (item.folder === 'פח אשפה') {
      abortTask(id);
      await deleteItem(id);
      idbDel(`file_${id}`).catch(e => console.error("Failed to delete file from DB", e));
      toast.success("הפריט נמחק לצמיתות");
    } else {
      abortTask(id);
      await updateHistoryItem(id, { folder: 'פח אשפה' });
      toast.success("הפריט הועבר לפח האשפה");
    }
  };

  const handleRestore = async (id: string) => {
    await updateHistoryItem(id, { folder: 'ראשי' });
    toast.success("הפריט שוחזר בהצלחה");
  };

  const handleCopyItemToFolder = async (id: string, targetFolder: string) => {
    const source = historyRef.current.find(i => i.id === id);
    if (!source) return;
    const newItem: TranscriptionItem = {
      ...source,
      id: `${Date.now()}${Math.random().toString(36).slice(2, 8)}`,
      folder: targetFolder,
      date: Date.now(),
      updatedAt: Date.now(),
      title: `${source.title} (עותק)`,
    };
    if (source.inputType === 'file') {
      const rawFile = source.rawFile ?? await idbGet(`file_${source.id}`);
      if (rawFile) {
        idbSet(`file_${newItem.id}`, rawFile).catch(e => console.error("Failed to copy file to IDB", e));
      }
    }
    saveItem(newItem); // saves locally + syncs to Firestore
    toast.success(`עותק נוצר בתיקייה "${targetFolder}"`);
  };

  const abortTask = (id: string) => {
    if (abortControllers.current[id]) {
      abortControllers.current[id].abort();
      delete abortControllers.current[id];
    }
    stopElapsedTimer(id);
    // Update state immediately for feedback
    updateHistoryItem(id, { 
      status: 'error', 
      statusMsg: 'העיבוד הופסק על ידי המשתמש'
    });
  };

  const handleClearAll = async () => {
    if (showClearConfirm) {
      const itemsToDelete = selectedItems.size > 0 ?
      history.filter(i => selectedItems.has(i.id)) : filteredHistory;
      
      if (user && itemsToDelete.length > 0) {
        const ops = itemsToDelete.map(async (item) => {
          if (activeTab === 'פח אשפה') {
            await deleteDoc(doc(db, "transcriptions", item.id));
          } else {
            await mergeTranscriptionToCloud(item, { folder: 'פח אשפה' });
          }
        });
        const results = await Promise.allSettled(ops);
        const cloudFailed = results.some((r) => r.status === 'rejected');
        if (cloudFailed) {
          results.forEach((r) => {
            if (r.status === 'rejected') {
              console.error('Firestore bulk_operation item failed:', r.reason);
            }
          });
          toast.error('הענן דחה חלק מהפעולות; ההיסטוריה במכשיר זה עודכנה בכל זאת.');
        }
      }

      if (activeTab === 'פח אשפה') {
        for (const item of itemsToDelete) {
          if (item.inputType === 'file') {
            idbDel(`file_${item.id}`).catch(e => console.error("Failed to delete file from DB", e));
          }
        }
        setHistory(prev => prev.filter(i => !itemsToDelete.some(it => it.id === i.id)));
        toast.success(selectedItems.size > 0 ? "הפריטים נמחקו בהצלחה" : "פח האשפה רוקן בהצלחה");
      } else {
        for (const item of itemsToDelete) {
          abortTask(item.id);
        }
        setHistory(prev => prev.map(item => itemsToDelete.some(it => it.id === item.id) ? { ...item, folder: 'פח אשפה' } : item));
        toast.success("הפריטים הועברו לפח האשפה");
      }
      
      setSelectedItems(new Set());
      setShowClearConfirm(false);
    } else {
      setShowClearConfirm(true);
      setTimeout(() => setShowClearConfirm(false), 3000);
    }
  };
  const toggleSelection = (id: string) => {
    const newSelected = new Set(selectedItems);
    if (newSelected.has(id)) {
      newSelected.delete(id);
    } else {
      newSelected.add(id);
    }
    setSelectedItems(newSelected);
  };

  const toggleSelectAll = () => {
    if (selectedItems.size === filteredHistory.length && filteredHistory.length > 0) {
      setSelectedItems(new Set());
    } else {
      setSelectedItems(new Set(filteredHistory.map(item => item.id)));
    }
  };
  const toggleExpandAll = () => {
    const anyExpanded = filteredHistory.length > 0 && filteredHistory.some(item => item.isExpanded);
    setHistory(prev => prev.map(item => {
      if (filteredHistory.some(fItem => fItem.id === item.id)) {
        return { ...item, isExpanded: !anyExpanded };
      }
      return item;
    }));
  };

  const handleCopySelected = async (targetFolder: string) => {
    const sources = Array.from(selectedItems as Set<string>)
      .map(id => historyRef.current.find(i => i.id === id))
      .filter((i): i is TranscriptionItem => !!i);

    const newItems: TranscriptionItem[] = sources.map((source, idx) => ({
      ...source,
      id: `${Date.now() + idx}${Math.random().toString(36).slice(2, 8)}`,
      folder: targetFolder,
      date: Date.now() + idx,
      updatedAt: Date.now() + idx,
      title: `${source.title} (עותק)`,
    }));

    // Copy rawFile to IDB under the new IDs for file items
    await Promise.all(sources.map(async (source, idx) => {
      if (source.inputType === 'file') {
        const rawFile = source.rawFile ?? await idbGet(`file_${source.id}`);
        if (rawFile) {
          idbSet(`file_${newItems[idx].id}`, rawFile).catch(e => console.error("Failed to copy file to IDB", e));
        }
      }
    }));

    // Save each item locally + sync to Firestore
    newItems.forEach(item => saveItem(item));
    setSelectedItems(new Set());
    toast.success(`${newItems.length} פריטים הועתקו לתיקייה "${targetFolder}"`);
  };

  const handleMoveSelected = async (folder: string) => {
    if (user) {
      const ids = Array.from(selectedItems) as string[];
      const results = await Promise.allSettled(
        ids.map(async (id) => {
          const item = historyRef.current.find((i) => i.id === id);
          if (!item) return;
          await mergeTranscriptionToCloud(item, { folder });
        })
      );
      if (results.some((r) => r.status === 'rejected')) {
        results.forEach((r) => {
          if (r.status === 'rejected') console.error('Firestore bulk_move item failed:', r.reason);
        });
        toast.error('הענן דחה חלק מהעברות; ההיסטוריה במכשיר זה עודכנה בכל זאת.');
      }
    }
    
    setHistory(prev => prev.map(item => selectedItems.has(item.id) ? { ...item, folder } : item));
    setSelectedItems(new Set());
    setShowMoveMenu(false);
  };

  const handleRestoreSelected = async () => {
    if (user) {
      const ids = Array.from(selectedItems) as string[];
      const results = await Promise.allSettled(
        ids.map(async (id) => {
          const item = historyRef.current.find((i) => i.id === id);
          if (!item) return;
          await mergeTranscriptionToCloud(item, { folder: 'ראשי' });
        })
      );
      if (results.some((r) => r.status === 'rejected')) {
        results.forEach((r) => {
          if (r.status === 'rejected') console.error('Firestore bulk_restore item failed:', r.reason);
        });
        toast.error('הענן דחה חלק מהשחזורים; ההיסטוריה במכשיר זה עודכנה בכל זאת.');
      }
    }

    setHistory(prev => prev.map(item => selectedItems.has(item.id) ? { ...item, folder: 'ראשי' } : item));
    setSelectedItems(new Set());
    toast.success("הפריטים שוחזרו בהצלחה");
  };

  const confirmCreateTab = () => {
    if (newTabName && newTabName.trim()) {
      handleMoveSelected(newTabName.trim());
      if (!allFolders.includes(newTabName.trim())) {
        setActiveTab(newTabName.trim());
      }
      setIsCreatingTab(false);
      setNewTabName("");
    }
  };

  const handleRenameFolder = async (oldName: string) => {
    const newName = editFolderName.trim();
    if (!newName || newName === oldName) {
      setEditingFolder(null);
      return;
    }
    
    const itemsToUpdate = history.filter(item => item.folder === oldName);
    for (const item of itemsToUpdate) {
      await updateHistoryItem(item.id, { folder: newName });
    }
    
    setCustomFolderOrder(prev => prev.map(f => f === oldName ? newName : f));
    if (activeTab === oldName) setActiveTab(newName);
    setEditingFolder(null);
    toast.success("שם הלשונית עודכן");
  };
  const confirmDeleteFolder = async () => {
    if (!folderToDelete) return;
    const itemsToUpdate = history.filter(item => item.folder === folderToDelete);
    for (const item of itemsToUpdate) {
      if (deleteFolderAction === 'trash') {
        abortTask(item.id);
        await updateHistoryItem(item.id, { folder: 'פח אשפה' });
      } else {
        await updateHistoryItem(item.id, { folder: deleteFolderTarget });
      }
    }
    
    setCustomFolderOrder(prev => prev.filter(f => f !== folderToDelete));
    if (activeTab === folderToDelete) setActiveTab('ראשי');
    setFolderToDelete(null);
    toast.success("הלשונית נמחקה");
  };

  const toggleExpand = (id: string) => {
    updateHistoryItem(id, { isExpanded: !history.find(i => i.id === id)?.isExpanded });
  };

  const formatTime = (seconds: number) => {
    const m = Math.floor(seconds / 60).toString().padStart(2, '0');
    const s = (seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };
  return (
    <div className="app-shell min-h-screen bg-sky-50 text-slate-900 font-sans selection:bg-[#dbe4e6] selection:text-[#1d3238] p-1.5 md:p-4 lg:p-8">
      <Toaster position="bottom-center" />
      <div className="w-full mx-auto max-w-[1720px] space-y-2 md:space-y-8">
        
        {/* Header */}
        <header className="app-header text-center space-y-0.5 md:space-y-4 relative z-10 pt-0 md:pt-4 px-2 md:px-8 pb-0 md:pb-8">
          <div className="absolute top-0 right-0 flex flex-wrap justify-end gap-1 md:gap-2 z-20 w-full md:w-auto">
            {user && (
              <button 
                onClick={handleManualSync}
                disabled={isSyncing}
                className="bg-green-100 text-green-700 hover:bg-green-200 disabled:opacity-50 disabled:cursor-not-allowed text-[9px] md:text-xs font-bold px-1.5 md:px-3 py-0.5 md:py-1.5 rounded flex items-center gap-1 transition-colors shadow-sm"
                title="סנכרן ידני"
              >
                {isSyncing ? (
                  <Loader2 size={10} className="md:w-[14px] md:h-[14px] animate-spin" />
                ) : (
                  <RefreshCw size={10} className="md:w-[14px] md:h-[14px]" />
                )}
                סנכרון
              </button>
            )}
            <div className="relative">
              <button
                onClick={() => setShowBackupDropdown(v => !v)}
                className="bg-purple-100 text-purple-700 hover:bg-purple-200 text-[9px] md:text-xs font-bold px-1.5 md:px-3 py-0.5 md:py-1.5 rounded flex items-center gap-1 transition-colors shadow-sm"
                title="גיבוי היסטוריית תמלולים"
              >
                <Archive size={10} className="md:w-[14px] md:h-[14px]" /> גיבוי
              </button>
              {showBackupDropdown && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowBackupDropdown(false)} />
                  <div className="absolute left-0 top-full mt-1.5 z-50 bg-white rounded-xl shadow-xl border border-slate-200 p-2 min-w-[175px] flex flex-col gap-0.5" dir="rtl">
                    <p className="text-[10px] text-slate-400 px-2 pb-1.5 border-b border-slate-100 font-medium">גיבוי היסטוריית תמלולים</p>
                    <button
                      onClick={() => { handleExportHistoryBackup(); setShowBackupDropdown(false); }}
                      disabled={!user || isExportingHistoryBackup || isImportingHistoryBackup}
                      title={user ? 'הורד גיבוי JSON מהענן' : 'יש להתחבר כדי להוריד גיבוי מהענן'}
                      className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-green-50 text-green-700 text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed text-right"
                    >
                      {isExportingHistoryBackup ? <Loader2 size={12} className="animate-spin shrink-0" /> : <Download size={12} className="shrink-0" />}
                      ייצוא JSON
                    </button>
                    <button
                      onClick={() => { openHistoryBackupImport(); setShowBackupDropdown(false); }}
                      disabled={isExportingHistoryBackup || isImportingHistoryBackup}
                      className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-blue-50 text-blue-700 text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed text-right"
                    >
                      {isImportingHistoryBackup ? <Loader2 size={12} className="animate-spin shrink-0" /> : <Upload size={12} className="shrink-0" />}
                      ייבוא JSON
                    </button>
                    <input
                      ref={historyBackupInputRef}
                      type="file"
                      accept="application/json,.json"
                      onChange={handleHistoryBackupImport}
                      className="hidden"
                    />
                  </div>
                </>
              )}
            </div>
            <button 
              onClick={handleConnectKey}
              className="bg-amber-100 text-amber-700 hover:bg-amber-200 text-[9px] md:text-xs font-bold px-1.5 md:px-3 py-0.5 md:py-1.5 rounded flex items-center gap-1 transition-colors shadow-sm"
              title="הגדר מפתח API"
            >
              <Key size={10} className="md:w-[14px] md:h-[14px]" /> מפתח API
            </button>
            {!isInstalledAsPwa && (
              <button
                onClick={handleInstallApp}
                className="bg-blue-100 text-blue-700 hover:bg-blue-200 text-[9px] md:text-xs font-bold px-1.5 md:px-3 py-0.5 md:py-1.5 rounded flex items-center gap-1 transition-colors shadow-sm"
                title="התקן כאפליקציה נפרדת על המכשיר"
              >
                <Download size={10} className="md:w-[14px] md:h-[14px]" /> התקן
              </button>
            )}
            
            
            {isAuthReady && (
              <div className="flex items-center gap-2 mr-2">
                {user ?
(
                  <div className="flex items-center gap-2">
                    <div className="hidden md:flex flex-col items-end">
                      <span className="text-xs font-bold text-slate-700">{user.displayName}</span>
                      <span className="text-[10px] text-slate-500">{user.email}</span>
                    </div>
                    {user.photoURL ? (
                      <img src={user.photoURL} alt={user.displayName || ''} className="w-8 h-8 rounded-full border border-slate-200" referrerPolicy="no-referrer" />
                    ) : (
                      <div className="w-8 h-8 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center text-xs font-bold border border-blue-200">
                        {user.displayName?.charAt(0) || 'U'}
                      </div>
                    )}
                     <button
                      onClick={handleLogout}
                      className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                      title="התנתק"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                   <button
                    onClick={handleLogin}
                    disabled={isLoggingIn}
                    className="text-[9px] md:text-xs font-bold px-2 py-1.5 rounded bg-white text-blue-600 border border-blue-200 hover:bg-blue-50 transition-colors flex items-center gap-1 shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isLoggingIn ?
(
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Users className="w-3 h-3" />
                    )}
                     {isLoggingIn ?
'מתחבר...' : 'התחבר'}
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="mx-auto flex w-fit max-w-full flex-row-reverse items-center justify-center gap-1.5 md:gap-3" dir="rtl">
            <div className="inline-flex shrink-0 items-center justify-center w-7 h-7 md:w-14 md:h-14 rounded-lg md:rounded-[1.4rem] bg-blue-500 text-white shadow-[0_18px_44px_rgba(32,58,66,0.18)] ring-1 ring-white/70">
               <FileText className="w-3.5 h-3.5 md:w-6 md:h-6" />
            </div>
            <div className="flex min-w-0 flex-col items-end text-right">
              <h1 className="whitespace-nowrap text-base md:text-4xl font-semibold tracking-tight leading-none text-slate-900" dir="rtl">
                מסדר התמלולים <span className="text-blue-600">החכם v{APP_VERSION}</span>
              </h1>
              <span className="mt-0.5 w-fit text-[9px] md:text-xs bg-blue-100 text-blue-800 px-2 py-0.5 rounded-full font-medium">גרסה {APP_VERSION}</span>
            </div>
          </div>
           <p className="hidden md:block text-base text-slate-600 max-w-2xl mx-auto leading-relaxed px-4" dir="rtl">
            העלו קובץ, הדביקו טקסט או הזינו קישור, והמערכת תסדר את התמלול למבנה קריא, תתקן כתיב ותשמור על כל התוכן המקורי.
</p>
          <button 
            onClick={() => {
              if (confirm("האם לרענן את האפליקציה ולנקות את הזיכרון?")) {
                clearLocalStorage();
if ('serviceWorker' in navigator) {
                  navigator.serviceWorker.getRegistrations().then(function(registrations) {
                    for(let registration of registrations) {
                      registration.unregister();
                    }
                   });
                }
                window.location.reload();
}
            }}
            className="text-[9px] md:text-xs text-slate-400 hover:text-slate-600 underline mt-0 md:mt-2 block mx-auto"
          >
            רענן אפליקציה ונקה זיכרון (אם יש בעיות)
          </button>
        </header>

        {/* Main nav: הוספה / רשימה / תור (מוצג כשיש היסטוריה או פריטים בתור) */}
        {(history.length > 0 || workQueue.length > 0) && (
          <div className="flex bg-sky-50 p-1 rounded-xl mb-4 shadow-inner gap-1" dir="rtl">
            <button
              type="button"
              onClick={() => setMainTab('new')}
              className={`flex-1 flex items-center justify-center gap-1 sm:gap-2 py-2 sm:py-2.5 px-2 sm:px-4 rounded-lg text-xs sm:text-sm font-bold transition-all ${mainTab === 'new' ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
            >
               <FileText className="w-4 h-4 shrink-0" /> <span className="truncate">הוספת תמלול</span>
            </button>
            <button
              type="button"
              onClick={() => setMainTab('history')}
              disabled={history.length === 0}
              className={`flex-1 flex items-center justify-center gap-1 sm:gap-2 py-2 sm:py-2.5 px-2 sm:px-4 rounded-lg text-xs sm:text-sm font-bold transition-all ${mainTab === 'history' ?
'bg-white text-blue-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'} ${history.length === 0 ? 'opacity-40 pointer-events-none' : ''}`}
            >
              <History className="w-4 h-4 shrink-0" /> <span className="truncate">התמלולים שלי</span>
            </button>
            <button
              type="button"
              onClick={() => setMainTab('queue')}
              className={`flex-1 flex items-center justify-center gap-1 sm:gap-2 py-2 sm:py-2.5 px-2 sm:px-4 rounded-lg text-xs sm:text-sm font-bold transition-all ${mainTab === 'queue' ?
'bg-white text-blue-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
            >
              <ListOrdered className="w-4 h-4 shrink-0" />
              <span className="truncate">ממתינים בתור</span>
              <span className={`text-[10px] sm:text-xs min-w-[1.25rem] px-1.5 py-0.5 rounded-full font-bold shrink-0 ${mainTab === 'queue' ? 'bg-blue-200 text-blue-900' : 'bg-sky-100 text-slate-600'}`}>
                {workQueue.length}
              </span>
            </button>
          </div>
        )}

        <div 
          className={`flex flex-col ${(history.length > 0 || workQueue.length > 0) ?
'lg:flex-row' : ''} gap-4 lg:gap-0 items-start relative`}
          style={{ '--right-pane-width': `${rightPaneWidth}%` } as React.CSSProperties}
        >
          {/* Right Side (Input) */}
          <div className={`${(history.length > 0 || workQueue.length > 0) ?
'w-full lg:w-[var(--right-pane-width)] lg:sticky lg:top-8 lg:pl-4' : 'max-w-5xl mx-auto w-full'} space-y-2 md:space-y-8 shrink-0 ${(history.length > 0 || workQueue.length > 0) && (mainTab === 'history' || mainTab === 'queue') ?
'hidden lg:block' : ''}`}>
            {!hasApiKey && (
          <div className="bg-amber-50 border border-amber-200 p-3 md:p-4 rounded-xl flex flex-col sm:flex-row items-center justify-between gap-2 md:gap-4 shadow-sm" dir="rtl">
            <div className="flex items-center gap-2 md:gap-3">
              <div className="bg-amber-100 p-1.5 md:p-2 rounded-full text-amber-600">
                <Key size={16} className="md:w-5 md:h-5" />
               </div>
              <div>
                <h3 className="font-bold text-amber-900 text-sm md:text-base">חיבור חשבון בתשלום</h3>
                <p className="text-xs md:text-sm text-amber-700">כדי למנוע שגיאות עומס (Rate Limits), אנא חבר את מפתח ה-API של חשבון ה-Google Cloud שלך.</p>
              </div>
             </div>
            <button 
              onClick={handleConnectKey}
              className="bg-amber-500 hover:bg-amber-600 text-white px-3 md:px-4 py-1.5 md:py-2 rounded-lg text-sm md:text-base font-medium transition-colors whitespace-nowrap"
            >
              הגדר מפתח API
            </button>
          </div>
        )}

        <div className="work-panel bg-white p-2 md:p-6 rounded-xl md:rounded-2xl shadow-sm border border-slate-200">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 md:gap-6">
            
            {/* File Input */}
            <div className="flex flex-col h-full order-1 md:order-2">
              <div className="flex items-center justify-between mb-2">
                <div className="w-1/3 hidden md:block">
                  <DrivePicker onFileSelected={handleDriveFileSelected} />
                </div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-slate-700" dir="rtl">העלאת קבצים</h3>
                  <FileAudio size={16} className="text-blue-600" />
                </div>
              </div>

              {/* Mobile: two compact buttons */}
              <div className="flex md:hidden gap-2 mb-2" dir="rtl">
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="flex-1 flex items-center justify-center gap-2 py-3 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-700 font-medium text-sm transition-colors"
                >
                  <Upload size={16} /> העלאת קובץ
                </button>
                <div className="flex-1">
                  <DrivePicker onFileSelected={handleDriveFileSelected} />
                </div>
              </div>
              {!IS_LOCAL_SERVER && (
                <p className="md:hidden text-[10px] text-amber-600 mb-2 bg-amber-50 rounded px-2 py-1 border border-amber-200 text-right">
                  ⚠️ קבצי שמע/וידאו מעל ~20MB דורשים הפעלה מהמחשב
                </p>
              )}

              {/* Desktop: dashed drop zone */}
              <div
                className={`hidden md:flex flex-grow border-2 border-dashed rounded-xl p-6 flex-col items-center justify-center gap-2 transition-colors cursor-pointer min-h-[160px] ${isDragging ?
'border-blue-500 bg-blue-50' : 'border-slate-300 hover:border-blue-400 hover:bg-slate-50'}`}
                onClick={() => fileInputRef.current?.click()}
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onDrop={onDrop}
              >
                <div className={`w-10 h-10 rounded-full flex items-center justify-center mb-1 transition-colors ${isDragging ?
'bg-blue-100 text-blue-600' : 'bg-sky-50 text-slate-500'}`}>
                  <Upload size={20} />
                </div>
                <div className="text-center">
                  <p className="text-sm font-medium text-slate-700">לחצו או גררו קבצים לכאן</p>
                  <p className="text-xs text-slate-500 mt-1">ניתן להעלות מספר קבצים יחד (MP3, MP4, DOCX, PDF, TXT)</p>
                  {!IS_LOCAL_SERVER && (
                    <p className="text-[10px] text-amber-600 mt-2 bg-amber-50 rounded px-2 py-1 border border-amber-200">
                      ⚠️ קבצי שמע/וידאו מעל ~20MB דורשים הפעלה מהמחשב
                    </p>
                  )}
                </div>
              </div>
              <input
                type="file"
                ref={fileInputRef}
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    handleFilesAdded(Array.from(e.target.files));
                    e.target.value = '';
                  }
                }}
                accept="audio/*,video/*,.pdf,.txt,.doc,.docx,.rtf"
                multiple
                className="hidden"
              />
            </div>

            {/* Text Input */}
            <div className="flex flex-col h-full order-2 md:order-1">
              
<div className="flex items-center justify-end gap-2 mb-2">
                <h3 className="text-sm font-bold text-slate-700" dir="rtl">הזנת טקסט</h3>
                <FileText size={16} className="text-blue-600" />
              </div>
              <div className="relative flex-grow flex flex-col">
                <textarea
                   dir="rtl"
                  value={inputText}
                  onChange={(e) => {
                    setInputText(e.target.value);
setInputType('text');
                  }}
                  placeholder="הדביקו כאן את התמלול הגולמי..."
                  className="w-full flex-grow min-h-[120px] p-2 md:p-3 rounded-lg md:rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all resize-none text-slate-800 placeholder:text-slate-400 text-xs md:text-sm"
                />
                {inputText.trim() && (
                   <div className="absolute bottom-14 left-2 bg-white/80 backdrop-blur-sm px-1.5 py-0.5 rounded text-[9px] md:text-[10px] font-bold text-slate-500 border border-slate-100 shadow-sm" dir="rtl">
                    {inputText.trim().split(/\s+/).filter(w => w.length > 0).length.toLocaleString()} מילים
                  </div>
                )}
                 <button
                  onClick={() => { setInputType('text');
setIsWizardOpen(true); }}
                  disabled={!inputText.trim()}
                  className="mt-3 w-full font-medium py-2 md:py-3 px-4 md:px-6 rounded-lg md:rounded-xl transition-all flex items-center justify-center gap-1.5 md:gap-2 shadow-sm hover:shadow-md text-sm md:text-base bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  המשך עם טקסט
                 </button>
              </div>
            </div>

          </div>
        </div>
        </div>

        {/* Resizer */}
        {(history.length > 0 || workQueue.length > 0) && (
          <div 
             className="hidden lg:flex w-4 cursor-col-resize items-center justify-center shrink-0 z-10 hover:bg-slate-100/50 transition-colors rounded-full mx-1 self-stretch"
            onMouseDown={startResizing}
          >
            <div className={`w-1 h-12 rounded-full transition-colors ${isResizing ? 'bg-blue-500' : 'bg-slate-200'}`} />
          </div>
        )}

        {/* Left Side (History / תור) */}
         {((mainTab === 'history' && history.length > 0) || mainTab === 'queue') && (
          <div className={`flex-1 min-w-0 w-full lg:pr-4 ${mainTab === 'new' ?
'hidden lg:block' : ''}`}>
            {mainTab === 'queue' ? (
              <div className="w-full max-w-3xl mx-auto py-2 md:py-4 px-1 md:px-2 min-h-[40vh]">
                <QueuePanel
                  variant="page"
                  items={workQueue}
                  onRemove={removeFromQueue}
                  onClearDone={clearDoneFromQueue}
                />
              </div>
            ) : (
            <div className="flex flex-col md:flex-row gap-2 md:gap-6" dir="rtl">
            {/* Mobile: folder dropdown button */}
            <div className="md:hidden relative mb-1" dir="rtl">
              <button
                onClick={() => setShowFolderDropdown(v => !v)}
                className="w-full flex items-center justify-between px-3 py-2.5 bg-white border border-slate-300 rounded-xl shadow-sm text-sm font-medium text-slate-700"
              >
                <span className="flex items-center gap-2">
                  {showFolderDropdown ? <ChevronUp size={16}/> : <ChevronDown size={16}/>}
                  {activeTab === 'all' ? 'הכל' : activeTab === 'processing' ? 'פעילים' : activeTab}
                </span>
                <span className="bg-blue-100 text-blue-800 text-xs font-bold px-2 py-0.5 rounded-full">
                  {activeTab === 'all' ? history.filter(i => i.folder !== 'פח אשפה').length
                   : activeTab === 'processing' ? history.filter(i => i.status === 'processing').length
                   : history.filter(i => (i.folder || 'ראשי') === activeTab).length}
                </span>
              </button>
              {showFolderDropdown && (
                <>
                  <div className="fixed inset-0 z-20" onClick={() => setShowFolderDropdown(false)} />
                  <div className="absolute top-full right-0 left-0 mt-1 bg-white border border-slate-200 rounded-xl shadow-xl z-30 py-1 max-h-72 overflow-y-auto">
                    {[
                      { key: 'all', label: 'הכל', count: history.filter(i => i.folder !== 'פח אשפה').length },
                      { key: 'ראשי', label: 'ראשי', count: history.filter(i => (i.folder || 'ראשי') === 'ראשי').length },
                      { key: 'processing', label: 'פעילים', count: history.filter(i => i.status === 'processing').length },
                      ...allFolders.map(f => ({ key: f, label: f, count: history.filter(i => (i.folder || 'ראשי') === f).length }))
                    ].map(({ key, label, count }) => (
                      <button key={key}
                        onClick={() => { setActiveTab(key); if (key !== 'all' && key !== 'processing') { setLastFolder(key); setLocalStorageItem('lastFolder', key); } setShowFolderDropdown(false); }}
                        className={`w-full flex items-center justify-between px-4 py-2.5 text-sm text-right transition-colors ${activeTab === key ? 'bg-blue-50 text-blue-800 font-bold' : 'text-slate-700 hover:bg-slate-50'}`}
                      >
                        <span>{activeTab === key ? '✓' : ''}</span>
                        <span>{label}</span>
                        <span className="text-xs text-slate-400">{count}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>

            {/* Sidebar Tabs */}
            <div className="w-full md:w-48 shrink-0 flex flex-col gap-2 md:gap-3 pb-2 md:pb-0 md:pl-4">
              <div className="hidden md:flex flex-col gap-1 md:gap-3 w-full">
                {lastFolder && lastFolder !== activeTab && (
                  <button
                    onClick={() => { setActiveTab(lastFolder); }}
                    className="w-full text-right px-3 py-2 md:px-4 md:py-3 text-sm md:text-base font-medium transition-all rounded-lg flex items-center justify-between gap-2 border border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100 shadow-sm"
                  >
                    <span className="flex items-center gap-1.5"><span className="text-xs">🕐</span> האחרון</span>
                    <span className="text-[10px] md:text-xs px-1.5 py-0.5 rounded-full font-bold bg-amber-200 text-amber-900 truncate max-w-[80px]">{lastFolder}</span>
                  </button>
                )}
                <button
                  onClick={() => setActiveTab('all')}
                  className={`w-full text-right px-3 py-2 md:px-4 md:py-3 text-sm md:text-base font-medium transition-all rounded-lg flex items-center justify-between gap-2 border shadow-sm ${activeTab === 'all' ?
'bg-blue-50 border-blue-200 text-blue-800' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50 hover:border-slate-300'}`}
                >
                  <span>הכל</span>
                  <span className={`text-[10px] md:text-xs px-1.5 md:px-2 py-0.5 rounded-full font-bold ${activeTab === 'all' ?
'bg-blue-200 text-blue-900' : 'bg-sky-50 text-slate-600'}`}>{history.filter(i => i.folder !== 'פח אשפה').length}</span>
                </button>
                <button
                  onClick={() => setActiveTab('ראשי')}
                  className={`w-full text-right px-3 py-2 md:px-4 md:py-3 text-sm md:text-base font-medium transition-all rounded-lg flex items-center justify-between gap-2 border shadow-sm ${activeTab === 'ראשי' ? 'bg-blue-50 border-blue-200 text-blue-800' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50 hover:border-slate-300'}`}
                >
                  <span>ראשי</span>
                  <span className={`text-[10px] md:text-xs px-1.5 md:px-2 py-0.5 rounded-full font-bold ${activeTab === 'ראשי' ?
'bg-blue-200 text-blue-900' : 'bg-sky-50 text-slate-600'}`}>{history.filter(i => (i.folder || 'ראשי') === 'ראשי').length}</span>
                </button>
                <button
                  onClick={() => setActiveTab('processing')}
                  className={`w-full text-right px-3 py-2 md:px-4 md:py-3 text-sm md:text-base font-medium transition-all rounded-lg flex items-center justify-between gap-2 border shadow-sm ${activeTab === 'processing' ? 'bg-blue-50 border-blue-200 text-blue-800' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50 hover:border-slate-300'}`}
                >
                  <span>פעילים</span>
                  <span className={`text-[10px] md:text-xs px-1.5 md:px-2 py-0.5 rounded-full font-bold ${activeTab === 'processing' ?
'bg-blue-200 text-blue-900' : 'bg-sky-50 text-slate-600'}`}>{history.filter(i => i.status === 'processing' && i.folder !== 'פח אשפה').length}</span>
                </button>
                {allFolders.map(folder => (
                  <div 
                    key={folder}
                    draggable
                    onDragStart={(e) => {
                      setDraggedTab(folder);
                      if (e.dataTransfer) {
                        e.dataTransfer.effectAllowed = 
'move';
                        e.dataTransfer.setData('text/plain', folder);
                      }
                    }}
                    onDragOver={(e) => {
                        e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (draggedTab && 
draggedTab !== folder) {
                        const newOrder = [...allFolders];
                        const draggedIndex = newOrder.indexOf(draggedTab);
                        const targetIndex = newOrder.indexOf(folder);
newOrder.splice(draggedIndex, 1);
                        newOrder.splice(targetIndex, 0, draggedTab);
                        setCustomFolderOrder(newOrder);
                      }
                      setDraggedTab(null);
}}
                    onDragEnd={() => setDraggedTab(null)}
                    className={`relative w-full flex items-center justify-between gap-0.5 md:gap-1 transition-all rounded-lg border shadow-sm cursor-grab active:cursor-grabbing ${activeTab === folder ?
'bg-blue-50 border-blue-200 text-blue-800' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50 hover:border-slate-300'} ${draggedTab === folder ?
'opacity-50' : ''}`}
                  >
                    {editingFolder === folder ?
(
                      <div className="flex items-center w-full px-2 py-1.5 md:py-2.5 gap-2">
                        <input
                          type="text"
                           value={editFolderName}
                          onChange={(e) => setEditFolderName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleRenameFolder(folder);
                             if (e.key === 'Escape') setEditingFolder(null);
                          }}
                          className="w-full bg-white border border-blue-300 rounded px-2 py-1 text-sm outline-none focus:ring-2 focus:ring-blue-500/20"
                           autoFocus
                          onClick={(e) => e.stopPropagation()}
                        />
                        <button onClick={(e) => { e.stopPropagation(); handleRenameFolder(folder); }} className="p-1 text-blue-600 hover:bg-blue-100 rounded">
                           <Check size={14} />
                        </button>
                      </div>
                    ) : (
                       <>
                        <button 
                          onClick={() => { setActiveTab(folder); setLastFolder(folder); setLocalStorageItem('lastFolder', folder); }} 
                          className="flex-1 text-right px-3 py-2 md:px-4 md:py-3 text-sm md:text-base font-medium flex items-center justify-between gap-2"
                        >
                          <span>{folder}</span>
                          <span className={`text-[10px] md:text-xs px-1.5 md:px-2 py-0.5 rounded-full font-bold shrink-0 ${activeTab === folder ?
'bg-blue-200 text-blue-900' : 'bg-sky-50 text-slate-600'}`}>{history.filter(i => (i.folder || 'ראשי') === folder).length}</span>
                        </button>
                        <div className="relative px-1 shrink-0">
                          <button 
                             onClick={(e) => {
                              e.stopPropagation();
setActiveFolderMenu(activeFolderMenu === folder ? null : folder);
                            }}
                            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100/50 rounded-md transition-colors"
                          >
                            <MoreVertical size={16} />
                           </button>
                          <AnimatePresence>
                            {activeFolderMenu === folder && (
                               <>
                                <div className="fixed inset-0 z-10" onClick={(e) => { e.stopPropagation(); setActiveFolderMenu(null); }} />
                                <motion.div 
                                   initial={{ opacity: 0, y: -10, scale: 0.95 }}
                                  animate={{ opacity: 1, y: 0, scale: 1 }}
                                  exit={{ opacity: 0, y: -10, scale: 0.95 }}
                                  transition={{ duration: 0.15, ease: "easeOut" }}
                                  className="absolute left-0 mt-1 w-32 bg-white rounded-lg shadow-lg border border-slate-200 py-1 z-20"
                                 >
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
setEditingFolder(folder);
                                      setEditFolderName(folder);
                                      setActiveFolderMenu(null);
                                    }}
                                    className="w-full text-right px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                                  >
                                    <Edit2 size={14} /> שינוי שם
                                  </button>
                                  <button
                                     onClick={(e) => {
                                      e.stopPropagation();
setFolderToDelete(folder);
                                      setActiveFolderMenu(null);
                                    }}
                                    className="w-full text-right px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 flex items-center gap-2"
                                  >
                                   <Trash2 size={14} /> מחיקה
                                  </button>
                                </motion.div>
                               </>
                            )}
                          </AnimatePresence>
                        </div>
                       </>
                    )}
                  </div>
                ))}
                <div className="hidden md:block w-full h-px bg-slate-100 my-1"></div>
                 <button 
                  onClick={() => setActiveTab('פח אשפה')} 
                  className={`whitespace-nowrap shrink-0 w-fit md:w-full text-right px-1.5 py-0.5 md:px-4 md:py-3 text-[11px] md:text-base font-medium transition-all rounded-lg flex items-center justify-center md:justify-between gap-1 md:gap-2 border shadow-sm ${activeTab === 'פח אשפה' ?
'bg-red-50 border-red-200 text-red-800' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50 hover:border-slate-300'}`}
                >
                  <span>פח אשפה</span>
                  <span className={`text-[10px] md:text-xs px-1.5 md:px-2 py-0.5 rounded-full font-bold ${activeTab === 'פח אשפה' ?
'bg-red-200 text-red-900' : 'bg-sky-50 text-slate-600'}`}>{history.filter(i => i.folder === 'פח אשפה').length}</span>
                </button>
              </div>
            </div>

            {/* Main Content Area */}
            <div className="flex-1 min-w-0 space-y-1 md:space-y-2">
              <div className="flex items-center 
justify-between px-1 md:px-2 flex-wrap gap-1 md:gap-2 border-b border-slate-200 pb-1 md:pb-2">
              <div className="flex items-center gap-1 md:gap-1.5 flex-wrap">
                <button 
                  onClick={handleClearAll}
                  className={`text-[9px] md:text-xs font-medium flex items-center gap-0.5 md:gap-1 px-1.5 py-0.5 rounded transition-colors ${showClearConfirm ?
'bg-red-100 text-red-700' : 'text-red-500 hover:text-red-700 hover:bg-red-50'}`}
                >
                  <Trash2 size={10} className="md:w-3 md:h-3" /> {showClearConfirm ?
'לחץ שוב לאישור מחיקה' : selectedItems.size > 0 ? 'מחק נבחרים' : activeTab === 'פח אשפה' ?
'רוקן פח אשפה' : 'נקה הכל'}
                </button>
                {selectedItems.size > 0 && activeTab === 'פח אשפה' && (
                  <button 
                    onClick={handleRestoreSelected}
                     className="text-[9px] md:text-xs font-medium flex items-center gap-0.5 md:gap-1 px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 hover:bg-blue-200 transition-colors"
                  >
                    <Undo2 size={10} className="md:w-3 md:h-3" /> שחזר נבחרים
                  </button>
                )}
                 {filteredHistory.some(item => item.status === 'idle') && (
                  <button 
                    onClick={handleProcessAllIdle}
                    className="text-[9px] md:text-xs font-medium flex items-center gap-0.5 md:gap-1 px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 hover:bg-blue-200 transition-colors"
                  >
                    <RefreshCw size={10} className="md:w-3 md:h-3" /> התחל את כל הממתינים בלשונית
                  </button>
                )}
                <button 
                   onClick={toggleSelectAll}
                  className="text-[9px] md:text-xs font-medium flex items-center gap-0.5 md:gap-1 px-1.5 py-0.5 rounded bg-sky-50 text-slate-700 hover:bg-slate-100 transition-colors"
                >
                  <Check size={10} className="md:w-3 md:h-3" /> {selectedItems.size === filteredHistory.length && filteredHistory.length > 0 ?
'בטל בחירה' : 'בחר הכל בלשונית'}
                </button>
                <button 
                  onClick={toggleExpandAll}
                  className="text-[9px] md:text-xs font-medium flex items-center gap-0.5 md:gap-1 px-1.5 py-0.5 rounded bg-sky-50 text-slate-700 hover:bg-slate-100 transition-colors"
                 >
                  {filteredHistory.length > 0 && filteredHistory.some(item => item.isExpanded) ?
<ChevronUp size={10} className="md:w-3 md:h-3" /> : <ChevronDown size={10} className="md:w-3 md:h-3" />}
                  {filteredHistory.length > 0 && filteredHistory.some(item => item.isExpanded) ?
'צמצם הכל' : 'הרחב הכל'}
                </button>
                {selectedItems.size > 0 && activeTab !== 'פח אשפה' && (
                  <>
                    <button
                       onClick={() => {
                        setItemsToShare(history.filter(i => selectedItems.has(i.id)));
                        setShowShareModal(true);
                      }}
                       className="text-[9px] md:text-xs font-medium flex items-center gap-0.5 md:gap-1 px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 hover:bg-blue-200 transition-colors"
                    >
                      <Share2 size={10} className="md:w-3 md:h-3" /> שתף נבחרים
                    </button>
                     <div className="relative">
                      <button 
                        onClick={() => setShowMoveMenu(!showMoveMenu)}
                        className="text-[9px] md:text-xs font-medium flex items-center gap-0.5 md:gap-1 px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 hover:bg-purple-200 transition-colors"
                       >
                        העבר ללשונית... <ChevronDown size={10} className="md:w-3 md:h-3" />
                      </button>
                      <AnimatePresence>
                         {showMoveMenu && (
                          <>
                            <div className="fixed inset-0 z-10" onClick={() => setShowMoveMenu(false)} />
                            <motion.div 
                              initial={{ opacity: 0, y: -10, scale: 0.95 }}
                              animate={{ opacity: 1, y: 0, scale: 1 }}
                               exit={{ opacity: 0, y: -10, scale: 0.95 }}
                              transition={{ duration: 0.15, ease: "easeOut" }}
                              className="absolute top-full right-0 mt-1 w-48 bg-white rounded-lg shadow-lg border border-slate-200 py-1 z-20" 
                            dir="rtl"
                            >
                              <button
                                 onClick={() => handleMoveSelected('ראשי')}
                                className="w-full text-right px-4 py-2 text-sm text-slate-700 hover:bg-sky-50"
                              >
                                 ראשי
                              </button>
                              {allFolders.map(folder => (
                                 <button
                                  key={folder}
                                  onClick={() => handleMoveSelected(folder)}
                                   className="w-full text-right px-4 py-2 text-sm text-slate-700 hover:bg-sky-50"
                                >
                                  {folder}
                                 </button>
                              ))}
                              <div className="h-px bg-slate-100 my-1"></div>
                               {!isCreatingTab ? (
                                <button
                                  onClick={() => setIsCreatingTab(true)}
                                   className="w-full text-right px-4 py-2 text-sm text-blue-600 hover:bg-blue-50 font-medium"
                                >
                                  + לשונית חדשה
                                 </button>
                              ) : (
                                <div className="px-4 py-2 flex flex-col gap-2">
                                   <input 
                                    type="text" 
                                    value={newTabName}
                                      onChange={e => setNewTabName(e.target.value)}
                                    placeholder="שם הלשונית..."
                                     className="w-full text-sm border border-slate-300 rounded px-2 py-1 outline-none focus:border-blue-500"
                                    autoFocus
                                    onKeyDown={e => {
                                       if (e.key === 'Enter') confirmCreateTab();
if (e.key === 'Escape') {
                                        setIsCreatingTab(false);
setNewTabName("");
                                      }
                                    }}
                                  />
                                   <div className="flex gap-2 justify-end">
                                    <button onClick={() => { setIsCreatingTab(false);
setNewTabName(""); }} className="text-xs text-slate-500 hover:text-slate-700">ביטול</button>
                                    <button onClick={confirmCreateTab} className="text-xs text-blue-600 font-bold hover:text-blue-700">צור והעבר</button>
                                  </div>
                                 </div>
                              )}
                            </motion.div>
                          </>
                         )}
                      </AnimatePresence>
                    </div>
                  </>
                )}
               </div>
              <div className="flex items-center gap-1.5 md:gap-2 flex-wrap" dir="rtl">
                <h2 className="text-sm md:text-lg font-bold text-slate-800 flex items-center gap-1 md:gap-1.5">
                  <History size={14} className="md:w-4 md:h-4 text-slate-500" /> רשימת תמלולים
                </h2>
                 <div className="h-3 md:h-5 w-px bg-slate-200 mx-1 hidden sm:block"></div>
                <div className="flex items-center gap-1 md:gap-1.5 bg-white px-1 md:px-1.5 py-0.5 rounded border border-slate-200 shadow-sm">
                  <ArrowUpDown size={10} className="md:w-3 md:h-3 text-slate-400" />
                  <select 
                     value={sortBy} 
                    onChange={(e) => setSortBy(e.target.value as any)}
                    className="text-[10px] md:text-xs bg-transparent border-none text-slate-700 focus:ring-0 cursor-pointer outline-none p-0"
                    dir="rtl"
                  >
                     <option value="custom">סדר מותאם (גרירה)</option>
                    <option value="date">תאריך</option>
                    <option value="title">שם קובץ</option>
                    <option value="words">מספר מילים</option>
                     <option value="type">סוג קלט</option>
                  </select>
                  {sortBy !== 'custom' && (
                    <button 
                      onClick={() => setSortOrder(prev => prev === 'asc' ?
'desc' : 'asc')}
                      className="p-1 rounded hover:bg-sky-50 text-slate-500 transition-colors"
                      title={sortOrder === 'asc' ?
'סדר עולה' : 'סדר יורד'}
                    >
                      {sortOrder === 'asc' ?
<ChevronUp size={14} /> : <ChevronDown size={14} />}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <motion.div
               key={activeTab}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3 }}
            >
              {sortedHistory.map((item) => (
                 <HistoryCard 
                  key={item.id} 
                  item={item} 
                  onDelete={() => handleDelete(item.id)}
                  onRestore={() => handleRestore(item.id)}
                   onToggle={() => toggleExpand(item.id)}
                  onRetry={() => addToQueue([item.id], 'full', false)}
                  onContinue={() => handleContinue(item.id)}
                  onRestart={() => {
                    if (item.originalText) {
                      setPendingQueueIds([item.id]);
                      setShowProcessModeDialog(true);
                    } else {
                      addToQueue([item.id], 'full', true);
                    }
                  }}
                  onReprocessText={() => {
                    setPendingQueueIds([item.id]);
                    setShowProcessModeDialog(true);
                  }}
                   onEdit={(text) => updateHistoryItem(item.id, { 
                    resultText: text, 
                    formattedText: text,
                    resultWordCount: countWords(text),
                    formattedWordCount: countWords(text),
                  })}
                  onEditTitle={(title) => updateHistoryItem(item.id, 
{ title })}
                  onUpdateSpeakerNames={(names) => updateHistoryItem(item.id, { speakerNames: names })}
                  onUpdateCustomPrompt={(prompt) => updateHistoryItem(item.id, { customPrompt: prompt })}
                  onUpdateLessonSpeaker={(speaker) => updateHistoryItem(item.id, { lessonSpeaker: speaker })}
                  onUpdateLessonTopic={(topic) => updateHistoryItem(item.id, { lessonTopic: topic })}
                   onUpdateTranscriptionType={(type) => updateHistoryItem(item.id, { transcriptionType: type })}
                  onFileUpload={(file) => updateHistoryItem(item.id, { rawFile: file, title: file.name })}
                  onAbort={() => abortTask(item.id)}
                  onShare={() => { setItemsToShare([item]);
setShowShareModal(true); }}
                  formatTime={formatTime}
                  draggable={sortBy === 'custom'}
                  onDragStart={(e) => handleDragStartItem(e, item.id)}
                  onDragOver={(e) => handleDragOverItem(e, item.id)}
                  onDragEnd={handleDragEndItem}
                   isDragging={draggedItemId === item.id}
                  isSelected={selectedItems.has(item.id)}
                  onToggleSelect={() => toggleSelection(item.id)}
                  activeMenuId={activeMenuId}
                  setActiveMenuId={setActiveMenuId}
                  allFolders={allFolders}
                  onCopyToFolder={(targetFolder) => handleCopyItemToFolder(item.id, targetFolder)}
                 />
              ))}
            </motion.div>
            </div>
          </div>
            )}
          </div>
        )}
        </div>

        {/* Delete Folder Dialog */}
         {folderToDelete && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-xl max-w-md w-full p-6 space-y-4" dir="rtl">
              <h3 className="text-xl font-bold text-slate-900">מחיקת לשונית</h3>
              <p className="text-slate-600 text-sm">
                בלשונית <strong>{folderToDelete}</strong> יש {history.filter(i => i.folder 
=== folderToDelete).length} תמלולים. מה תרצה לעשות איתם?
              </p>
              
              <div className="space-y-2 mt-4">
                <label className="flex items-center gap-2 p-3 border rounded-lg cursor-pointer hover:bg-slate-50 transition-colors">
                  <input 
                    type="radio" 
                    name="deleteAction" 
                    value="move" 
                    checked={deleteFolderAction === 'move'} 
                    onChange={() => setDeleteFolderAction('move')}
                   className="text-blue-600 focus:ring-blue-500"
                  />
                  <span className="text-sm font-medium">העבר ללשונית אחרת:</span>
                  <select 
                    value={deleteFolderTarget}
                   onChange={(e) => setDeleteFolderTarget(e.target.value)}
                    disabled={deleteFolderAction !== 'move'}
                    className="text-sm border border-slate-300 rounded px-2 py-1 outline-none focus:border-blue-500 disabled:opacity-50"
                  >
                    <option 
value="ראשי">ראשי</option>
                    {allFolders.filter(f => f !== folderToDelete).map(f => (
                      <option key={f} value={f}>{f}</option>
                    ))}
                  </select>
                 </label>
                
                <label className="flex items-center gap-2 p-3 border rounded-lg cursor-pointer hover:bg-slate-50 transition-colors">
                  <input 
                    type="radio" 
                    name="deleteAction" 
                    value="trash" 
                    checked={deleteFolderAction === 'trash'} 
                    onChange={() => setDeleteFolderAction('trash')}
                    className="text-red-600 focus:ring-red-500"
                   />
                  <span className="text-sm font-medium text-red-600">מחק את כל התמלולים (העבר לפח אשפה)</span>
                </label>
              </div>

              <div className="flex justify-end gap-3 pt-4">
                 <button 
                  onClick={() => setFolderToDelete(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-sky-50 rounded-lg transition-colors"
                >
                  ביטול
                </button>
                 <button 
                  onClick={confirmDeleteFolder}
                  className="px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors"
                >
                  מחק לשונית
                 </button>
              </div>
            </div>
          </div>
        )}

        {/* API Key Dialog */}
        {showApiKeyDialog && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4 backdrop-blur-sm">
             <div className="bg-white rounded-2xl shadow-xl max-w-md w-full p-6 space-y-4" dir="rtl">
              <h3 className="text-xl font-bold text-slate-900">הגדרת מפתח API</h3>
              <p className="text-slate-600 text-sm">
                כדי להשתמש באפליקציה ללא מגבלות, יש להזין מפתח API של Gemini.
<br />
                המפתח נשמר בדפדפן שלך בלבד.
</p>
              
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">מפתח API</label>
                <input 
                  type="password" 
                   value={manualApiKey}
                  onChange={(e) => setManualApiKey(e.target.value)}
                  placeholder="הדבק כאן את המפתח..."
                  className="w-full p-3 rounded-xl border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-left"
                  dir="ltr"
                 />
              </div>

              <div className="flex justify-end gap-3 pt-2">
                <button 
                  onClick={() => setShowApiKeyDialog(false)}
                  className="px-4 py-2 rounded-lg text-slate-600 hover:bg-sky-50 font-medium transition-colors"
                 >
                  ביטול
                </button>
                <button 
                  onClick={saveManualApiKey}
                   className="px-4 py-2 rounded-lg bg-blue-500 hover:bg-blue-600 text-white font-medium transition-colors shadow-sm shadow-blue-500/20"
                >
                  שמור ורענן
                </button>
              </div>
              
               <div className="pt-4 border-t border-slate-100">
                <a 
                  href="https://aistudio.google.com/app/apikey" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="text-xs text-blue-600 
hover:text-blue-700 hover:underline flex items-center gap-1"
                >
                  אין לך מפתח?
צור אחד כאן <LinkIcon size={10} />
                </a>
              </div>
            </div>
          </div>
        )}
        {/* Wizard Modal */}
        {isWizardOpen && (
          <div className="fixed inset-0 bg-black/50 
flex items-center justify-center z-50 p-4 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-xl max-w-lg w-full p-6 space-y-6" dir="rtl">
              <div className="flex justify-between items-center border-b border-slate-100 pb-4">
                <h3 className="text-xl font-bold text-slate-900">
                  {wizardStep === 1 ? 'בחר סוג תוכן' : 'הגדרות נוספות'}
                 </h3>
                <button onClick={() => { setIsWizardOpen(false); setWizardStep(1); }} className="text-slate-400 hover:text-slate-600">
                  <X size={20} />
                </button>
              </div>

              {wizardStep === 1 && (
                 <div className="grid grid-cols-2 gap-3">
                  <button onClick={() => { setTranscriptionType('lesson');
setWizardStep(2); }} className={`p-4 rounded-xl border-2 text-right transition-all ${transcriptionType === 'lesson' ?
'border-blue-500 bg-blue-50' : 'border-slate-200 hover:border-blue-300 hover:bg-slate-50'}`}>
                    <div className="flex items-center gap-2 mb-1">
                      <BookOpen size={18} className={transcriptionType === 'lesson' ?
'text-blue-600' : 'text-slate-500'} />
                      <span className="font-bold text-slate-800">שיעור תורני</span>
                    </div>
                    <p className="text-xs text-slate-500">הרצאה או שיעור של דובר יחיד</p>
                  </button>
                   <button onClick={() => { setTranscriptionType('conversation'); setWizardStep(2);
}} className={`p-4 rounded-xl border-2 text-right transition-all ${transcriptionType === 'conversation' ?
'border-blue-500 bg-blue-50' : 'border-slate-200 hover:border-blue-300 hover:bg-slate-50'}`}>
                    <div className="flex items-center gap-2 mb-1">
                      <Users size={18} className={transcriptionType === 'conversation' ?
'text-blue-600' : 'text-slate-500'} />
                      <span className="font-bold text-slate-800">שיחה / ראיון</span>
                    </div>
                    <p className="text-xs text-slate-500">מספר דוברים, חלוקה לדוברים</p>
                  </button>
                   <button onClick={() => { setTranscriptionType('song'); setWizardStep(2);
}} className={`p-4 rounded-xl border-2 text-right transition-all ${transcriptionType === 'song' ?
'border-blue-500 bg-blue-50' : 'border-slate-200 hover:border-blue-300 hover:bg-slate-50'}`}>
                    <div className="flex items-center gap-2 mb-1">
                      <Music size={18} className={transcriptionType === 'song' ?
'text-blue-600' : 'text-slate-500'} />
                      <span className="font-bold text-slate-800">שיר / מוזיקה</span>
                    </div>
                    <p className="text-xs text-slate-500">תמלול מילה במילה, מבנה של שיר</p>
                  </button>
                   <button onClick={() => { setTranscriptionType('story'); setWizardStep(2);
}} className={`p-4 rounded-xl border-2 text-right transition-all ${transcriptionType === 'story' ?
'border-blue-500 bg-blue-50' : 'border-slate-200 hover:border-blue-300 hover:bg-slate-50'}`}>
                    <div className="flex items-center gap-2 mb-1">
                      <Sparkles size={18} className={transcriptionType === 'story' ?
'text-blue-600' : 'text-slate-500'} />
                      <span className="font-bold text-slate-800">סיפור ילדים</span>
                    </div>
                    <p className="text-xs text-slate-500">תמלול מדויק כולל גמגומים וקולות</p>
                  </button>
                   <button onClick={() => { setTranscriptionType('custom'); setWizardStep(2);
}} className={`col-span-2 p-4 rounded-xl border-2 text-right transition-all ${transcriptionType === 'custom' ?
'border-blue-500 bg-blue-50' : 'border-slate-200 hover:border-blue-300 hover:bg-slate-50'}`}>
                    <div className="flex items-center gap-2 mb-1">
                      <Settings size={18} className={transcriptionType === 'custom' ?
'text-blue-600' : 'text-slate-500'} />
                      <span className="font-bold text-slate-800">הוראות מותאמות אישית (שדה חופשי)</span>
                    </div>
                    <p className="text-xs text-slate-500">כתוב בעצמך איך בדיוק תרצה שהמערכת תתמלל את הקובץ</p>
                  </button>
                 </div>
              )}

              {wizardStep === 2 && (
                <div className="space-y-4">
                  {transcriptionType === 'lesson' && (
                     <>
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">שם מוסר השיעור (יופיע בכותרת)</label>
                        <input 
                           type="text" 
                          value={lessonSpeaker}
                          onChange={(e) => setLessonSpeaker(e.target.value)}
                          placeholder="לדוגמה: הרב יצחק יוסף"
                           className="w-full p-2.5 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none"
                        />
                      </div>
                      <div className="space-y-1.5">
                         <label className="text-sm font-medium text-slate-700">נושא השיעור (יופיע בכותרת)</label>
                        <input 
                          type="text" 
                           value={lessonTopic}
                          onChange={(e) => setLessonTopic(e.target.value)}
                          placeholder="לדוגמה: הלכות שבת"
                          className="w-full p-2.5 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none"
                         />
                      </div>
                    </>
                  )}

                  {transcriptionType === 
'custom' && (
                    <div className="space-y-3">
                      <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex gap-2 items-start">
                        <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />
                         <p className="text-xs text-amber-800 leading-relaxed">
                          <strong>שים לב!</strong> שימוש בשדה זה יגרום למערכת להתעלם לחלוטין מכל ההגדרות וההוראות המובנות שלנו.
התמלול יתבצע אך ורק לפי ההוראות שתכתוב כאן.
                        </p>
                      </div>
                      <div className="space-y-1.5">
                        <div className="flex justify-between items-center">
                           <label className="text-sm font-medium text-slate-700">הוראות למערכת</label>
                          <button onClick={() => setShowTipsModal(true)} className="text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1 font-medium bg-blue-50 px-2 py-1 rounded-md">
                            <Lightbulb size={12} /> טיפים ורעיונות
                           </button>
                        </div>
                        <textarea 
                          value={customPrompt}
                           onChange={(e) => setCustomPrompt(e.target.value)}
                          placeholder="כתוב כאן את ההוראות שלך למערכת... למשל: 'תמלל מילה במילה, חלק לפסקאות קצרות, התעלם משיעולים...'"
                          className="w-full p-3 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none min-h-[120px] resize-y text-sm"
                         />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1.5">
                           <label className="text-sm font-medium text-slate-700">שם הדובר (אופציונלי)</label>
                          <input 
                            type="text" 
                            value={lessonSpeaker}
                             onChange={(e) => setLessonSpeaker(e.target.value)}
                            placeholder="יופיע בכותרת"
                            className="w-full p-2.5 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-sm"
                           />
                        </div>
                        <div className="space-y-1.5">
                          <label className="text-sm font-medium text-slate-700">נושא 
(אופציונלי)</label>
                          <input 
                            type="text" 
                            value={lessonTopic}
                             onChange={(e) => setLessonTopic(e.target.value)}
                            placeholder="יופיע בכותרת"
                            className="w-full p-2.5 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-sm"
                           />
                        </div>
                      </div>
                    </div>
                  )}

                   {transcriptionType !== 'custom' && transcriptionType !== 'lesson' && (
                    <div className="space-y-4">
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium text-slate-700">שמות הדוברים (אופציונלי)</label>
                         <div className="flex gap-2">
                          {speakerNames.map((name, index) => (
                            <input
                               key={index}
                              type="text"
                              value={name}
                              onChange={(e) => {
                                 const newNames = [...speakerNames];
newNames[index] = e.target.value;
                                setSpeakerNames(newNames);
                              }}
                              placeholder={`דובר ${index + 1}`}
                              className="w-full p-2 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-sm"
                             />
                          ))}
                        </div>
                      </div>
                      <div className="space-y-1.5">
                         <label className="text-sm font-medium text-slate-700">אורך משוער במילים (אופציונלי)</label>
                        <input 
                          type="number" 
                           value={approxWordCount || ''}
                          onChange={(e) => setApproxWordCount(e.target.value)}
                          placeholder="לדוגמה: 1500"
                          className="w-full p-2.5 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none"
                         />
                      </div>
                    </div>
                  )}
                </div>
               )}

              <div className="flex justify-between pt-4 border-t border-slate-100">
                {wizardStep === 2 ?
(
                  <button 
                    onClick={() => setWizardStep(1)}
                    className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-sky-50 rounded-lg transition-colors"
                  >
                     חזור
                  </button>
                ) : (
                  <div></div>
                )}
                <div className="flex gap-2">
                   <button 
                    onClick={() => { setIsWizardOpen(false);
setWizardStep(1); }}
                    className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-sky-50 rounded-lg transition-colors"
                  >
                    ביטול
                  </button>
                   {wizardStep === 2 && (
                    <button 
                      onClick={() => {
                        handleProcess();
                        setWizardStep(1);
                       }}
                      className="px-6 py-2 text-sm font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors shadow-sm"
                    >
                      התחל עיבוד
                     </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

         {/* Tips Modal */}
        {showTipsModal && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-xl max-w-md w-full p-6 space-y-4" dir="rtl">
              <div className="flex justify-between items-center border-b border-slate-100 pb-3">
                <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                   <Lightbulb className="text-amber-500" size={20} /> טיפים להוראות מותאמות
                </h3>
                <button onClick={() => setShowTipsModal(false)} className="text-slate-400 hover:text-slate-600">
                  <X size={20} />
                </button>
               </div>
              <div className="space-y-4 text-sm text-slate-700 max-h-[60vh] overflow-y-auto pr-1">
                <p>כדי לקבל את התוצאה הטובה ביותר, כדאי להיות ספציפיים.
הנה כמה רעיונות:</p>
                <ul className="space-y-3 list-disc list-inside">
                  <li><strong>סגנון התמלול:</strong> "תמלל מילה במילה כולל גמגומים", או "נקה את הטקסט ממילות קישור מיותרות כמו 'כאילו', 'בעצם'."</li>
                  <li><strong>מבנה ופסקאות:</strong> "חלק את הטקסט לפסקאות קצרות של 3-4 משפטים", או "הוסף כותרות ביניים לפי נושאים."</li>
                   <li><strong>דוברים:</strong> "הטקסט הוא ראיון בין דוד לשלמה. ציין מי מדבר בכל פעם."</li>
                  <li><strong>אורך:</strong> "אל תקצר את הטקסט בכלל, שמור על 100% מהמילים המקוריות."</li>
                  <li><strong>שפה:</strong> "תקן שגיאות דקדוק קלות, אבל שמור על סגנון הדיבור המקורי."</li>
                </ul>
                 <div className="bg-slate-50 p-3 rounded-lg border border-slate-200 mt-4">
                  <p className="font-medium text-slate-800 mb-1">דוגמה להוראה טובה:</p>
                  <p className="text-slate-600 text-xs italic">"אתה מתמלל מקצועי. תמלל את הקטע הבא מילה במילה.
הטקסט הוא הרצאה. חלק לפסקאות קריאות. התעלם משיעולים ורעשי רקע.
אל תוסיף שום טקסט משלך."</p>
                </div>
              </div>
              <div className="pt-3 border-t border-slate-100 flex justify-end">
                <button onClick={() => setShowTipsModal(false)} className="px-4 py-2 bg-blue-100 text-blue-700 hover:bg-blue-200 rounded-lg font-medium text-sm transition-colors">
                  הבנתי, 
תודה
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      <ShareModal 
        isOpen={showShareModal} 
        onClose={() => setShowShareModal(false)} 
         items={itemsToShare} 
      />

      {/* Floating Action Bar — appears when items are selected */}
      {selectedItems.size > 0 && activeTab !== 'פח אשפה' && (
        <div className="fixed bottom-14 left-0 right-0 z-40 flex justify-center px-3 pointer-events-none" dir="rtl">
          <div className="pointer-events-auto bg-slate-800 text-white rounded-2xl shadow-2xl px-3 py-2 flex items-center gap-2 flex-wrap justify-center max-w-sm w-full border border-slate-700">
            <span className="text-xs font-bold text-slate-300">☑️ {selectedItems.size} נבחרו</span>
            <div className="w-px h-4 bg-slate-600" />
            {/* כפתור "עבד נבחרים" — פותח dialog לבחירת מצב */}
            <button
              onClick={() => {
                const ids = Array.from(selectedItems) as string[];
                setPendingQueueIds(ids);
                setShowProcessModeDialog(true);
              }}
              className="flex items-center gap-1 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 px-2.5 py-1.5 rounded-lg transition-colors"
            >
              <Play size={12} /> עבד נבחרים
            </button>
            <div className="relative">
              <button
                className="flex items-center gap-1 text-xs font-medium bg-blue-600 hover:bg-blue-500 px-2.5 py-1.5 rounded-lg transition-colors"
                onClick={() => setShowFloatingCopyMenu(v => !v)}
              >
                <Copy size={12} /> העתק ל...
              </button>
              {showFloatingCopyMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowFloatingCopyMenu(false)} />
                  <div className="absolute bottom-full mb-1 right-0 bg-white text-slate-800 rounded-xl shadow-xl border border-slate-200 py-1 min-w-[140px] z-50" dir="rtl">
                    {['ראשי', ...allFolders].filter(f => f !== activeTab).map(f => (
                      <button key={f}
                        onClick={() => { handleCopySelected(f); setShowFloatingCopyMenu(false); }}
                        className="w-full text-right px-3 py-2 text-sm hover:bg-slate-50 flex items-center gap-2"
                      >
                        <Copy size={11} className="text-slate-400" /> {f}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            <button
              onClick={() => { setItemsToShare(history.filter(i => selectedItems.has(i.id))); setShowShareModal(true); }}
              className="flex items-center gap-1 text-xs font-medium bg-slate-600 hover:bg-slate-500 px-2.5 py-1.5 rounded-lg transition-colors"
            >
              <Share2 size={12} /> שתף
            </button>
            <button
              type="button"
              onClick={() => void handleClearAll()}
              className={`flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg transition-colors ${
                showClearConfirm ? 'bg-red-500 text-white ring-2 ring-red-300' : 'bg-red-900/80 hover:bg-red-800 text-red-100'
              }`}
              title={showClearConfirm ? 'לחץ שוב לאישור מחיקה' : 'מחק את הפריטים הנבחרים'}
            >
              <Trash2 size={12} /> {showClearConfirm ? 'אשר מחיקה' : 'מחק'}
            </button>
            <button
              onClick={() => setSelectedItems(new Set())}
              className="flex items-center gap-1 text-xs text-slate-400 hover:text-white px-2 py-1.5 rounded-lg transition-colors"
            >
              <X size={12} /> בטל
            </button>
          </div>
        </div>
      )}

      {/* Dialog בחירת מצב עיבוד */}
      <ProcessModeDialog
        isOpen={showProcessModeDialog}
        title={
          pendingQueueIds.length === 1
            ? (historyRef.current.find(i => i.id === pendingQueueIds[0])?.title ?? '')
            : ''
        }
        count={pendingQueueIds.length > 1 ? pendingQueueIds.length : undefined}
        hasRawText={pendingQueueIds.some(id => {
          const item = historyRef.current.find(i => i.id === id);
          return !!(item?.originalText);
        })}
        onSelectFull={() => {
          addToQueue(pendingQueueIds, 'full', true);
          setShowProcessModeDialog(false);
          setPendingQueueIds([]);
          setSelectedItems(new Set());
        }}
        onSelectFormatOnly={() => {
          addToQueue(pendingQueueIds, 'format-only', false);
          setShowProcessModeDialog(false);
          setPendingQueueIds([]);
          setSelectedItems(new Set());
        }}
        onCancel={() => {
          setShowProcessModeDialog(false);
          setPendingQueueIds([]);
        }}
      />

      <DebugLogModal
        isOpen={showDebugModal}
        onClose={() => setShowDebugModal(false)}
      />
      <ErrorOverlay
        entry={latestRuntimeError}
        isVisible={showRuntimeErrorOverlay}
        onClose={() => setShowRuntimeErrorOverlay(false)}
        onOpenLog={() => {
          setShowRuntimeErrorOverlay(false);
          setShowDebugModal(true);
        }}
      />
    </div>
  );
}

type HistoryCardProps = {
  item: TranscriptionItem;
  onDelete: () => void;
  onRestore: () => void;
  onToggle: () => void;
  onRetry: () => void;
  onContinue: () => void;
  onRestart: () => void;
  onReprocessText: () => void;
  onEdit: (text: string) => void;
  onEditTitle: (title: string) => void;
  onUpdateSpeakerNames: (names: string[]) => void;
  onUpdateCustomPrompt: (prompt: string) => void;
  onUpdateLessonSpeaker: (speaker: string) => void;
  onUpdateLessonTopic: (topic: string) => void;
  onUpdateTranscriptionType: (type: 'lesson' | 'conversation' | 'song' | 'story' | 'custom') => void;
  onFileUpload: (file: File) => void;
  onAbort: () => void;
  onShare: () => void;
  formatTime: (s: number) => string;
  draggable?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDragEnd?: () => void;
  isDragging?: boolean;
  isSelected?: boolean;
  onToggleSelect?: () => void;
  activeMenuId: string | null;
  setActiveMenuId: (id: string | null) => void;
  allFolders?: string[];
  onCopyToFolder?: (targetFolder: string) => void;
};

function historyCardPropsAreEqual(prev: Readonly<HistoryCardProps>, next: Readonly<HistoryCardProps>): boolean {
  if (prev.item !== next.item) return false;
  if (prev.isDragging !== next.isDragging) return false;
  if (prev.isSelected !== next.isSelected) return false;
  if (prev.draggable !== next.draggable) return false;
  if (prev.activeMenuId !== next.activeMenuId) return false;
  const pa = prev.allFolders ?? [];
  const na = next.allFolders ?? [];
  if (pa.length !== na.length) return false;
  for (let i = 0; i < pa.length; i++) {
    if (pa[i] !== na[i]) return false;
  }
  return true;
}

const HistoryCardInner: React.FC<HistoryCardProps> = ({ item, onDelete, onRestore, onToggle, onRetry, onContinue, onRestart, onReprocessText, onEdit, onEditTitle, onUpdateSpeakerNames, onUpdateCustomPrompt, onUpdateLessonSpeaker, onUpdateLessonTopic, onUpdateTranscriptionType, onFileUpload, onAbort, onShare, formatTime, draggable, onDragStart, onDragOver, onDragEnd, isDragging, isSelected, onToggleSelect, activeMenuId, setActiveMenuId, allFolders = [], onCopyToFolder }) => {
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isSplitView, setIsSplitView] = useState(false);
  const [copiedOriginal, setCopiedOriginal] = useState(false);
  const [copiedResult, setCopiedResult] = useState(false);
  const [highlightText, setHighlightText] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const rawTextRef = useRef<HTMLDivElement>(null);

  const handleResultMouseUp = () => {
    const selection = window.getSelection();
    const selected = selection?.toString().trim() || "";
    if (selected.length >= 2) {
      setHighlightText(selected);
      if (!isSplitView) setIsSplitView(true);
      setTimeout(() => {
        const mark = rawTextRef.current?.querySelector('mark');
        if (mark) mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 100);
    } else if (selected.length === 0) {
      setHighlightText("");
    }
  };
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const handleCopy = async (text: string, type: 'original' | 'result') => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("הטקסט הועתק בהצלחה");
      if (type === 'original') {
        setCopiedOriginal(true);
        setTimeout(() => setCopiedOriginal(false), 2000);
      } else {
        setCopiedResult(true);
        setTimeout(() => setCopiedResult(false), 2000);
      }
    } catch (err) {
      console.error('Failed to copy text:', err);
    }
  };

  const handleTextareaSelect = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const target = e.target as HTMLTextAreaElement;
    const start = target.selectionStart;
    const end = target.selectionEnd;
    const text = target.value;
    if (start !== end) {
      setHighlightText(text.substring(start, end).trim());
    } else {
      // Find word at cursor
      let left = start - 1;
      while (left >= 0 && /\S/.test(text[left])) {
        left--;
      }
      let right = start;
      while (right < text.length && /\S/.test(text[right])) {
        right++;
      }
      const word = text.substring(left + 1, right).trim();
      if (word.length > 1 && !/^[.,!?;:()\[\]{}-]+$/.test(word)) {
         const cleanWord = word.replace(/^[.,!?;:()\[\]{}-]+|[.,!?;:()\[\]{}-]+$/g, '');
         setHighlightText(cleanWord);
      } else {
         setHighlightText("");
      }
    }
  };
  const renderHighlightedText = (text: string, highlight: string) => {
    if (!highlight || highlight.length < 2) return text;
    try {
      const escapedHighlight = highlight.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const parts = text.split(new RegExp(`(${escapedHighlight})`, 'gi'));
      return (
        <>
          {parts.map((part, i) => 
            part.toLowerCase() === highlight.toLowerCase() ? (
              <mark key={i} className="bg-yellow-300 text-slate-900 rounded-sm px-0.5">{part}</mark>
            ) : (
              part
            )
          )}
        </>
      );
    } catch (e) {
      return text;
    }
  };
  useEffect(() => {
    if (item.rawFile && (item.rawFile.type?.startsWith('audio/') || item.rawFile.type?.startsWith('video/'))) {
      const url = URL.createObjectURL(item.rawFile);
      setMediaUrl(url);
      return () => URL.revokeObjectURL(url);
    }
  }, [item.rawFile]);
  const isAudio = !!item.rawFile?.type?.startsWith('audio/') || (!item.rawFile && !!item.title?.match(/\.(mp3|wav|ogg|m4a|aac)$/i));
  const isVideo = !!item.rawFile?.type?.startsWith('video/') || (!item.rawFile && !!item.title?.match(/\.(mp4|webm|avi|mov|mkv)$/i));
  const hasOriginalText = !!(item.originalText || (item.inputType === 'text' && item.rawContent));
  const originalText = item.originalText ||
  (item.inputType === 'text' ? item.rawContent : '');

  const isMissingFile = item.inputType === 'file' && (!item.rawFile || !item.rawFile.name);
  /** בזמן עיבוד — ביטול אנימציית גובה/layout כדי להפחית עומס על הדפדפן */
  const isProcessingCard = item.status === 'processing';
  const getInputTypeBadge = () => {
    if (item.inputType === 'text') {
      return <span className="text-[10px] px-2 py-0.5 rounded-full bg-purple-100 text-purple-800 font-medium whitespace-nowrap">טקסט מודבק</span>;
    }
    if (item.inputType === 'file') {
      if (isAudio) {
        return <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-medium whitespace-nowrap">קובץ שמע</span>;
      }
      if (isVideo) {
        return <span className="text-[10px] px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-medium whitespace-nowrap">קובץ וידאו</span>;
      }
      return <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 font-medium whitespace-nowrap">קובץ טקסט</span>;
    }
    return null;
  };

  const getTranscriptionTypeBadge = () => {
    if (!item.transcriptionType) return null;
    if (item.transcriptionType === 'lesson') {
      return <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-50 text-slate-600 font-medium whitespace-nowrap flex items-center gap-1"><BookOpen size={10} /> שיעור</span>;
    }
    if (item.transcriptionType === 'conversation') {
      return <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-50 text-slate-600 font-medium whitespace-nowrap flex items-center gap-1"><Users size={10} /> שיחה</span>;
    }
    if (item.transcriptionType === 'song') {
      return <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-50 text-slate-600 font-medium whitespace-nowrap flex items-center gap-1"><Music size={10} /> שיר</span>;
    }
    if (item.transcriptionType === 'story') {
      return <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-50 text-slate-600 font-medium whitespace-nowrap flex items-center gap-1"><Sparkles size={10} /> סיפור</span>;
    }
    if (item.transcriptionType === 'custom') {
      return <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-50 text-slate-600 font-medium whitespace-nowrap flex items-center gap-1"><Settings size={10} /> מותאם אישית</span>;
    }
    return null;
  };

  return (
    <div 
      className={`history-card bg-white rounded-2xl shadow-sm border border-slate-200 transition-all ${isDragging ? 'opacity-50 scale-[0.98] shadow-md border-blue-300' : ''}`}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
    >
      {/* Card Header (Always visible) */}
      <div
        className={`cursor-pointer hover:bg-slate-50 transition-colors ${item.isExpanded ? 'border-b border-slate-100' : ''}`}
        onClick={onToggle}
        dir="rtl"
      >
        <div className="p-1 md:p-2 flex flex-row items-center justify-between gap-1 md:gap-3">
        <div className="flex items-center gap-1.5 md:gap-2 w-full md:w-auto justify-between md:justify-start">
          <div className="flex gap-1 md:gap-1.5 items-center">
            {onToggleSelect && (
              <input 
                 type="checkbox" 
                checked={isSelected} 
                onChange={(e) => { e.stopPropagation(); onToggleSelect();
}}
                className="w-3.5 h-3.5 md:w-4 md:h-4 text-blue-600 bg-sky-50 border-slate-300 rounded focus:ring-blue-500 cursor-pointer"
                onClick={(e) => e.stopPropagation()}
              />
            )}
            {draggable && (
              <div 
                 className="p-0.5 md:p-1 text-sky-300 hover:text-slate-500 cursor-grab active:cursor-grabbing"
                onClick={(e) => e.stopPropagation()}
                title="גרור לשינוי סדר"
              >
                <GripVertical size={16} className="md:w-[18px] md:h-[18px]" />
               </div>
            )}
            
            <div className="relative">
              <button 
                onClick={(e) => {
                  e.stopPropagation();
setActiveMenuId(activeMenuId === item.id ? null : item.id);
                }}
                className="p-1 md:p-1.5 text-slate-400 hover:text-slate-700 hover:bg-sky-50 rounded-md md:rounded-lg transition-colors"
                title="פעולות נוספות"
              >
                <MoreVertical size={16} className="md:w-[18px] md:h-[18px]" />
              </button>
               
              {activeMenuId === item.id && (
                <>
                  <div className="fixed inset-0 z-10" onClick={(e) => { e.stopPropagation(); setActiveMenuId(null); }} />
                  <div className="absolute top-full right-0 mt-1 w-48 bg-white rounded-xl shadow-lg border border-slate-200 
py-1 z-20" dir="rtl">
                    {item.status === 'completed' && (
                      <button 
                        onClick={(e) => { e.stopPropagation(); setActiveMenuId(null); onShare(); }}
                         className="w-full text-right px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 flex items-center gap-2 transition-colors"
                      >
                        <Share2 size={14} /> שתף / ייצא
                      </button>
                     )}
                    {onCopyToFolder && allFolders.filter(f => f !== item.folder).length > 0 && (
                      <div className="border-t border-slate-100 mt-1 pt-1">
                        <p className="px-4 py-1 text-[10px] text-slate-400 font-medium">העתק לתיקייה:</p>
                        {allFolders.filter(f => f !== item.folder).map(f => (
                          <button
                            key={f}
                            onClick={(e) => { e.stopPropagation(); setActiveMenuId(null); onCopyToFolder(f); }}
                            className="w-full text-right px-4 py-1.5 text-sm text-slate-600 hover:bg-slate-50 flex items-center gap-2 transition-colors"
                          >
                            <Copy size={12} /> {f}
                          </button>
                        ))}
                      </div>
                    )}
                    {item.folder === 'פח אשפה' ?
(
                      <button 
                        onClick={(e) => { e.stopPropagation(); setActiveMenuId(null); onRestore(); }}
                        className="w-full text-right px-4 py-2 text-sm text-blue-600 hover:bg-blue-50 flex items-center gap-2 transition-colors"
                       >
                        <Undo2 size={14} /> שחזר פריט
                      </button>
                    ) : null}
                     <button 
                      onClick={(e) => { 
                        e.stopPropagation();
setActiveMenuId(null);
                        if (item.folder === 'פח אשפה') {
                          if (showDeleteConfirm) {
                            onDelete();
} else {
                            setShowDeleteConfirm(true);
setTimeout(() => setShowDeleteConfirm(false), 3000);
                          }
                        } else {
                          onDelete();
}
                      }}
                      className="w-full text-right px-4 py-2 text-sm text-red-600 hover:bg-red-50 flex items-center gap-2 transition-colors"
                    >
                      <Trash2 size={14} /> {showDeleteConfirm 
? "לחץ שוב למחיקה סופית" : item.folder === 'פח אשפה' ?
"מחק לצמיתות" : "העבר לפח אשפה"}
                    </button>
                  </div>
                </>
              )}
            </div>

            <button className="p-1 md:p-1.5 
text-slate-400 hover:text-slate-700 hover:bg-sky-50 rounded-md md:rounded-lg transition-colors">
              {item.isExpanded ?
<ChevronUp size={16} className="md:w-[18px] md:h-[18px]" /> : <ChevronDown size={16} className="md:w-[18px] md:h-[18px]" />}
            </button>
          </div>
          <div className="flex flex-col items-end" dir="rtl">
            <input 
              type="text"
              value={item.title}
               onChange={(e) => onEditTitle(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              className="text-[10px] md:text-sm font-bold text-slate-800 bg-transparent border border-transparent hover:border-slate-200 focus:border-blue-500 focus:bg-white focus:ring-2 focus:ring-blue-200 rounded px-1 md:px-1.5 py-0.5 outline-none text-right truncate w-full max-w-[100px] sm:max-w-[150px] md:max-w-[250px] transition-all"
              title="לחץ לעריכת כותרת"
            />
            <div className="hidden md:flex items-center gap-0.5 md:gap-1.5 px-1 md:px-1.5 mt-0.5">
              {getInputTypeBadge()}
              {getTranscriptionTypeBadge()}
              <span className="text-[7px] md:text-[10px] text-slate-500">{new Date(item.date).toLocaleString('he-IL')}</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-0.5 md:gap-2 flex-wrap justify-end shrink-0" dir="rtl">
           {/* Hidden file input for re-uploading */}
          <input 
            type="file" 
            ref={fileInputRef} 
            className="hidden" 
            accept="audio/*,video/*,.txt,.csv,.md,.docx"
            onChange={(e) => {
               if (e.target.files && e.target.files.length > 0) {
                onFileUpload(e.target.files[0]);
}
            }}
          />

          {item.status === 'idle' && (
            <div className="flex items-center gap-1 md:gap-1.5">
              <div className="flex items-center gap-0.5 md:gap-1 text-slate-600 bg-sky-50 px-1 md:px-1.5 py-0.5 rounded md:rounded-md">
                 <span className="text-[8px] md:text-[10px] font-medium">ממתין</span>
              </div>
              {isMissingFile ?
(
                <div className="flex items-center gap-1 md:gap-1.5">
                  <button 
                    onClick={(e) => { e.stopPropagation(); fileInputRef.current?.click(); }}
                    className="text-[8px] md:text-[10px] font-medium text-white bg-blue-500 hover:bg-blue-600 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 
shadow-sm"
                    title="העלה קובץ מחדש"
                  >
                    <Upload size={10} className="md:w-3 md:h-3" /><span className="hidden md:inline"> העלה קובץ</span>
                  </button>
                   {item.originalText && (
                    <button 
                      onClick={(e) => { e.stopPropagation(); onReprocessText(); }}
                      className="text-[8px] md:text-[10px] font-medium text-blue-700 bg-blue-100 hover:bg-blue-200 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                       title="עבד מחדש את הטקסט הקיים (מהיר יותר)"
                    >
                      <RefreshCw size={10} className="md:w-3 md:h-3" /> עבד טקסט מחדש
                    </button>
                   )}
                </div>
              ) : (
                <button 
                  onClick={(e) => { e.stopPropagation();
onRetry(); }}
                  className="text-[8px] md:text-[10px] font-medium text-white bg-blue-500 hover:bg-blue-600 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                >
                  <Play size={10} className="md:w-3 md:h-3" /> התחל
                </button>
               )}
            </div>
          )}
          {item.status === 'error' && (
            <div className="flex items-center gap-1 md:gap-1.5">
              <div className="flex items-center gap-0.5 md:gap-1 text-red-600 bg-red-50 px-1 md:px-1.5 py-0.5 rounded md:rounded-md">
                <span className="text-[8px] md:text-[10px] 
font-medium">שגיאה</span>
              </div>
              {isMissingFile ? (
                <div className="flex items-center gap-1 md:gap-1.5">
                  <button 
                    onClick={(e) => { e.stopPropagation(); fileInputRef.current?.click(); }}
                     className="text-[8px] md:text-[10px] font-medium text-white bg-blue-500 hover:bg-blue-600 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                    title="העלה קובץ מחדש"
                  >
                    <Upload size={10} className="md:w-3 md:h-3" /><span className="hidden md:inline"> העלה קובץ</span>
                   </button>
                  {item.originalText && (
                    <button 
                      onClick={(e) => { e.stopPropagation();
onReprocessText(); }}
                      className="text-[8px] md:text-[10px] font-medium text-blue-700 bg-blue-100 hover:bg-blue-200 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                      title="עבד מחדש את הטקסט הקיים (מהיר יותר)"
                    >
                       <RefreshCw size={10} className="md:w-3 md:h-3" /> עבד טקסט מחדש
                    </button>
                  )}
                </div>
              ) : (
                 <>
                  {item.resultText && (
                    <button 
                      onClick={(e) => { e.stopPropagation(); onContinue(); }}
                      className="text-[8px] md:text-[10px] font-medium text-white bg-blue-500 hover:bg-blue-600 px-1 md:px-1.5 
py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                      title="המשך תמלול מהנקודה שהופסקה"
                    >
                      <Play size={10} className="md:w-3 md:h-3" /> המשך תמלול
                     </button>
                  )}
                  <button 
                    onClick={(e) => { e.stopPropagation();
onRetry(); }}
                    className="text-[8px] md:text-[10px] font-medium text-white bg-red-500 hover:bg-red-600 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                    title={item.inputType === 'file' && !isAudio && !isVideo ?
"נסה שוב לעבד את המקטעים החסרים" : "נסה שוב"}
                  >
                    <RefreshCw size={10} className="md:w-3 md:h-3" /> {item.inputType === 'file' && !isAudio && !isVideo ?
"השלם מקטעים" : "נסה שוב"}
                  </button>
                  <button 
                    onClick={(e) => { e.stopPropagation();
onRestart(); }}
                    className="text-[8px] md:text-[10px] font-medium text-slate-600 bg-sky-50 hover:bg-slate-100 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                    title="התחל מחדש מההתחלה (כולל חילוץ טקסט)"
                  >
                    <RefreshCw size={10} className="md:w-3 md:h-3" /> התחל מחדש
                  </button>
                  {item.originalText && (
                    <button 
                      onClick={(e) => { e.stopPropagation(); onReprocessText(); }}
                       className="text-[8px] md:text-[10px] font-medium text-blue-700 bg-blue-100 hover:bg-blue-200 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                      title="עבד מחדש את הטקסט הקיים (מהיר יותר)"
                    >
                      <RefreshCw size={10} className="md:w-3 md:h-3" /> עבד טקסט מחדש
                    </button>
                  )}
                </>
              )}
            </div>
          )}
          
          {item.status === 'completed' && (
            isMissingFile ?
(
              <div className="flex items-center gap-1 md:gap-1.5">
                <button 
                  onClick={(e) => { e.stopPropagation(); fileInputRef.current?.click(); }}
                  className="text-[8px] md:text-[10px] font-medium text-white bg-blue-500 hover:bg-blue-600 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                   title="העלה קובץ מחדש"
                >
                  <Upload size={10} className="md:w-3 md:h-3" /><span className="hidden md:inline"> העלה קובץ</span>
                </button>
                {item.originalText && (
                   <button 
                    onClick={(e) => { e.stopPropagation(); onReprocessText(); }}
                    className="text-[8px] md:text-[10px] font-medium text-blue-700 bg-blue-100 hover:bg-blue-200 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                    title="עבד מחדש את הטקסט הקיים (מהיר יותר)"
                   >
                    <RefreshCw size={10} className="md:w-3 md:h-3" /> עבד טקסט מחדש
                  </button>
                )}
              </div>
            ) : (
               <div className="flex items-center gap-1 md:gap-1.5">
                <button 
                  onClick={(e) => { e.stopPropagation();
onContinue(); }}
                  className="text-[8px] md:text-[10px] font-medium text-white bg-blue-500 hover:bg-blue-600 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                  title="המשך תמלול מהנקודה שהופסקה"
                >
                  <Play size={10} className="md:w-3 md:h-3" /> המשך תמלול
                 </button>
                <button 
                  onClick={(e) => { e.stopPropagation();
onRestart(); }}
                  className="text-[8px] md:text-[10px] font-medium text-slate-600 bg-sky-50 hover:bg-slate-100 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                  title="תמלל שוב מההתחלה (כולל חילוץ טקסט)"
                >
                  <RefreshCw size={10} className="md:w-3 md:h-3" /> תמלל מהקובץ
                 </button>
                {item.originalText && (
                  <button 
                    onClick={(e) => { e.stopPropagation(); onReprocessText(); }}
                    className="text-[8px] md:text-[10px] font-medium text-blue-700 
bg-blue-100 hover:bg-blue-200 px-1 md:px-1.5 py-0.5 rounded md:rounded-md transition-colors flex items-center gap-0.5 md:gap-1 shadow-sm"
                    title="עבד מחדש את הטקסט הקיים (מהיר יותר)"
                  >
                    <RefreshCw size={10} className="md:w-3 md:h-3" /> עבד טקסט מחדש
                   </button>
                )}
              </div>
            )
          )}
          
          {(item.status === 'processing' ||
item.elapsedTime > 0) && (
            <div className="bg-blue-50 px-1 md:px-1.5 py-0.5 rounded md:rounded-md border border-blue-100 text-center flex items-center gap-0.5 md:gap-1">
              <Clock size={10} className="md:w-3 md:h-3 text-blue-500" />
              <span className="text-[8px] md:text-[10px] font-bold text-blue-800">{formatTime(item.elapsedTime)}</span>
            </div>
          )}
          
          {item.originalWordCount !== null && (
            <div className="bg-sky-50 px-1 md:px-1.5 py-0.5 rounded md:rounded-md border border-slate-200 text-center flex items-center gap-0.5 md:gap-1">
              <span className="text-[7px] md:text-[9px] text-slate-500 font-medium uppercase tracking-wider">מקור:</span>
              <span className="text-[8px] md:text-[10px] font-bold text-slate-800">{item.originalWordCount.toLocaleString()}</span>
            </div>
          )}
           <div className={`px-1 md:px-1.5 py-0.5 rounded md:rounded-md border text-center flex items-center gap-0.5 md:gap-1 ${
            item.originalWordCount !== null && item.resultWordCount < item.originalWordCount * 0.87 
              ?
'bg-red-50 border-red-200' 
              : 'bg-blue-50 border-blue-100'
          }`}>
            <span className={`text-[7px] md:text-[9px] font-medium uppercase tracking-wider ${
              item.originalWordCount !== null && item.resultWordCount < item.originalWordCount * 0.87 
                ?
'text-red-600' 
                : 'text-blue-600'
            }`}>תוצאה:</span>
            <span className={`text-[8px] md:text-[10px] font-bold ${
              item.originalWordCount !== null && item.resultWordCount < item.originalWordCount * 0.87 
                ?
'text-red-800' 
                : 'text-blue-800'
            }`}>{item.resultWordCount.toLocaleString()}</span>
          </div>
        </div>
        </div>
        {item.status === 'processing' && (
          <div className="px-2 pb-2 flex flex-col gap-1.5" dir="rtl">
            {(() => {
              const seg = parseSegmentProgress(item.statusMsg);
              const pct = seg ? Math.round((seg.current / seg.total) * 100) : null;
              return seg ? (
                <div className="w-full">
                  <div className="flex justify-between items-center mb-0.5">
                    <span className="text-[8px] md:text-[10px] text-blue-700 font-medium">מקטע {seg.current} מתוך {seg.total}</span>
                    <span className="text-[8px] md:text-[10px] text-blue-500 font-bold">{pct}%</span>
                  </div>
                  <div className="w-full bg-blue-100 rounded-full h-1.5">
                    <div className="bg-blue-500 h-1.5 rounded-full transition-all duration-500" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              ) : null;
            })()}
            <div className="flex w-full min-w-0 items-center gap-1 md:gap-1.5">
              {item.inputType === 'file' ? (
                <ExtractionProgress
                  variant="inline"
                  itemId={item.id}
                  seedWordCount={item.rawWordCount ?? item.originalWordCount ?? 0}
                />
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden rounded md:rounded-md bg-blue-50 px-1 py-0.5 text-blue-600 md:px-1.5 md:gap-1">
                  <Loader2 size={10} className="shrink-0 animate-spin md:h-3 md:w-3" />
                  <span className="truncate text-[8px] font-medium md:text-[10px]">{item.statusMsg || 'מעבד...'}</span>
                </div>
              )}
              <button
                onClick={(e) => { e.stopPropagation(); onAbort(); }}
                className="shrink-0 rounded border border-red-100 bg-red-50 px-1 py-0.5 text-[8px] font-medium text-red-600 transition-colors hover:bg-red-100 md:px-1.5 md:text-[10px]"
                title="עצור עיבוד"
              >עצור עיבוד</button>
            </div>
          </div>
        )}
      </div>

      {/* Full-width Progress Bar */}
      {item.status === 'processing' && (
        <div className="w-full h-1.5 bg-sky-50 overflow-hidden relative">
          {item.totalChunks && item.processedChunks 
? (
            <div 
              className="h-full bg-blue-500 transition-all duration-500" 
              style={{ width: `${(item.processedChunks.filter(Boolean).length / item.totalChunks) * 100}%` }}
            />
          ) : item.originalWordCount && item.resultWordCount > 0 ? (
            <div 
               className="h-full bg-blue-500 transition-all duration-500" 
              style={{ width: `${Math.min(100, (item.resultWordCount / item.originalWordCount) * 100)}%` }}
            />
          ) : (
            <div className="h-full bg-blue-500/50 w-1/3 animate-[pulse_2s_ease-in-out_infinite] rounded-full absolute" style={{ animation: 'slide 2s infinite linear' }} />
          )}
           <style>{`
            @keyframes slide {
              0% { left: -33%;
}
              100% { left: 100%;
}
            }
          `}</style>
        </div>
      )}

      {/* Card Body (Expanded) */}
      <AnimatePresence>
        {item.isExpanded && (
          <motion.div 
            layout={isProcessingCard ? false : undefined}
            initial={isProcessingCard ? false : { height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={
              isProcessingCard
                ? { height: 0, opacity: 0, transition: { duration: 0 } }
                : { height: 0, opacity: 0 }
            }
            transition={
              isProcessingCard
                ? { duration: 0, ease: 'linear' }
                : { duration: 0.3, ease: 'easeInOut' }
            }
            className="overflow-hidden"
          >
            <div className="p-2 md:p-4 bg-slate-50/50 space-y-2 md:space-y-4">
              {item.error && (
                 <div className="mb-2 md:mb-4 p-2 md:p-4 bg-red-50 text-red-700 rounded-lg md:rounded-xl border border-red-100 text-xs md:text-sm" dir="rtl">
                  {item.error}
                </div>
              )}

          {/* Transcription Type & Speaker Names Input (Only show if not processing) */}
            {item.status !== 'processing' && (
            <div className="bg-white p-1 md:p-4 rounded-lg md:rounded-xl border border-slate-200 shadow-sm space-y-1 md:space-y-4" dir="rtl">
              <div>
                <label className="block text-[9px] md:text-sm font-medium text-slate-400 mb-0.5 md:mb-2">סוג תמלול</label>
                <div className="flex overflow-x-auto md:flex-wrap gap-1 md:gap-2 pb-0.5 md:pb-0 hide-scrollbar">
                    <button
                    onClick={() => onUpdateTranscriptionType('lesson')}
                    className={`px-2 py-0.5 md:px-3 md:py-1.5 rounded-md md:rounded-lg text-[10px] md:text-sm font-medium transition-colors flex items-center gap-1 shrink-0 ${(!item.transcriptionType ||
item.transcriptionType === 'lesson') ? 'bg-blue-100 text-blue-800 border border-blue-200' : 'bg-slate-50 text-slate-600 border border-slate-200 hover:bg-sky-50'}`}
                  >
                    <BookOpen size={11} className="md:w-[14px] md:h-[14px]" /> שיעור תורני
                  </button>
                  <button
                     onClick={() => onUpdateTranscriptionType('conversation')}
                    className={`px-2 py-0.5 md:px-3 md:py-1.5 rounded-md md:rounded-lg text-[10px] md:text-sm font-medium transition-colors flex items-center gap-1 shrink-0 ${item.transcriptionType === 'conversation' ?
'bg-blue-100 text-blue-800 border border-blue-200' : 'bg-slate-50 text-slate-600 border border-slate-200 hover:bg-sky-50'}`}
                  >
                    <Users size={11} className="md:w-[14px] md:h-[14px]" /> שיחה / ראיון
                  </button>
                  <button
                     onClick={() => onUpdateTranscriptionType('song')}
                    className={`px-2 py-0.5 md:px-3 md:py-1.5 rounded-md md:rounded-lg text-[10px] md:text-sm font-medium transition-colors flex items-center gap-1 shrink-0 ${item.transcriptionType === 'song' ?
'bg-blue-100 text-blue-800 border border-blue-200' : 'bg-slate-50 text-slate-600 border border-slate-200 hover:bg-sky-50'}`}
                  >
                    <Music size={11} className="md:w-[14px] md:h-[14px]" /> שיר / מוזיקה
                  </button>
                  <button
                     onClick={() => onUpdateTranscriptionType('story')}
                    className={`px-2 py-0.5 md:px-3 md:py-1.5 rounded-md md:rounded-lg text-[10px] md:text-sm font-medium transition-colors flex items-center gap-1 shrink-0 ${item.transcriptionType === 'story' ?
'bg-blue-100 text-blue-800 border border-blue-200' : 'bg-slate-50 text-slate-600 border border-slate-200 hover:bg-sky-50'}`}
                  >
                    <Sparkles size={11} className="md:w-[14px] md:h-[14px]" /> סיפור ילדים
                  </button>
                  <button
                     onClick={() => onUpdateTranscriptionType('custom')}
                    className={`px-2 py-0.5 md:px-3 md:py-1.5 rounded-md md:rounded-lg text-[10px] md:text-sm font-medium transition-colors flex items-center gap-1 shrink-0 ${item.transcriptionType === 'custom' ?
'bg-blue-100 text-blue-800 border border-blue-200' : 'bg-slate-50 text-slate-600 border border-slate-200 hover:bg-sky-50'}`}
                  >
                    <Settings size={11} className="md:w-[14px] md:h-[14px]" /> מותאם אישית
                  </button>
                </div>
              </div>
               
              {item.transcriptionType === 'custom' && (
                <div className="space-y-3">
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex gap-2 items-start">
                    <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />
                     <p className="text-xs text-amber-800 leading-relaxed">
                      <strong>שים לב!</strong> שימוש בשדה זה יגרום למערכת להתעלם לחלוטין מכל ההגדרות וההוראות המובנות שלנו. התמלול יתבצע אך ורק לפי ההוראות שתכתוב כאן.
                    </p>
                   </div>
                  <div className="space-y-1.5">
                    <label className="block text-[10px] md:text-sm font-medium text-slate-700 mb-1 md:mb-2">הוראות למערכת</label>
                    <textarea 
                      value={item.customPrompt ||
''}
                      onChange={(e) => onUpdateCustomPrompt(e.target.value)}
                      placeholder="כתוב כאן את ההוראות שלך למערכת... למשל: 'תמלל מילה במילה, חלק לפסקאות קצרות, התעלם משיעולים...'"
                      className="w-full p-3 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none min-h-[120px] resize-y text-sm"
                      />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <label className="text-sm font-medium text-slate-700">שם הדובר 
(אופציונלי)</label>
                      <input 
                        type="text" 
                        value={item.lessonSpeaker ||
''}
                        onChange={(e) => onUpdateLessonSpeaker(e.target.value)}
                        placeholder="יופיע בכותרת"
                        className="w-full p-2.5 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-sm"
                       />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-sm font-medium text-slate-700">נושא (אופציונלי)</label>
                      <input 
                         type="text" 
                        value={item.lessonTopic ||
''}
                        onChange={(e) => onUpdateLessonTopic(e.target.value)}
                        placeholder="יופיע בכותרת"
                        className="w-full p-2.5 rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-sm"
                       />
                    </div>
                  </div>
                </div>
              )}

              {item.transcriptionType === 'lesson' && (
                 <div className="grid grid-cols-2 gap-1.5 md:gap-3">
                  <div className="space-y-0.5 md:space-y-1.5">
                    <label className="text-[9px] md:text-sm font-medium text-slate-500">שם מוסר השיעור</label>
                    <input
                      type="text"
                      value={item.lessonSpeaker || ''}
                      onChange={(e) => onUpdateLessonSpeaker(e.target.value)}
                      placeholder="לדוגמה: הרב יצחק יוסף"
                      className="w-full p-1.5 md:p-2.5 rounded-md md:rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-xs md:text-sm"
                    />
                  </div>
                  <div className="space-y-0.5 md:space-y-1.5">
                    <label className="text-[9px] md:text-sm font-medium text-slate-500">נושא השיעור</label>
                    <input
                      type="text"
                      value={item.lessonTopic || ''}
                      onChange={(e) => onUpdateLessonTopic(e.target.value)}
                      placeholder="לדוגמה: הלכות שבת"
                      className="w-full p-1.5 md:p-2.5 rounded-md md:rounded-lg border border-slate-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-xs md:text-sm"
                    />
                   </div>
                </div>
              )}

              {item.transcriptionType !== 'custom' && item.transcriptionType !== 'lesson' && (
                <div>
                   <label className="block text-[10px] md:text-sm font-medium text-slate-700 mb-1 md:mb-2">שמות הדוברים (אופציונלי)</label>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 md:gap-3">
                    {[0, 1, 2].map((index) => (
                      <input
                         key={index}
                        type="text"
                        value={item.speakerNames?.[index] || ''}
                        onChange={(e) => {
                           const newNames = [...(item.speakerNames || ['', '', ''])];
                          newNames[index] = e.target.value;
                          onUpdateSpeakerNames(newNames);
}}
                        placeholder={`דובר ${index + 1}`}
                        className="w-full p-1.5 md:p-2.5 text-xs md:text-sm rounded md:rounded-lg border border-slate-200 bg-slate-50 focus:bg-white focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all text-slate-800 placeholder:text-slate-400"
                      />
                     ))}
                  </div>
                </div>
              )}
              <p className="text-[9px] md:text-xs text-slate-500 mt-1 md:mt-2">עדכן את הסוג וההגדרות ולחץ על "התחל מחדש" או "התחל" כדי להשתמש בהם.</p>
             </div>
          )}

          {/* Media Player */}
          {mediaUrl && (
            <div className="bg-white p-2 md:p-4 rounded-lg md:rounded-xl border border-slate-200 shadow-sm" dir="rtl">
              <div className="flex items-center gap-1.5 md:gap-2 mb-2 md:mb-3 text-slate-700 font-bold text-xs md:text-base">
                {isAudio ? <Music size={14} 
className="md:w-[18px] md:h-[18px] text-blue-500" /> : <Video size={14} className="md:w-[18px] md:h-[18px] text-blue-500" />}
                <span>נגן מדיה: {item.title}</span>
              </div>
              {isAudio ?
(
                <audio src={mediaUrl} controls className="w-full h-8 md:h-10" />
              ) : (
                <video src={mediaUrl} controls className="w-full max-h-[300px] md:max-h-[400px] rounded-lg bg-black" />
              )}
            </div>
          )}
           
          <div className="flex items-center justify-between gap-2 md:gap-4" dir="rtl">
            <div className="flex items-center gap-1.5 md:gap-2">
              {hasOriginalText && (
                <button
                  onClick={() => setIsSplitView(!isSplitView)}
                   className={`flex items-center gap-1 md:gap-2 px-2 md:px-3 py-1 md:py-1.5 text-xs md:text-sm font-medium rounded md:rounded-lg border transition-colors shadow-sm ${
                    isSplitView 
                      ? 'bg-blue-100 text-blue-800 border-blue-200' 
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-sky-50'
                   }`}
                >
                  <Columns size={12} className="md:w-4 md:h-4" />
                  {isSplitView ?
"תצוגה רגילה" : "תצוגה חצויה"}
                </button>
              )}

              {item.resultText && item.status !== 'processing' && !isMissingFile && (
                <button
                  onClick={(e) => { e.stopPropagation(); onContinue(); }}
                   className="flex items-center gap-1 md:gap-2 px-2 md:px-3 py-1 md:py-1.5 text-xs md:text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded md:rounded-lg shadow-sm transition-colors"
                  title="המשך את התמלול מהנקודה האחרונה"
                >
                  <Play size={12} className="md:w-4 md:h-4" />
                   המשך תמלול
                </button>
              )}
            </div>
          </div>

          <div className={`grid gap-4 ${isSplitView ?
'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`} dir="rtl">
            {/* Original Column */}
            {isSplitView && (
              <div className="lg:order-1 relative group">
                <div className="flex justify-between items-center mb-1 md:mb-2">
                  <div className="text-[10px] md:text-xs font-bold text-slate-400 text-right uppercase tracking-wider">טקסט מקורי</div>
                  {originalText && (
                    <button
                      onClick={() => handleCopy(originalText, 'original')}
                      className="text-slate-400 hover:text-blue-600 transition-colors flex items-center gap-1 text-[10px] md:text-xs font-medium"
                       title="העתק טקסט מקורי"
                    >
                      {copiedOriginal ? <Check size={12} className="md:w-3.5 md:h-3.5 text-blue-600" /> : <Copy size={12} className="md:w-3.5 md:h-3.5" />}
                      {copiedOriginal ? "הועתק" : "העתק"}
                   </button>
                  )}
                </div>
                <div
                  ref={rawTextRef}
                  className="w-full min-h-[200px] md:min-h-[300px] max-h-[400px] md:max-h-[600px] overflow-y-auto p-4 md:p-8 rounded-2xl border border-slate-200 bg-slate-50 text-slate-600 whitespace-pre-wrap leading-loose text-sm md:text-lg max-w-4xl mx-auto font-assistant"
                  dir="rtl"
                >
                  {originalText ?
renderHighlightedText(originalText, highlightText) : "טוען טקסט מקורי..."}
                </div>
              </div>
            )}

            {/* Result Column */}
            <div className={`${isSplitView ?
'lg:order-2' : ''} relative group`}>
              {isSplitView && (
                <div className="flex justify-between items-center mb-1 md:mb-2">
                  <div className="text-[10px] md:text-xs font-bold text-slate-400 text-right uppercase tracking-wider">תוצאה מעובדת</div>
                  {item.resultText && (
                     <button
                      onClick={() => handleCopy(item.resultText, 'result')}
                      className="text-slate-400 hover:text-blue-600 transition-colors flex items-center gap-1 text-[10px] md:text-xs font-medium"
                      title="העתק תוצאה"
                     >
                      {copiedResult ? <Check size={12} className="md:w-3.5 md:h-3.5 text-blue-600" /> : <Copy size={12} className="md:w-3.5 md:h-3.5" />}
                      {copiedResult ? "הועתק" : "העתק"}
                    </button>
                  )}
                </div>
              )}
              {!isSplitView && item.resultText && (
                <div className="absolute top-2 md:top-4 left-2 md:left-4 z-10 opacity-0 group-hover:opacity-100 transition-opacity">
                  <button
                     onClick={() => handleCopy(item.resultText, 'result')}
                    className="flex items-center gap-1 md:gap-2 px-2 md:px-3 py-1 md:py-1.5 text-xs md:text-sm font-medium text-slate-600 bg-white hover:bg-slate-50 rounded md:rounded-lg border border-slate-200 shadow-sm transition-colors"
                    title="העתק טקסט"
                  >
                     {copiedResult ?
<Check size={14} className="md:w-4 md:h-4 text-blue-600" /> : <Copy size={14} className="md:w-4 md:h-4" />}
                    {copiedResult ?
"הועתק" : "העתק"}
                  </button>
                </div>
              )}
              {item.status === 'completed' && item.resultText ?
(
                <textarea
                  value={item.resultText}
                  onChange={(e) => onEdit(e.target.value)}
                  onSelect={handleTextareaSelect}
                  onClick={handleTextareaSelect}
                  onKeyUp={handleTextareaSelect}
                  onMouseUp={handleResultMouseUp}
                  className="w-full min-h-[200px] md:min-h-[300px] max-h-[400px] md:max-h-[600px] p-4 md:p-8 rounded-2xl border border-slate-200 bg-white text-slate-800 whitespace-pre-wrap leading-loose resize-y focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all outline-none text-sm md:text-lg max-w-4xl mx-auto block font-assistant shadow-sm"
                  dir="rtl"
                  placeholder="ניתן לערוך את הטקסט כאן..."
                 />
              ) : (
                <div 
                  className="w-full min-h-[80px] md:min-h-[200px] max-h-[300px] md:max-h-[500px] overflow-y-auto p-3 md:p-8 rounded-xl md:rounded-2xl border border-slate-200 bg-white text-slate-800 whitespace-pre-wrap leading-loose text-sm md:text-lg max-w-4xl mx-auto font-assistant shadow-sm resize-y"
                  dir="rtl"
                  onMouseUp={handleResultMouseUp}
                 >
                  {item.resultText ?
(
                    item.resultText
                  ) : item.status === 'processing' ?
(
                    item.inputType === 'file' ? (
                      <ExtractionProgress
                        variant="hero"
                        itemId={item.id}
                        seedWordCount={item.rawWordCount ?? item.originalWordCount ?? 0}
                      />
                    ) : (
                      <div className="flex h-full flex-col items-center justify-center gap-2 py-8 text-slate-400 md:gap-3 md:py-12">
                        <Loader2 className="h-6 w-6 animate-spin text-blue-500 md:h-8 md:w-8" />
                        <p className="text-xs md:text-base">{item.statusMsg || 'מעבד נתונים...'}</p>
                      </div>
                    )
                  ) : (
                    <div className="text-slate-400 text-center py-8 md:py-12 text-xs md:text-base">אין תוכן להצגה</div>
                  )}
                </div>
               )}
            </div>
          </div>
          </div>
        </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

const HistoryCard = React.memo(HistoryCardInner, historyCardPropsAreEqual);
