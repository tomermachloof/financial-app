// קבצים מצורפים (חוזים, חשבוניות, לוזים) — תוכן הקובץ נשמר בענן בשורה נפרדת, לא בתוך הנתונים הראשיים.
//
// למה: בעבר כל קובץ נשמר כטקסט ענק בתוך המצב הראשי — וזה מילא את זיכרון הדפדפן, את הגיבויים היומיים ואת הענן.
// עכשיו: ברשומת הקובץ נשארים רק id / שם / סוג / תאריך (+ cloud:true), והתוכן בשורה `file_<id>` בטבלה app_state
// (אותה טבלה ואותו מפתח כמו שורות הגיבוי היומי `snap_*`). שורות קבצים לעולם לא נמחקות (גם כשמוחקים את הרישום).
//
// עקרונות בטיחות:
//   • קובץ חדש: מעלים → קוראים בחזרה → משווים בדיוק → רק אז רושמים כ"בענן". כל כשל (רשת, שגיאה, זמן) → הקובץ נשמר
//     בתוך הרשומה כמו בעבר. קובץ לעולם לא הולך לאיבוד.
//   • רשומה ישנה עם תוכן בתוך `file` ממשיכה לעבוד בדיוק כמו קודם (תאימות מלאה בין מכשירים וגרסאות).
//   • העברת קבצים קיימים (migrateIncomeFilesToCloud): גיבוי מלא → העלאה + אימות בייט-לבייט → רק אז מקצרים את הרשומה.
import { supabase, saveRestorePoint, lastRestorePointError } from './supabase'
import useStore from '../store/useStore'

export const isInlineBody = (s) => typeof s === 'string' && s.startsWith('data:')
const rowId = (id) => `file_${id}`
const UPLOAD_TIMEOUT_MS = 30000
const MIGRATE_UPLOAD_TIMEOUT_MS = 90000   // העברה ברקע: קובץ גדול ברשת סלולרית — אבל לעולם לא תקועים לנצח

const withTimeout = (p, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout')), ms)
  p.then(v => { clearTimeout(t); resolve(v) }, e => { clearTimeout(t); reject(e) })
})

