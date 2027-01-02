// ── ייצוא דיווח עבודה לסוכנות ──
// פותח חלון חדש עם עמוד מעוצב ומפעיל את תפריט ההדפסה של הדפדפן.
// בטלפון: המשתמש יכול לבחור "שמור כ-PDF" או "שיתוף" מהתפריט.
// ללא שום חישוב של עמלת סוכן / מע״מ — רק סכום גולמי.

import { formatDate } from '../utils/formatters'
import { describePhotoDayCalc } from './payCalc'

// סכום באגורות רק כשצריך: 3,312.5 / 3,000
const fmtMoney = (n) => Number(n || 0).toLocaleString('he-IL', { maximumFractionDigits: 2 })

// חישוב משך מדויק בין שני זמנים HH:MM → "X שעות ו-Y דקות" או "X שעות"
const exactDuration = (start, end) => {
  if (!start || !end) return null
  const [sh, sm] = start.split(':').map(Number)
  const [eh, em] = end.split(':').map(Number)
  let mins = (eh * 60 + em) - (sh * 60 + sm)
  if (mins < 0) mins += 24 * 60
  const h = Math.floor(mins / 60)
  const m = mins % 60
  if (m === 0) return `${h} שעות`
  return `${h} שעות ו-${m} דקות`
}

// פירוט טקסטואלי פשוט (לשימוש ברשימה רגילה)
const describeSession = (ws) => {
  if (!ws) return '—'
  const timeParts = []
  if (ws.shootStart && ws.shootEnd) {
    timeParts.push(`${ws.shootStart}–${ws.shootEnd}`)
    timeParts.push(exactDuration(ws.shootStart, ws.shootEnd))
  } else if (ws.dubbingStart && ws.dubbingEnd) {
    timeParts.push(`${ws.dubbingStart}–${ws.dubbingEnd}`)
    timeParts.push(exactDuration(ws.dubbingStart, ws.dubbingEnd))
  }
  if (ws.pickupTime) timeParts.push(`איסוף ${ws.pickupTime}`)
  if (ws.returnTime) timeParts.push(`חזור ${ws.returnTime}`)
  if (ws.manualMode) return timeParts.join(' · ') || '—'
  if (ws.type === 'יום צילום') {
    if (ws.travelHours) timeParts.push(`כולל נסיעות ${ws.travelHours}`)
    return timeParts.join(' · ') || '—'
  }
  if (ws.quantity && ws.ratePerUnit) timeParts.push(`${ws.quantity} × ₪${ws.ratePerUnit}`)
  return timeParts.join(' · ') || '—'
}

