export interface HistoryComparableItem {
  id: string;
  date: number;
  title: string;
  resultWordCount: number;
  status: string;
  resultText: string;
  formattedText?: string;
  updatedAt?: number;
  originalWordCount?: number | null;
  approximateWordCount?: number;
  originalText?: string;
  rawText?: string;
  rawContent?: string;
}

export interface HistoryBackupFile<T extends object = Record<string, unknown>> {
  schemaVersion: 1;
  source: 'cloud' | 'local';
  appVersion: string;
  exportedAt: string;
  itemCount: number;
  items: T[];
}

export interface MergeHistoryCollectionsResult<T extends HistoryComparableItem> {
  mergedItems: T[];
  changedItems: T[];
  addedCount: number;
  replacedCount: number;
  enrichedCount: number;
  keptCount: number;
}

const meaningfulValue = (value: unknown): boolean => {
  if (value === null || value === undefined) {
    return false;
  }

  if (typeof value === 'string') {
    return value.trim().length > 0;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value);
  }

  if (typeof value === 'boolean') {
    return true;
  }

  if (Array.isArray(value)) {
    return value.length > 0;
  }

  if (typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }

  return true;
};

const normalizeText = (value: unknown): string => {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim().replace(/\s+/gu, ' ').toLowerCase();
};

const toTimestamp = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  if (typeof value === 'object' && value !== null) {
    const maybeSeconds = (value as { seconds?: unknown; _seconds?: unknown }).seconds;
    const maybeLegacySeconds = (value as { _seconds?: unknown })._seconds;
    const maybeNanoseconds = (value as { nanoseconds?: unknown; _nanoseconds?: unknown }).nanoseconds;
    const maybeLegacyNanoseconds = (value as { _nanoseconds?: unknown })._nanoseconds;

    const seconds = typeof maybeSeconds === 'number' ? maybeSeconds : typeof maybeLegacySeconds === 'number' ? maybeLegacySeconds : undefined;
    const nanoseconds = typeof maybeNanoseconds === 'number' ? maybeNanoseconds : typeof maybeLegacyNanoseconds === 'number' ? maybeLegacyNanoseconds : 0;

    if (typeof (value as { toDate?: () => Date }).toDate === 'function') {
      const date = (value as { toDate: () => Date }).toDate();
      if (date instanceof Date) {
        return date.getTime();
      }
    }

    if (typeof seconds === 'number') {
      return seconds * 1000 + Math.floor(nanoseconds / 1_000_000);
    }
  }

  return 0;
};

const statusPriority = (status: string): number => {
  if (status === 'completed') {
    return 4;
  }

  if (status === 'processing') {
    return 3;
  }

  if (status === 'idle') {
    return 2;
  }

  if (status === 'error') {
    return 1;
  }

  return 0;
};

const primaryText = (item: HistoryComparableItem): string => {
  const candidates = [item.formattedText, item.resultText, item.rawText, item.originalText, item.rawContent]
    .filter((value): value is string => typeof value === 'string');

  return candidates.sort((left, right) => right.length - left.length)[0] || '';
};

const inferredWordCount = (item: HistoryComparableItem): number => {
  const counts = [item.resultWordCount, item.approximateWordCount, item.originalWordCount]
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));

  if (counts.length > 0) {
    return Math.max(...counts);
  }

  const text = primaryText(item).trim();
  return text ? text.split(/\s+/u).filter(Boolean).length : 0;
};

const completenessScore = (item: HistoryComparableItem): number => {
  return Object.values(item as unknown as Record<string, unknown>).reduce<number>((score, value) => {
    if (!meaningfulValue(value)) {
      return score;
    }

    if (typeof value === 'string') {
      return score + 2 + Math.min(Math.floor(value.trim().length / 120), 12);
    }

    if (typeof value === 'number') {
      return score + 2;
    }

    if (typeof value === 'boolean') {
      return score + 1;
    }

    if (Array.isArray(value)) {
      return score + Math.min(value.length * 2, 16);
    }

    return score + 3;
  }, 0);
};

const identityFingerprint = (item: HistoryComparableItem): string => {
  const title = normalizeText(item.title);
  const dateKey = item.date ? new Date(item.date).toISOString().slice(0, 10) : '';
  const text = normalizeText(primaryText(item)).slice(0, 180);
  return [title, dateKey, text].filter(Boolean).join('|');
};

const compareNumbers = (left: number, right: number): number => {
  if (left === right) {
    return 0;
  }

  return left > right ? 1 : -1;
};

const sameJson = (left: unknown, right: unknown): boolean => {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return left === right;
  }
};

const mergePreferredFields = <T extends object>(preferred: T, fallback: T): T => {
  const preferredRecord = preferred as Record<string, unknown>;
  const fallbackRecord = fallback as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...fallbackRecord, ...preferredRecord };

  Object.keys(fallbackRecord).forEach((key) => {
    const preferredValue = preferredRecord[key];
    const fallbackValue = fallbackRecord[key];

    if (!meaningfulValue(preferredValue) && meaningfulValue(fallbackValue)) {
      merged[key] = fallbackValue;
      return;
    }

    if (Array.isArray(preferredValue) && Array.isArray(fallbackValue) && fallbackValue.length > preferredValue.length) {
      merged[key] = fallbackValue;
    }
  });

  return merged as T;
};

export const stripNonBackupFields = <T extends object>(item: T): Record<string, unknown> => {
  const { rawFile, ...rest } = item as T & { rawFile?: unknown };
  void rawFile;
  return rest;
};

export const buildHistoryBackupFile = <T extends object>(
  items: T[],
  source: 'cloud' | 'local',
  appVersion: string,
): HistoryBackupFile<T> => ({
  schemaVersion: 1,
  source,
  appVersion,
  exportedAt: new Date().toISOString(),
  itemCount: items.length,
  items,
});

