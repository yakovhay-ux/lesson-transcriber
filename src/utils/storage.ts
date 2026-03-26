const warnedOperations = new Set<string>();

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
 * Saves a JSON array to localStorage using a slim transformer that strips
 * heavy fields before serializing. On QuotaExceededError, drops the oldest
 * half of items and retries until something fits or the array is exhausted.
 */
export function setLocalStorageJSONArray<T>(
  key: string,
  items: T[],
  slim: (item: T) => unknown,
  maxItems = 100
): boolean {
  let toSave = items.slice(-maxItems).map(slim);

  while (toSave.length > 0) {
    try {
      window.localStorage.setItem(key, JSON.stringify(toSave));
      return true;
    } catch {
      if (toSave.length === 1) {
        warnStorageFailure(`write:${key}`, 'QuotaExceeded even for single slim item');
        return false;
      }
      toSave = toSave.slice(Math.floor(toSave.length / 2));
    }
  }

  return false;
}