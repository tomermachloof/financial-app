/**
 * חישוב מרחק מהבית לכתובת נתונה.
 *
 * סדר ניסיונות:
 *   1) שרת הקלאודפלר → Google Distance Matrix (המדויק ביותר). דורש חיוב פעיל בפרויקט ה-Google; כשהחיוב כבוי
 *      Google מחזיר REQUEST_DENIED והשירות נכשל.
 *   2) גיבוי בלי מפתח: איתור עיר (Open-Meteo) / כתובת (OpenStreetMap Nominatim) ומרחק נסיעה בכביש (OSRM). מספיק לסף של 20 ק"מ.
 *   3) אם גם הוא נכשל בנסיעה בכביש — קו אווירי × 1.3 (הערכה).
 * כשמחזירים null — הממשק מציג הודעה קטנה בשורה ומאפשר לבחור ידנית "כולל נסיעות".
 */

const WORKER_URL = 'https://financial-notify.tomer-finance.workers.dev'
const HOME_ADDRESS = 'משה וילנסקי 55, תל אביב, ישראל'
export const DISTANCE_THRESHOLD_KM = 20
// נקודת הבית (קירוב למרכז תל אביב) — משמשת רק אם לא הצלחנו לאתר את כתובת הבית בשירות החינמי. לסף של 20 ק"מ הסטייה זניחה.
const HOME_FALLBACK = { lat: 32.0853, lon: 34.7818 }
const HOME_CACHE_KEY = 'financial-app-home-geo-v1'
const TIMEOUT_MS = 9000

const withTimeout = async (url, opts = {}) => {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try { return await fetch(url, { ...opts, signal: ctrl.signal }) } finally { clearTimeout(timer) }
}

// ── 1) Google דרך השרת ──
async function viaWorker(destination) {
  try {
    const params = new URLSearchParams({ destination, home: HOME_ADDRESS })
    const res = await withTimeout(`${WORKER_URL}/distance?${params}`)
    if (!res.ok) return null
    const j = await res.json()
    if (!j || typeof j.distanceKm !== 'number') return null
    return { ...j, isAboveThreshold: j.distanceKm > DISTANCE_THRESHOLD_KM, source: 'google' }
  } catch { return null }
}

// ── 2) OpenStreetMap (בלי מפתח) ──
// settlementFirst: מחפש קודם *יישוב* (עיר/ישוב) — כדי ש"הרצליה" תתפרש כעיר ולא כרחוב בשם הזה בתל אביב (זה משנה ליד הסף של 20 ק"מ)
const geocode = async (q, settlementFirst = false) => {
  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=il&accept-language=he${settlementFirst ? '&featureType=settlement' : ''}&q=${encodeURIComponent(q)}`
  const res = await withTimeout(url)
  if (!res.ok) return null
  const j = await res.json()
  const hit = Array.isArray(j) ? j[0] : null
  const lat = hit ? Number(hit.lat) : NaN, lon = hit ? Number(hit.lon) : NaN
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null
}

// איתור עיר/ישוב לפי שם בעברית (Open-Meteo) — יציב ומדויק לשמות ערים. אם נכתב טקסט עם פסיקים ("סטודיו, הרצליה") ננסה גם את החלקים מהסוף.
const geocodeCity = async (q) => {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&language=he&countryCode=IL`
  const res = await withTimeout(url)
  if (!res.ok) return null
  const j = await res.json()
  const hit = j?.results?.[0]
  return hit && Number.isFinite(hit.latitude) && Number.isFinite(hit.longitude) ? { lat: hit.latitude, lon: hit.longitude } : null
}

async function destinationPoint(destination) {
  const parts = destination.split(',').map(x => x.trim()).filter(Boolean)
  const candidates = [...new Set([destination, ...parts.slice().reverse()])]
  for (const c of candidates) {
    try { const p = await geocodeCity(c); if (p) return p } catch { /* ננסה את הבא */ }
  }
  // כתובת/מקום מדויק — Nominatim (קודם יישוב, אחר כך חיפוש רגיל)
  return (await geocode(destination, true)) || (await geocode(destination)) || (await geocode(destination + ', ישראל'))
}

async function homePoint() {
  try {
    const cached = JSON.parse(localStorage.getItem(HOME_CACHE_KEY) || 'null')
    if (cached && Number.isFinite(cached.lat) && Number.isFinite(cached.lon)) return cached
  } catch { /* אין אחסון */ }
  try {
    const p = await geocode(HOME_ADDRESS)
    if (p) { try { localStorage.setItem(HOME_CACHE_KEY, JSON.stringify(p)) } catch { /* ignore */ } return p }
  } catch { /* ignore */ }
  return HOME_FALLBACK
}

const haversineKm = (a, b) => {
  const R = 6371, rad = (d) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

async function viaOpenStreetMap(destination) {
  const to = await destinationPoint(destination)
  if (!to) return null
  const from = await homePoint()
  let km = null
  try {
    const res = await withTimeout(`https://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`)
    if (res.ok) {
      const j = await res.json()
      const meters = j?.routes?.[0]?.distance
      if (typeof meters === 'number') km = Math.round(meters / 1000)
    }
  } catch { /* ננסה הערכה */ }
  let source = 'osm'
  if (km == null) { km = Math.round(haversineKm(from, to) * 1.3); source = 'estimate' }
  return { distanceKm: km, distanceText: `${km} ק״מ`, isAboveThreshold: km > DISTANCE_THRESHOLD_KM, source }
}

/**
 * מחשב מרחק בק"מ מהבית לכתובת שהתקבלה.
 * מחזיר { distanceKm, distanceText, isAboveThreshold, source } או null אם כל הניסיונות נכשלו.
 */
export async function calcDistanceFromHome(destination) {
  const dest = (destination || '').trim()
  if (dest.length < 3) return null
  const google = await viaWorker(dest)
  if (google) return google
  try { return await viaOpenStreetMap(dest) } catch { return null }
}
