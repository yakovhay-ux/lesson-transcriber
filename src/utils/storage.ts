const warnedOperations = new Set<string>();

/** מקסימום פריטים (אחרי slim) ב-localStorage — LRU לפי סדר המערך (חדשים ראשון, כמו history ב-App). */
const LOCAL_JSON_ARRAY_MAX_ITEMS_DEFAULT = 20;
/** ב-QuotaExceededError: הסרת עוד כמה פריטים ישנים (סוף המערך) לפני ניסיון חוזר */
const LOCAL_JSON_ARRAY_QUOTA_TRIM_STEP = 5;

function isQuotaExceededError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'QuotaExceededError') {
    return true;
  }
  if (typeof error === 'object' && error !== null) {
    const o = error as { name?: string; code?: number };
    if (o.name === 'QuotaExceededError') return true;
    if (o.code === 22) return true;
  }
  return false;
}

function warnStorageFailure(operation: string, error: unknown) {
  if (warnedOperations.has(operation)) {
    return;
  }

  warnedOperations.add(operation);
  console.warn(`Local storage unavailable during ${operation}. Falling back to in-memory state.`, error);
}

export function getLocalStorageItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch (error) {
    warnStorageFailure(`read:${key}`, error);
    return null;
  }
}

export function setLocalStorageItem(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch (error) {
    warnStorageFailure(`write:${key}`, error);
    return false;
  }
}

export function clearLocalStorage(): boolean {
  try {
    window.localStorage.clear();
    return true;
  } catch (error) {
    warnStorageFailure('clear', error);
    return false;
  }
}

export function parseLocalStorageJSON<T>(key: string, fallback: T): T {
  const value = getLocalStorageItem(key);
  if (!value) {
    return fallback;
  }

  try {
    return JSON.parse(value) as T;
  } catch (error) {
    console.error(`Failed to parse local storage key: ${key}`, error);
    return fallback;
  }
}

/**
 * שומר מערך JSON ל-localStorage אחרי slim.
 * LRU: מניח ש־items מסודר חדש→ישן (כמו history); נשמרים רק maxItems הראשונים.
 * ב-QuotaExceededError: חותך עוד QUOTA_TRIM_STEP פריטים מהסוף (הישנים ביותר) ומנסה שוב עד הצלחה או מערך ריק.
 */
export function setLocalStorageJSONArray<T>(
  key: string,
  items: T[],
  slim: (item: T) => unknown,
  maxItems = LOCAL_JSON_ARRAY_MAX_ITEMS_DEFAULT
): boolean {
  let toSave = items.slice(0, maxItems).map(slim);

  for (;;) {
    try {
      window.localStorage.setItem(key, JSON.stringify(toSave));
      return true;
    } catch (error) {
      if (!isQuotaExceededError(error)) {
        warnStorageFailure(`write:${key}`, error);
        return false;
      }
      if (toSave.length === 0) {
        warnStorageFailure(`write:${key}`, error);
        return false;
      }
      if (toSave.length === 1) {
        toSave = [];
        continue;
      }
      const nextLen = Math.max(0, toSave.length - LOCAL_JSON_ARRAY_QUOTA_TRIM_STEP);
      toSave = toSave.slice(0, nextLen);
    }
  }
}