// ── מטמון מקומי של תוכן קבצים (IndexedDB — מכסה גדולה בהרבה מ-localStorage) ──
const DB_NAME = 'financial-app-files'
const STORE = 'bodies'
let dbPromise = null
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'))
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE)
      req.onsuccess = () => {
        const db = req.result
        // אם הדפדפן סוגר/מוחק את המסד (ניקוי אחסון, גרסה חדשה) — פותחים חיבור חדש בפעם הבאה
        db.onversionchange = () => { try { db.close() } catch { /* ignore */ } dbPromise = null }
        db.onclose = () => { dbPromise = null }
        resolve(db)
      }
      req.onerror = () => reject(req.error)
    }).catch(e => { dbPromise = null; throw e })
  }
  return dbPromise
}
async function cacheGet(id) {
  try {
    const db = await openDb()
    return await new Promise((resolve, reject) => {
      const q = db.transaction(STORE, 'readonly').objectStore(STORE).get(id)
      q.onsuccess = () => resolve(q.result || null)
      q.onerror = () => reject(q.error)
    })
  } catch { dbPromise = null; return null }
}
async function cachePut(id, data) {
  try {
    const db = await openDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put(data, id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } catch { dbPromise = null /* המטמון אופציונלי */ }
}

// ── שורת קובץ בענן ──
// כותב את השורה, קורא אותה בחזרה ומשווה בדיוק. מחזיר true רק אם מה שבענן זהה לחלוטין למה שנשלח.
export async function uploadFileBody(id, { dataUrl, fileName }) {
  const row = {
    id: rowId(id),
    state: { kind: 'file', id, fileName: fileName || null },
    state_v2: { kind: 'file', id, fileName: fileName || null, data: dataUrl },
    updated_at: new Date().toISOString(),
  }
  const { error } = await supabase.from('app_state').upsert(row, { onConflict: 'id' })
  if (error) throw new Error(error.message || 'upload failed')
  const { data, error: readErr } = await supabase.from('app_state').select('state_v2').eq('id', rowId(id)).maybeSingle()
  if (readErr) throw new Error(readErr.message || 'verify failed')
  return data?.state_v2?.data === dataUrl
}

export async function downloadFileBody(id) {
  const { data, error } = await supabase.from('app_state').select('state_v2').eq('id', rowId(id)).maybeSingle()
  if (error) throw new Error(error.message || 'download failed')
  return data?.state_v2?.data || null
}

// תוכן הקובץ (data URL): מתוך הרשומה (פורמט ישן) → מהמטמון → מהענן. זורק שגיאה אם אין רשת ואין מטמון.
export async function getFileBody(entry) {
  if (!entry) return null
  if (isInlineBody(entry.file)) return entry.file
  if (!entry.id) return null
  const cached = await cacheGet(entry.id)
  if (cached) return cached
  const data = await downloadFileBody(entry.id)
  if (data) cachePut(entry.id, data)
  return data
}

// יוצר רשומת קובץ לשמירה בהכנסה. מעלה לענן ומאמת; כל כשל → הקובץ נשמר בתוך הרשומה (כמו בעבר) ולא הולך לאיבוד.
export async function makeFileEntry({ id, type, fileName, dataUrl, uploadedAt }) {
  const base = { id, type, fileName, uploadedAt }
  try {
    if (await withTimeout(uploadFileBody(id, { dataUrl, fileName }), UPLOAD_TIMEOUT_MS)) {
      cachePut(id, dataUrl)
      return { ...base, cloud: true, size: dataUrl.length }
    }
  } catch (e) {
    console.warn('[cloudFiles] upload failed — keeping the file inside the record:', e?.message || e)
  }
  return { ...base, file: dataUrl }
}

// חשבונית של פעימת תשלום: מחזיר את השדות לכתיבה על הפעימה
export async function makePulseInvoice(pulseId, { dataUrl, fileName }) {
  const id = `pulseinv_${pulseId}`
  try {
    if (await withTimeout(uploadFileBody(id, { dataUrl, fileName }), UPLOAD_TIMEOUT_MS)) {
      cachePut(id, dataUrl)
      return { invoiceFile: null, invoiceCloud: true, invoiceFileName: fileName }
    }
  } catch (e) {
    console.warn('[cloudFiles] pulse invoice upload failed — keeping inline:', e?.message || e)
  }
  return { invoiceFile: dataUrl, invoiceCloud: false, invoiceFileName: fileName }
}
export const pulseInvoiceEntry = (p) => p.invoiceCloud
  ? { id: `pulseinv_${p.id}`, fileName: p.invoiceFileName }
  : { file: p.invoiceFile, fileName: p.invoiceFileName }
export const pulseHasInvoice = (p) => !!(p?.invoiceFile || p?.invoiceCloud)

// ── כמה קבצים עדיין נמצאים בתוך הנתונים הראשיים ──
export function countInlineFiles(items) {
  let count = 0, bytes = 0
  ;(items || []).forEach(it => {
    ;(it.files || []).forEach(f => { if (isInlineBody(f.file)) { count++; bytes += f.file.length } })
    if (isInlineBody(it.invoiceFile)) { count++; bytes += it.invoiceFile.length }
    ;(it.scheduledPayments || []).forEach(p => { if (isInlineBody(p.invoiceFile)) { count++; bytes += p.invoiceFile.length } })
  })
  return { count, bytes }
}

// ── העברת קבצים קיימים לענן — בטוחה ──
// 1) גיבוי מלא בענן (אם נכשל — עוצרים, שום דבר לא משתנה)
// 2) לכל קובץ: העלאה + קריאה חוזרת + השוואה בייט-לבייט
// 3) רק קובץ שאומת — הרשומה שלו מתקצרת; הכתיבה למאגר היא על המצב החי, לפי מזהים, ורק לרשומה שתוכנה עדיין זהה
//    למה שהועלה. קובץ שנכשל נשאר בדיוק כמו שהיה.
// restorePoint: true → קודם גיבוי מלא בענן (אם נכשל — עוצרים). ברירת המחדל כבויה: בהעברה האוטומטית כל קובץ מאומת
// בייט-לבייט לפני שהוא יוצא מהנתונים, ועותק נוסף נשמר במטמון המקומי — והגיבוי המלא (5MB+) עצמו נכשל בטלפון.
export async function migrateIncomeFilesToCloud(onProgress, { restorePoint: wantRestorePoint = false } = {}) {
  const report = { moved: 0, failed: 0, bytes: 0, failures: [], restorePoint: null, error: null }
  const total = countInlineFiles(useStore.getState().futureIncome).count
  if (!total) return report

  if (wantRestorePoint) {
    const restorePoint = await saveRestorePoint()
    if (!restorePoint) {
      report.error = 'לא הצלחתי ליצור גיבוי מלא בענן לפני ההעברה — ההעברה בוטלה ושום דבר לא שונה.' + (lastRestorePointError ? '\nסיבה: ' + lastRestorePointError : '')
      return report
    }
    report.restorePoint = restorePoint
  }

  let done = 0
  const tryUpload = async (id, dataUrl, fileName, label) => {
    let ok = false
    try { ok = await withTimeout(uploadFileBody(id, { dataUrl, fileName }), MIGRATE_UPLOAD_TIMEOUT_MS) } catch (e) { report.failures.push(`${label}: ${e?.message || e}`) }
    if (ok) { report.moved++; report.bytes += dataUrl.length; cachePut(id, dataUrl) }
    else { report.failed++; if (!report.failures.some(x => x.startsWith(label))) report.failures.push(`${label}: ההשוואה בענן נכשלה`) }
    done++; onProgress?.(done, total)
    return ok
  }

  const itemIds = useStore.getState().futureIncome.map(f => f.id)
  for (const itemId of itemIds) {
    const item = useStore.getState().futureIncome.find(f => f.id === itemId)
    if (!item) continue
    const movedFiles = new Map()   // id → תוכן שהועלה ואומת
    const movedPulses = new Map()  // pulseId → תוכן שהועלה ואומת
    let legacy = null

    for (const f of item.files || []) {
      if (!isInlineBody(f.file)) continue
      if (await tryUpload(f.id, f.file, f.fileName, `${item.name || item.id}: ${f.fileName || f.id}`)) movedFiles.set(f.id, f.file)
    }
    if (isInlineBody(item.invoiceFile)) {
      const lid = `legacyinv_${item.id}`
      const name = item.invoiceFileName || 'חשבונית'
      if (await tryUpload(lid, item.invoiceFile, name, `${item.name || item.id}: ${name}`)) legacy = { id: lid, body: item.invoiceFile, name }
    }
    for (const p of item.scheduledPayments || []) {
      if (!isInlineBody(p.invoiceFile)) continue
      if (await tryUpload(`pulseinv_${p.id}`, p.invoiceFile, p.invoiceFileName, `${item.name || item.id}: חשבונית פעימה`)) movedPulses.set(p.id, p.invoiceFile)
    }
    if (!movedFiles.size && !legacy && !movedPulses.size) continue

    const live = useStore.getState().futureIncome.find(f => f.id === itemId)
    if (!live) continue
    const patch = {}
    if (movedFiles.size || legacy) {
      let files = (live.files || []).map(f => {
        if (!(movedFiles.has(f.id) && f.file === movedFiles.get(f.id))) return f
        const { file, ...rest } = f
        return { ...rest, cloud: true, size: file.length }
      })
      if (legacy && live.invoiceFile === legacy.body) {
        files = [...files, { id: legacy.id, type: 'invoice', fileName: legacy.name, uploadedAt: null, cloud: true, size: legacy.body.length }]
        patch.invoiceFile = null
        patch.invoiceFileName = null
      }
      patch.files = files
    }
    if (movedPulses.size) {
      patch.scheduledPayments = (live.scheduledPayments || []).map(p =>
        (movedPulses.has(p.id) && p.invoiceFile === movedPulses.get(p.id)) ? { ...p, invoiceFile: null, invoiceCloud: true } : p)
    }
    useStore.getState().updateFutureIncome(itemId, patch)
  }
  return report
}

// ── מסמכי הלוואות (loans[].documents) — אותה שיטה ──
// מסמך ישן נושא את התוכן ב-dataURL וללא id. במעבר ניתן לו id יציב (הלוואה + שם + תאריך + גודל) — כך שהעברה חוזרת או
// משני מכשירים במקביל מפיקה את אותה שורה, בלי כפילויות.
const hashStr = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36) }
export function countInlineLoanDocs(loans) {
  let count = 0, bytes = 0
  ;(loans || []).forEach(l => (l.documents || []).forEach(d => { if (isInlineBody(d.dataURL)) { count++; bytes += d.dataURL.length } }))
  return { count, bytes }
}
export async function migrateLoanDocsToCloud() {
  const report = { moved: 0, failed: 0, failures: [] }
  for (const loanId of useStore.getState().loans.map(l => l.id)) {
    const loan = useStore.getState().loans.find(l => l.id === loanId)
    if (!loan) continue
    const moved = new Map()   // תוכן שהועלה ואומת → id
    for (const d of loan.documents || []) {
      if (!isInlineBody(d.dataURL)) continue
      const id = d.id || `loandoc_${loan.id}_${hashStr((d.name || '') + '|' + (d.uploadedAt || '') + '|' + d.dataURL.length)}`
      let ok = false
      try { ok = await withTimeout(uploadFileBody(id, { dataUrl: d.dataURL, fileName: d.name }), MIGRATE_UPLOAD_TIMEOUT_MS) } catch (e) { report.failures.push(String(e?.message || e)) }
      if (ok) { moved.set(d.dataURL, id); cachePut(id, d.dataURL); report.moved++ } else report.failed++
    }
    if (!moved.size) continue
    // כתיבה על המצב החי, לפי התוכן שאומת — מסמך שהשתנה בינתיים לא נוגעים בו
    const live = useStore.getState().loans.find(l => l.id === loanId)
    if (!live) continue
    const documents = (live.documents || []).map(d => {
      if (!(isInlineBody(d.dataURL) && moved.has(d.dataURL))) return d
      const { dataURL, ...rest } = d
      return { ...rest, id: moved.get(dataURL), cloud: true }
    })
    useStore.getState().updateLoan(loanId, { documents })
  }
  return report
}