// פירוט עם צבעים לדוח סוכנות — מציג 4 שעות, צובע את אלה שמשמשות לחישוב
const describeSessionHtml = (ws) => {
  if (!ws) return '—'
  // manualMode — מציגים שעות אם קיימות, בלי כיתוב "סכום ידני"
  if (ws.manualMode) {
    const parts = []
    if (ws.shootStart && ws.shootEnd) {
      parts.push(`${ws.shootStart}–${ws.shootEnd}`)
      parts.push(exactDuration(ws.shootStart, ws.shootEnd))
    } else if (ws.dubbingStart && ws.dubbingEnd) {
      parts.push(`${ws.dubbingStart}–${ws.dubbingEnd}`)
      parts.push(exactDuration(ws.dubbingStart, ws.dubbingEnd))
    }
    if (ws.pickupTime) parts.push(`איסוף ${ws.pickupTime}`)
    if (ws.returnTime) parts.push(`חזור ${ws.returnTime}`)
    return parts.length > 0 ? parts.join('<br>') : '—'
  }
  if (ws.type === 'יום צילום') {
    const useTravel = !!ws.useTravelForCalc
    // צבע: ירוק = חישוב מהסט, כתום = חישוב מהבית (כולל נסיעות)
    const calcColor = useTravel ? '#d97706' : '#059669'
    const normalColor = '#6b7280'

    const pickupColor = useTravel ? calcColor : normalColor
    const shootColor  = useTravel ? normalColor : calcColor
    const returnColor = useTravel ? calcColor : normalColor

    const lines = []
    lines.push(`<span style="color:${pickupColor};font-weight:${useTravel ? '700' : '400'}">איסוף: ${ws.pickupTime || '—'}</span>`)
    lines.push(`<span style="color:${shootColor};font-weight:${!useTravel ? '700' : '400'}">תחילת צילום: ${ws.shootStart || '—'}</span>`)
    lines.push(`<span style="color:${shootColor};font-weight:${!useTravel ? '700' : '400'}">סיום צילום: ${ws.shootEnd || '—'}</span>`)
    lines.push(`<span style="color:${returnColor};font-weight:${useTravel ? '700' : '400'}">חזור: ${ws.returnTime || '—'}</span>`)

    // שורת סיכום שעות — מדויק מהזמנים
    if (useTravel && ws.pickupTime && ws.returnTime) {
      const dur = exactDuration(ws.pickupTime, ws.returnTime)
      if (dur) lines.push(`<span style="color:${calcColor};font-weight:700;font-size:11px;">${dur} (כולל נסיעות)</span>`)
    } else if (!useTravel && ws.shootStart && ws.shootEnd) {
      const dur = exactDuration(ws.shootStart, ws.shootEnd)
      if (dur) lines.push(`<span style="color:${calcColor};font-weight:700;font-size:11px;">${dur} (צילום)</span>`)
    }

    // פירוט חישוב הסכום — כדי שהסוכנות תוכל לאמת כל שורה (בסיס, שעות נוספות לפי מדרגה)
    const calcD = describePhotoDayCalc(ws)
    if (calcD) {
      const calcLines = calcD.lines.map(l => `${escapeHtml(l.label)} — ₪${fmtMoney(l.amount)}`).join('<br>')
      lines.push(`<span style="display:block;margin-top:4px;padding-top:3px;border-top:1px dashed #d1d5db;font-size:10px;color:#4b5563;font-weight:400;">חישוב (${calcD.hours} שעות, יום של ${calcD.baseHours} שעות):<br>${calcLines}</span>`)
    }

    return lines.join('<br>')
  }
  if (ws.type === 'חזרות' || ws.type === 'מדידות' || ws.type === 'חזרה מסחרי' || ws.type === 'מדידות מסחרי') {
    const parts = []
    if (ws.shootStart && ws.shootEnd) {
      parts.push(`${ws.shootStart}–${ws.shootEnd}`)
      parts.push(exactDuration(ws.shootStart, ws.shootEnd))
    }
    if (ws.unpaidByContract) parts.push('ללא תשלום לפי החוזה')
    return parts.length > 0 ? parts.join('<br>') : '—'
  }
  // Theater types
  if (ws.type === 'הצגה' || ws.type === 'חזרה אחרי עלייה' || ws.type === 'חזרת רענון' || ws.type === 'חזרת מקומים באולם חדש' || ws.type === 'חזרת טקסט' || ws.type === 'צילומי טריילר' || ws.type === 'צילומי הצגה') {
    const parts = []
    if (ws.shootStart && ws.shootEnd) {
      parts.push(`${ws.shootStart}–${ws.shootEnd}`)
      parts.push(exactDuration(ws.shootStart, ws.shootEnd))
    }
    return parts.length > 0 ? parts.join('<br>') : ws.type
  }
  if (ws.type === 'חזרות חודשיות') return ws.theaterMonth || 'חודש'
  // Lecture
  if (ws.type === 'הרצאה') {
    const parts = []
    if (ws.lectureName) parts.push(escapeHtml(ws.lectureName))
    if (ws.lectureClient) parts.push(escapeHtml(ws.lectureClient))
    if (ws.lectureStart && ws.lectureEnd) {
      parts.push(`${ws.lectureStart}–${ws.lectureEnd}`)
      parts.push(exactDuration(ws.lectureStart, ws.lectureEnd))
    }
    if (ws.lectureInvoiceReceived) parts.push('✓ חשבונית התקבלה')
    return parts.length > 0 ? parts.join('<br>') : 'הרצאה'
  }
  // Commercial / other with times
  if (ws.shootStart && ws.shootEnd) {
    const parts = [`${ws.shootStart}–${ws.shootEnd}`]
    if (ws.commercialNote) parts.push(ws.commercialNote)
    return parts.join('<br>')
  }
  // Dubbing
  if (ws.dubbingStart && ws.dubbingEnd) {
    const parts = [`${ws.dubbingStart}–${ws.dubbingEnd}`]
    parts.push(exactDuration(ws.dubbingStart, ws.dubbingEnd))
    return parts.join('<br>')
  }
  if (ws.quantity && ws.ratePerUnit) {
    const parts = []
    if (ws.customName) parts.push(escapeHtml(ws.customName))
    parts.push(`${ws.quantity} × ₪${ws.ratePerUnit}`)
    return parts.join('<br>')
  }
  return '—'
}

