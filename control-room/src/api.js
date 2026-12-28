const BASE = (import.meta.env.VITE_API_BASE_URL || "http://localhost:8000").replace(/\/$/, "");
export const POLL_INTERVAL_MS = Number(import.meta.env.VITE_POLL_INTERVAL_MS) || 3000;

const KEY_STORAGE = "control_room_key";
export const loadKey = () => sessionStorage.getItem(KEY_STORAGE);
export const saveKey = (k) => sessionStorage.setItem(KEY_STORAGE, k);
export const clearKey = () => sessionStorage.removeItem(KEY_STORAGE);

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status; // undefined => network failure
  }
}

export async function fetchActive(key = loadKey()) {
  let res;
  try {
    res = await fetch(`${BASE}/control-room/active`, { headers: { Authorization: `Bearer ${key}` } });
  } catch {
    throw new ApiError(`Cannot reach the server at ${BASE}`, undefined);
  }
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = await res.json();
      if (typeof body.detail === "string") detail = body.detail;
    } catch { /* non-JSON body */ }
    throw new ApiError(detail, res.status);
  }
  return res.json();
}