// פתיחה בלשונית חדשה (מסמכי הלוואות): תוכן בתוך הרשומה → מיידי; אחרת מהמטמון/הענן. חלון ריק נפתח מיד (בתוך הלחיצה)
// כדי ש-Safari לא יחסום אותו אחרי ההמתנה.
export function openInNewTab(entry) {
  const show = (dataUrl, popup) => {
    try {
      const [meta, b64] = dataUrl.split(',')
      const mime = meta.match(/:(.*?);/)?.[1] || 'application/octet-stream'
      const bytes = atob(b64)
      const arr = new Uint8Array(bytes.length)
      for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i)
      const blobUrl = URL.createObjectURL(new Blob([arr], { type: mime }))
      if (popup && !popup.closed) popup.location.href = blobUrl
      else window.open(blobUrl, '_blank')
    } catch { try { popup?.close() } catch { /* ignore */ } }
  }
  if (isInlineBody(entry?.file)) { show(entry.file, null); return }
  let popup = null
  try {
    popup = window.open('', '_blank')
    popup?.document.write('<p style="font-family:sans-serif;direction:rtl;padding:16px">טוען את הקובץ…</p>')
  } catch { popup = null }
  getFileBody(entry)
    .then(d => { if (!d) throw new Error('missing'); show(d, popup) })
    .catch(() => { try { popup?.close() } catch { /* ignore */ } alert('לא הצלחתי לפתוח את הקובץ. בדוק שיש חיבור לאינטרנט ונסה שוב.') })
}