const ownerLabel = (owner) => {
  if (owner === 'tomer') return 'תומר מכלוף'
  if (owner === 'yael')  return 'יעל אלקנה'
  return 'לא צוין'
}

const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;')

// תאריך ההתחלה של הפרויקט — הרישום המוקדם ביותר, אחרת היום (ברירת מחדל ל"מתאריך").
export function projectStartDate(item) {
  const sessions = (item && item.sessions) || []
  const dates = sessions.map(s => s.date).filter(Boolean).sort()
  return dates[0] || new Date().toISOString().slice(0, 10)
}

// איסוף הרישומים בטווח [fromDate, cutoffDate] (כולל) + חישוב סכומים.
// משותף לייצוא ה-HTML ולטקסט-הסיכום, כדי שלא תהיה לוגיקה כפולה.
function collectReportData(item, cutoffDate, options = {}) {
  const cutoff = new Date(cutoffDate)
  cutoff.setHours(23, 59, 59, 999)
  const from = options.fromDate ? new Date(options.fromDate) : null
  if (from) from.setHours(0, 0, 0, 0)

  const sourceSessions = Array.isArray(options.overrideSessions)
    ? options.overrideSessions
    : (item.sessions || [])
  const sessions = sourceSessions
    .filter(ws => {
      if (!ws.date) return true
      const d = new Date(ws.date)
      if (d > cutoff) return false
      if (from && d < from) return false
      return true
    })
    // סידור לפי תאריך
    .slice()
    .sort((a, b) => {
      const da = a.date ? new Date(a.date).getTime() : 0
      const db = b.date ? new Date(b.date).getTime() : 0
      return da - db
    })

  // סך הכל גולמי — ללא עמלה ומע״מ
  // בפרויקט מסחרי הרישומים הם תיעוד בלבד (amount=0) — הסכום נמצא ב-item.amount
  const isCommercial = item.projectType === 'commercial'
  const total = isCommercial
    ? (item.amount || 0)
    : sessions.reduce((s, ws) => s + (ws.amount || 0), 0)

  // חישוב יתרה עדכנית — כבר התקבל ויתרה לתשלום
  // amount בתשלום החלקי הוא בבסיס (לפני עמלה ומע״מ), זה מה שמקזז את הפרויקט.
  const payments = item.payments || []
  const alreadyReceived = payments.reduce((s, p) => s + (p.amount || 0), 0)
  const remaining = total - alreadyReceived

  return { sessions, isCommercial, total, alreadyReceived, remaining }
}

// טקסט-סיכום קצר לשליחה ידנית (וואטסאפ / מייל) — מחזיר { subject, text }.
export function buildReportSummaryText(item, options = {}) {
  if (!item) return { subject: '', text: '' }
  const cutoffDate = options.toDate || new Date().toISOString().slice(0, 10)
  const { sessions, isCommercial, total, alreadyReceived, remaining } =
    collectReportData(item, cutoffDate, options)

  const fromStr = options.fromDate ? formatDate(options.fromDate) : null
  const toStr = formatDate(cutoffDate)
  const period = fromStr ? `${fromStr} – ${toStr}` : `עד ${toStr}`

  const lines = []
  lines.push(`דיווח עבודה — ${item.name || 'פרויקט'}`)
  lines.push(`תקופה: ${period}`)
  if (item.contractSignedDate) lines.push(`תאריך חתימת חוזה: ${formatDate(item.contractSignedDate)}`)
  if (item.paymentTerms) lines.push(`תנאי תשלום: ${item.paymentTerms}`)
  lines.push('')
  if (sessions.length > 0) {
    sessions.forEach(ws => {
      const d = ws.date ? formatDate(ws.date) : 'ללא תאריך'
      const amt = isCommercial ? '' : ` — ₪${fmtMoney(ws.amount)}`
      lines.push(`• ${d} — ${ws.type || '—'}${amt}`)
      const calcD = isCommercial ? null : describePhotoDayCalc(ws)
      if (calcD) lines.push(`   ↳ ${calcD.hours} שעות (יום של ${calcD.baseHours}): ${calcD.lines.map(l => `${l.label} ₪${fmtMoney(l.amount)}`).join(' | ')}`)
    })
    lines.push('')
  }
  lines.push(`סה״כ עבודה: ₪${total.toLocaleString()}`)
  if (alreadyReceived > 0) {
    lines.push(`כבר התקבל: ₪${alreadyReceived.toLocaleString()}`)
    lines.push(`יתרה לתשלום: ₪${remaining.toLocaleString()}`)
  }
  lines.push('')
  lines.push('* הסכומים הנ״ל לא כוללים עמלת סוכן ומע״מ')

  const subject = `דיווח עבודה — ${item.name || 'פרויקט'} (${period})`
  return { subject, text: lines.join('\n') }
}