const MAX_IMPORT_ITEMS = 2000;
const MAX_STRING_FIELD_LENGTH = 2_000_000; // 2 MB per string field

/** Validates a single item from an imported backup. Returns false for objects
 *  that are missing required fields, have wrong types, or contain oversized values. */
const isValidHistoryItem = (item: unknown): item is Record<string, unknown> => {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;

  // Required: id must be a non-empty string
  if (typeof rec.id !== 'string' || rec.id.trim().length === 0) return false;

  // Required: date must be a finite positive number
  if (typeof rec.date !== 'number' || !Number.isFinite(rec.date) || rec.date <= 0) return false;

  // Guard against oversized string fields that could cause memory issues
  for (const [, value] of Object.entries(rec)) {
    if (typeof value === 'string' && value.length > MAX_STRING_FIELD_LENGTH) return false;
  }

  return true;
};

export const parseHistoryBackupFile = (rawText: string): Record<string, unknown>[] => {
  if (rawText.length > 500_000_000) {
    throw new Error('Backup file is too large to import (max 500 MB).');
  }

  const parsed = JSON.parse(rawText) as unknown;

  let rawItems: unknown[];

  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (typeof parsed === 'object' && parsed !== null) {
    const candidate = parsed as { schemaVersion?: unknown; items?: unknown; transcripts?: unknown };

    if (candidate.schemaVersion !== undefined && candidate.schemaVersion !== 1) {
      throw new Error(`Unsupported backup schema version: ${candidate.schemaVersion}`);
    }

    const collection = Array.isArray(candidate.items)
      ? candidate.items
      : Array.isArray(candidate.transcripts)
        ? candidate.transcripts
        : null;

    if (!collection) throw new Error('Invalid history backup file: no items array found.');
    rawItems = collection;
  } else {
    throw new Error('Invalid history backup file: expected an array or backup object.');
  }

  if (rawItems.length > MAX_IMPORT_ITEMS) {
    throw new Error(`Backup contains too many items (${rawItems.length}). Maximum allowed: ${MAX_IMPORT_ITEMS}.`);
  }

  const validItems = rawItems.filter(isValidHistoryItem);

  if (rawItems.length > 0 && validItems.length === 0) {
    throw new Error('Backup file contains no valid items (all entries failed validation).');
  }

  return validItems;
};

export const isSameHistoryItem = <T extends HistoryComparableItem>(left: T, right: T): boolean => {
  if (left.id && right.id) {
    return left.id === right.id;
  }

  const leftFingerprint = identityFingerprint(left);
  const rightFingerprint = identityFingerprint(right);

  return Boolean(leftFingerprint && rightFingerprint && leftFingerprint === rightFingerprint);
};

export const choosePreferredHistoryItem = <T extends HistoryComparableItem>(existing: T, incoming: T): T => {
  const updatedAtComparison = compareNumbers(
    toTimestamp(incoming.updatedAt),
    toTimestamp(existing.updatedAt),
  );

  if (updatedAtComparison !== 0) {
    return updatedAtComparison > 0 ? incoming : existing;
  }

  const dateComparison = compareNumbers(incoming.date || 0, existing.date || 0);
  if (dateComparison !== 0) {
    return dateComparison > 0 ? incoming : existing;
  }

  const wordCountComparison = compareNumbers(inferredWordCount(incoming), inferredWordCount(existing));
  if (wordCountComparison !== 0) {
    return wordCountComparison > 0 ? incoming : existing;
  }

  const completenessComparison = compareNumbers(completenessScore(incoming), completenessScore(existing));
  if (completenessComparison !== 0) {
    return completenessComparison > 0 ? incoming : existing;
  }

  const statusComparison = compareNumbers(statusPriority(incoming.status), statusPriority(existing.status));
  if (statusComparison !== 0) {
    return statusComparison > 0 ? incoming : existing;
  }

  const textComparison = compareNumbers(primaryText(incoming).length, primaryText(existing).length);
  if (textComparison !== 0) {
    return textComparison > 0 ? incoming : existing;
  }

  return existing;
};

export const mergeHistoryCollections = <T extends HistoryComparableItem>(
  existingItems: T[],
  importedItems: T[],
): MergeHistoryCollectionsResult<T> => {
  const mergedItems = [...existingItems];
  const changedItems: T[] = [];
  let addedCount = 0;
  let replacedCount = 0;
  let enrichedCount = 0;
  let keptCount = 0;

  importedItems.forEach((importedItem) => {
    const existingIndex = mergedItems.findIndex((existingItem) => isSameHistoryItem(existingItem, importedItem));

    if (existingIndex === -1) {
      mergedItems.push(importedItem);
      changedItems.push(importedItem);
      addedCount += 1;
      return;
    }

    const currentItem = mergedItems[existingIndex];
    const preferredItem = choosePreferredHistoryItem(currentItem, importedItem);
    const fallbackItem = preferredItem === importedItem ? currentItem : importedItem;
    const mergedItem = mergePreferredFields(preferredItem, fallbackItem);

    if (sameJson(currentItem, mergedItem)) {
      keptCount += 1;
      return;
    }

    mergedItems[existingIndex] = mergedItem;
    changedItems.push(mergedItem);

    if (preferredItem === importedItem) {
      replacedCount += 1;
    } else {
      enrichedCount += 1;
    }
  });

  mergedItems.sort((left, right) => (right.date || 0) - (left.date || 0));

  return {
    mergedItems,
    changedItems,
    addedCount,
    replacedCount,
    enrichedCount,
    keptCount,
  };
};