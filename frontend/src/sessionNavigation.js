// Only navigation preferences are stored locally; identity/authentication always
// comes from the backend's HTTP-only session cookie.
export function readPreference(key, choices, fallback, storage) {
  try { const value=(storage??globalThis.localStorage)?.getItem(key);return choices.includes(value)?value:fallback; } catch { return fallback; }
}
export function writePreference(key,value,storage) {
  try { (storage??globalThis.localStorage)?.setItem(key,value); } catch {}
}
export function viewKey(user) { return 'smartroute:view:'+user.role+':'+(user.id??'demo'); }