// ── העברה אוטומטית ברקע — בלי כפתורים ובלי הודעות ──
// בודקת כל דקה אם נשארו קבצים בתוך הנתונים (הכנסות + הלוואות) ומעבירה אותם בשקט, קובץ אחרי קובץ, כל אחד מאומת
// בייט-לבייט לפני שהוא יוצא מהנתונים. כשל (רשת וכו') → מנסה שוב בהמתנה הולכת וגדלה (עד חצי שעה). שום קובץ לא הולך לאיבוד.
let autoStarted = false
let running = false
let runningSince = 0
let failures = 0
let nextAllowedAt = 0
const pendingCount = () => {
  const s = useStore.getState()
  return countInlineFiles(s.futureIncome).count + countInlineLoanDocs(s.loans).count
}
// רישום אבחון שקט בענן (שורה קטנה אחת) — רק כשיש קבצים שממתינים להעברה. לא מוצג למשתמש; נועד לאבחון מרחוק.
async function reportDiag(info) {
  try {
    await supabase.from('app_state').upsert({
      id: 'diag_filemig', state: { kind: 'diag' },
      state_v2: { at: new Date().toISOString(), online: typeof navigator !== 'undefined' ? navigator.onLine : null, ua: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 90) : '', ...info },
      updated_at: new Date().toISOString(),
    }, { onConflict: 'id' })
  } catch { /* אבחון בלבד */ }
}
// הערה: בכוונה אין כאן המתנה/דילוג בגלל שמירה פעילה של המצב הראשי. עם נתונים של 5MB שמירה נמשכת שניות, ויש שמירות
// כמעט כל הזמן — והדילוג גרם לכך שההעברה לא רצה לעולם. העלאת קובץ וכתיבת המצב הראשי אינן תלויות זו בזו.
async function tick() {
  if (running && Date.now() - runningSince > 10 * 60000) running = false   // הגנה: ריצה תקועה לא חוסמת לנצח
  if (running || Date.now() < nextAllowedAt) return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  const pending = pendingCount()
  if (!pending) { failures = 0; return }
  running = true
  runningSince = Date.now()
  reportDiag({ stage: 'start', pending })
  try {
    const r1 = await migrateIncomeFilesToCloud()
    const r2 = await migrateLoanDocsToCloud()
    const left = pendingCount()
    if (left) { failures++; nextAllowedAt = Date.now() + Math.min(30, 2 ** failures) * 60000 } else failures = 0
    reportDiag({ stage: 'done', pending: left, moved: r1.moved + r2.moved, failed: r1.failed + r2.failed, failures: [...r1.failures, ...r2.failures].slice(0, 5) })
  } catch (e) {
    console.warn('[cloudFiles] auto-migration error:', e?.message || e)
    failures++
    nextAllowedAt = Date.now() + Math.min(30, 2 ** failures) * 60000
    reportDiag({ stage: 'error', message: String(e?.message || e).slice(0, 200) })
  } finally { running = false }
}
export function startAutoFileMigration() {
  if (autoStarted || typeof window === 'undefined') return
  autoStarted = true
  window.__fileMigrationTick = () => { nextAllowedAt = 0; return tick() }   // לבדיקות
  setTimeout(tick, 4000)
  setInterval(tick, 60 * 1000)
}