// הפרמטר options.overrideSessions (אופציונלי) — רשימת רישומים לקחת מהטופס
// במקום מהפריט עצמו, כדי לכלול גם רישומים שטרם נשמרו לענן.
// options.fromDate (אופציונלי) — תאריך התחלה לטווח הדיווח (אחרת מתחילת הפרויקט).
export function exportIncomeReport(item, cutoffDate, options = {}) {
  if (!item) return

  const { sessions, isCommercial, total, alreadyReceived, remaining } =
    collectReportData(item, cutoffDate, options)

  const todayStr  = new Date().toLocaleDateString('he-IL')
  const cutoffStr = formatDate(cutoffDate)
  const fromStr   = options.fromDate ? formatDate(options.fromDate) : null

  // בניית שורות הטבלה
  const rowsHtml = sessions.length > 0
    ? sessions.map((ws, i) => {
        const locClass = ws.setIsAboveThreshold ? 'location from-home' : 'location from-set'
        const genericLoc = ws.theaterLocation || ws.lectureLocation || ws.rehearsalLocation || ws.dubbingLocation || null
        const locText = isCommercial
          ? escapeHtml(ws.setLocation || '—')
          : (ws.setLocation
            ? `${escapeHtml(ws.setLocation)}${ws.setDistanceKm != null ? ` (${ws.setDistanceKm} ק״מ)` : ''}<br><span style="font-size:10px;">${ws.setIsAboveThreshold ? '🚗 מהבית' : '📍 מהסט'}</span>`
            : genericLoc ? `📍 ${escapeHtml(genericLoc)}` : '—')
        const baseDetail = isCommercial
          ? escapeHtml(ws.commercialNote || '—')
          : describeSessionHtml(ws)
        const noteHtml = ws.notes
          ? `<br><span style="font-style:italic;color:#6b7280;font-size:11px;">📝 ${escapeHtml(ws.notes)}</span>`
          : ''
        const detailText = baseDetail + noteHtml
        return `
        <tr>
          <td class="num">${i + 1}</td>
          <td>${escapeHtml(ws.type || '—')}</td>
          <td>${escapeHtml(ws.date ? formatDate(ws.date) : 'ללא תאריך')}</td>
          <td class="${locClass}">${locText}</td>
          <td class="detail">${detailText}</td>
          <td class="amount">${isCommercial ? '—' : `₪${(ws.amount || 0).toLocaleString()}`}</td>
        </tr>`
      }).join('')
    : `<tr><td colspan="6" class="empty">אין רישומים בתקופה הנבחרת</td></tr>`

  const safeName = escapeHtml(item.name || 'פרויקט')
  // כותרת המסמך — הדפדפן משתמש בזה כשם ברירת המחדל לקובץ PDF בשמירה
  // פורמט: "שם הבעלים - שם הפרויקט"
  const ownerName = ownerLabel(item.owner)
  const rawTitle = `${ownerName} - ${item.name || 'פרויקט'}`
  // תווים אסורים בשמות קבצים (חלון ההורדה מנקה חלק מהם אוטומטית, אך עדיף לעטוף)
  const docTitle = rawTitle.replace(/[\\/:*?"<>|]/g, '')

  const html = `<!doctype html>
<html lang="he" dir="rtl">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(docTitle)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, "Segoe UI", Arial, sans-serif;
      color: #222;
      background: #fff;
      margin: 0;
      padding: 32px 40px;
      direction: rtl;
    }
    .header {
      border-bottom: 3px solid #4f46e5;
      padding-bottom: 16px;
      margin-bottom: 24px;
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
    }
    .title {
      font-size: 26px;
      font-weight: 800;
      color: #1e1b4b;
      margin: 0 0 4px 0;
    }
    .subtitle {
      font-size: 13px;
      color: #6b7280;
      margin: 0;
    }
    .logo-badge {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 5px;
      flex-shrink: 0;
    }
    .logo-mark {
      display: flex;
      align-items: center;
      background: none;
      border-radius: 0;
      overflow: visible;
      box-shadow: none;
      border: none;
      gap: 8px;
    }
    .logo-word-h {
      font-size: 22px;
      font-weight: 900;
      color: #4f46e5;
      letter-spacing: 5px;
      padding: 0;
      font-family: -apple-system, "Segoe UI", Arial, sans-serif;
    }
    .logo-divider {
      width: 1.5px;
      height: 28px;
      background: #c4b5fd;
      border-radius: 2px;
      flex-shrink: 0;
    }
    .logo-word-v {
      font-size: 9px;
      font-weight: 800;
      color: #7c3aed;
      letter-spacing: 3px;
      writing-mode: vertical-rl;
      text-orientation: mixed;
      transform: rotate(180deg);
      padding: 0;
      text-transform: uppercase;
    }
    .logo-credit {
      font-size: 9.5px;
      color: #9ca3af;
      direction: ltr;
      text-align: right;
      padding-right: 2px;
    }
    .info {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px 24px;
      margin: 20px 0 24px 0;
      padding: 16px 20px;
      background: #f9fafb;
      border-radius: 10px;
      border: 1px solid #e5e7eb;
    }
    .info-row { font-size: 13px; }
    .info-label { color: #6b7280; font-weight: 600; }
    .info-value { color: #111827; font-weight: 700; margin-right: 6px; }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 8px;
      font-size: 13px;
    }
    thead th {
      background: #4f46e5;
      color: white;
      padding: 10px 12px;
      text-align: right;
      font-weight: 700;
    }
    tbody td {
      padding: 10px 12px;
      border-bottom: 1px solid #e5e7eb;
      text-align: right;
      vertical-align: top;
    }
    tbody tr:nth-child(even) td { background: #f9fafb; }
    td.num { text-align: center; color: #9ca3af; width: 40px; }
    td.amount { text-align: left; font-weight: 700; color: #059669; white-space: nowrap; }
    td.detail { color: #4b5563; }
    td.location { font-size: 11px; }
    td.location.from-home { color: #d97706; font-weight: 600; }
    td.location.from-set  { color: #059669; }
    td.empty { text-align: center; color: #9ca3af; padding: 24px; }
    .summary-box {
      margin-top: 24px;
      padding: 18px 24px;
      background: #eef2ff;
      border-right: 4px solid #4f46e5;
      border-radius: 8px;
    }
    .summary-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 0;
    }
    .summary-row + .summary-row { border-top: 1px dashed #c7d2fe; }
    .summary-row.total { padding-top: 12px; margin-top: 4px; border-top: 2px solid #4f46e5; }
    .summary-label { font-size: 13px; font-weight: 600; color: #4b5563; }
    .summary-value { font-size: 15px; font-weight: 700; color: #1e1b4b; }
    .summary-row.total .summary-label { font-size: 15px; color: #1e1b4b; font-weight: 800; }
    .summary-row.total .summary-value { font-size: 22px; font-weight: 800; color: #4f46e5; }
    .summary-row.received .summary-value { color: #059669; }
    .summary-row.remaining .summary-value { color: #d97706; }
    .note {
      margin-top: 10px;
      font-size: 11px;
      color: #6b7280;
      font-style: italic;
      text-align: left;
    }
    .footer {
      margin-top: 40px;
      padding-top: 14px;
      border-top: 1px solid #e5e7eb;
      font-size: 11px;
      color: #9ca3af;
      text-align: center;
    }
    .print-btn {
      position: fixed;
      top: 16px;
      left: 16px;
      background: #4f46e5;
      color: white;
      border: none;
      padding: 10px 20px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      box-shadow: 0 4px 12px rgba(0,0,0,0.15);
    }
    @media print {
      body { padding: 20px; }
      .print-btn { display: none; }
    }
  </style>
</head>
<body>
  <button class="print-btn" onclick="window.print()">📄 הדפס / שמור כ-PDF</button>

  <div class="header">
    <div>
      <h1 class="title">${item.projectType === 'theater' ? 'דיווח עבודה לתיאטרון' : item.projectType === 'lecture' ? 'דיווח הרצאות' : 'דיווח עבודה לסוכנות'}</h1>
      <p class="subtitle">מסמך תיעוד ימי עבודה</p>
    </div>
    <div class="logo-badge">
      <div class="logo-mark">
        <span class="logo-word-h">BASE</span>
        <div class="logo-divider"></div>
        <span class="logo-word-v">ACTOR</span>
      </div>
      <span class="logo-credit">© Tomer Machloof – System Creator and Manager</span>
    </div>
  </div>

  <div class="info">
    <div class="info-row"><span class="info-label">עבור:</span><span class="info-value">${escapeHtml(ownerLabel(item.owner))}</span></div>
    <div class="info-row"><span class="info-label">שם הפרויקט:</span><span class="info-value">${safeName}</span></div>
    ${item.contractSignedDate ? `<div class="info-row"><span class="info-label">תאריך חתימת חוזה:</span><span class="info-value">${escapeHtml(formatDate(item.contractSignedDate))}</span></div>` : ''}
    ${item.paymentTerms ? `<div class="info-row"><span class="info-label">תנאי תשלום:</span><span class="info-value">${escapeHtml(item.paymentTerms)}</span></div>` : ''}
    <div class="info-row"><span class="info-label">תאריך הפקה:</span><span class="info-value">${escapeHtml(todayStr)}</span></div>
    <div class="info-row"><span class="info-label">תקופת דיווח:</span><span class="info-value">${fromStr ? `${escapeHtml(fromStr)} – ${escapeHtml(cutoffStr)}` : `עד ${escapeHtml(cutoffStr)}`}</span></div>
  </div>

  <table>
    <thead>
      <tr>
        <th style="width:40px;text-align:center;">#</th>
        <th>סוג</th>
        <th>תאריך</th>
        <th>מיקום</th>
        <th>פירוט</th>
        <th style="text-align:left;">סכום</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>

  <div class="summary-box">
    <div class="summary-row total">
      <span class="summary-label">סך הכל עבודה בתקופה</span>
      <span class="summary-value">₪${total.toLocaleString()}</span>
    </div>
    ${alreadyReceived > 0 ? `
    <div class="summary-row received">
      <span class="summary-label">כבר התקבל עד כה</span>
      <span class="summary-value">-₪${alreadyReceived.toLocaleString()}</span>
    </div>
    <div class="summary-row remaining">
      <span class="summary-label">יתרה לתשלום</span>
      <span class="summary-value">₪${remaining.toLocaleString()}</span>
    </div>
    ` : ''}
  </div>
  <p class="note">* הסכומים הנ״ל לא כוללים עמלת סוכן ומע״מ</p>

  <div class="footer">
    נוצר אוטומטית ממערכת ניהול ההכנסות
  </div>

  <script>
    // פותח את תפריט ההדפסה אוטומטית אחרי טעינה — ודואג שהחלון יהיה בפרונט
    // והכותרת מוגדרת רגע לפני ההדפסה (כרום לוקח ממנה את שם ברירת המחדל של הקובץ)
    window.addEventListener('load', () => {
      setTimeout(() => {
        document.title = ${JSON.stringify(docTitle)}
        try { window.focus() } catch {}
        window.print()
      }, 400)
    })
  </script>
</body>
</html>`

  // פתיחה דרך Blob URL — קריטי כדי שכרום יקרא את ה-<title> לשם ברירת המחדל
  // (עם document.write על about:blank כרום מתעלם מהכותרת ונופל חזרה ל-URL)
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const w = window.open(url, '_blank')
  if (!w) {
    URL.revokeObjectURL(url)
    alert('חסום חלון קופץ — אפשר חלונות קופצים לאתר הזה ונסה שוב')
    return
  }
  // מעלה את החלון לפרונט מעל האפליקציה
  try { w.focus() } catch {}
  // שחרור ה-URL אחרי שהדף נטען (חיסכון בזיכרון)
  setTimeout(() => { try { URL.revokeObjectURL(url) } catch {} }, 60 * 1000)
}
