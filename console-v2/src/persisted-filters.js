export function readStoredFilters(key, defaults) {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(key) || '{}');
    return Object.fromEntries(Object.entries(defaults).map(([name, fallback]) => [
      name,
      typeof saved[name] === typeof fallback ? saved[name] : fallback,
    ]));
  } catch {
    return { ...defaults };
  }
}

export function storeFilters(key, value) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The console remains usable when session storage is unavailable.
  }
}
