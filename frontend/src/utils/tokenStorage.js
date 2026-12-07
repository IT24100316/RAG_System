export const ACCESS_TOKEN_STORAGE_KEY = "rag_system_access_token";

function resolveSessionStorage(storage) {
  if (storage && typeof storage.getItem === "function") {
    return storage;
  }
  try {
    if (typeof globalThis !== "undefined" && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function getStoredToken(storage) {
  const store = resolveSessionStorage(storage);
  if (!store) {
    return null;
  }
  try {
    const token = store.getItem(ACCESS_TOKEN_STORAGE_KEY);
    return typeof token === "string" && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

export function setStoredToken(token, storage) {
  const store = resolveSessionStorage(storage);
  const cleanToken = typeof token === "string" ? token.trim() : "";
  if (!store || !cleanToken) {
    return false;
  }
  try {
    store.setItem(ACCESS_TOKEN_STORAGE_KEY, cleanToken);
    return true;
  } catch {
    return false;
  }
}

export function clearStoredToken(storage) {
  const store = resolveSessionStorage(storage);
  if (!store) {
    return false;
  }
  try {
    store.removeItem(ACCESS_TOKEN_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
