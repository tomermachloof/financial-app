// סריקת חוזה — לוגיקה טהורה (בלי React): פענוח תוצאת הניתוח, בניית מסך האישור והחלת התוצאה על הטופס.
//
// עיקרון: ברירת המחדל היא שח"ם. ערך מהחוזה עוקף רק אם הוא כתוב בחוזה (לא null). שום דבר לא נכנס
// לטופס לפני שהמשתמש אישר במסך האישור, וכל תנאי מוצג עם הציטוט מהחוזה (אם הוחזר).

import {
  STANDARD_BASE_HOURS, DEFAULT_OT_TIERS, computePhotoDayAmount, shiftTiers, validateTiers,
} from './payCalc'

const pos = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null }
const has = (v) => v !== null && v !== undefined && v !== ''
// מספר או null. חשוב: Number(null) === 0, ולכן ערך ריק/חסר חייב להחזיר null ולא 0 (אחרת שדה ריק מהחוזה היה דורס ערך קיים)
const num = (v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// מדרגות שחזרו מהחוזה: רק רשומות תקינות (fromHour>0, pct>0), ממוינות. null אם אין.
export const cleanContractTiers = (tiers) => {
  if (!Array.isArray(tiers)) return null
  const list = tiers
    .map(t => ({ fromHour: pos(t?.fromHour), pct: pos(t?.pct) }))
    .filter(t => t.fromHour && t.pct)
    .sort((a, b) => a.fromHour - b.fromHour)
  return list.length ? list : null
}

// ── תנאי יום צילום (קולנוע/טלוויזיה): שח"ם כברירת מחדל, החוזה עוקף ──
// מחזיר את התנאים הסופיים + מה בא מהחוזה ומה מברירת מחדל (להצגה במסך האישור).
export const resolveFilmTerms = (result = {}, current = {}) => {
  // שרת סריקה ישן (לפני scanVersion 2) מחזיר ערכי דוגמה (מדרגות, אחוזי חזרה) גם כשהחוזה שותק —
  // לכן מתוצאה ממנו לא לוקחים מדרגות ואחוזי חזרה, והם נשארים ברירת המחדל של שח"ם.
  const trusted = result.scanVersion === 2
  const contractTiers = trusted ? cleanContractTiers(result.overtimeTiers) : null
  let baseHours = pos(result.baseShootHours)
  let baseSource = 'contract'
  if (baseHours == null) {
    if (contractTiers && contractTiers[0].fromHour - 1 > STANDARD_BASE_HOURS) {
      // החוזה מציין מדרגות שמתחילות מאוחר יותר, בלי לציין את שעות היום — מסיקים מהמדרגה הראשונה
      baseHours = contractTiers[0].fromHour - 1
      baseSource = 'inferred'
    } else {
      baseHours = pos(current.baseHours) || STANDARD_BASE_HOURS
      baseSource = 'default'
    }
  }
  const tiers = contractTiers || shiftTiers(DEFAULT_OT_TIERS, baseHours - STANDARD_BASE_HOURS)
  const tiersSource = contractTiers ? 'contract' : 'default'
  const hourly = pos(result.overtimeHourlyRate)
  const rate = pos(result.photoDayRate) || pos(current.photoDayRate) || 0
  const pct12 = trusted ? pos(result.rehearsalPct12) : null
  const pct3 = trusted ? pos(result.rehearsalPct3plus) : null
  return {
    baseHours, baseSource, tiers, tiersSource, hourly, rate,
    rate_fromContract: pos(result.photoDayRate) != null,
    rehearsalPct12: pct12 ?? (pos(current.rehearsalPct12) || 15), rehearsalPct12Source: pct12 != null ? 'contract' : 'default',
    rehearsalPct3plus: pct3 ?? (pos(current.rehearsalPct3plus) || 30), rehearsalPct3plusSource: pct3 != null ? 'contract' : 'default',
  }
}

const fmtN = (n) => String(Math.round(Number(n) * 100) / 100)
const money = (n) => '₪' + Number(n).toLocaleString('he-IL', { maximumFractionDigits: 2 })

export const describeTiers = (tiers) =>
  (tiers || []).map((t, i, arr) => {
    const from = Number(t.fromHour)
    const next = arr[i + 1] ? Number(arr[i + 1].fromHour) - 1 : null
    return next && next >= from ? `שעות ${fmtN(from)}–${fmtN(next)}: ${t.pct}%` : `שעה ${fmtN(from)} ואילך: ${t.pct}%`
  }).join('\n')

const DUBBING_TYPE_LABELS = { major: 'מייג׳ור', independent: 'עצמאי', tv: 'טלוויזיה' }

// שדות לתצוגה במסך האישור לכל סוג פרויקט (מלבד קולנוע שיש לו בלוק ייעודי): [מפתח, תווית, פורמט]
const SIMPLE_FIELDS = {
  theater: [
    ['name', 'שם ההפקה'], ['amount', 'סכום כולל', money], ['theaterShowPrice', 'מחיר הצגה', money],
    ['theaterMonthlyRehearsal', 'חזרות — סכום חודשי', money], ['theaterRehearsalTotal', 'חזרות — סכום כולל', money],
    ['theaterPostRehearsal', 'מחיר חזרה בודדת (אחרי עלייה)', money], ['expectedDate', 'תאריך צפוי'], ['contractSignedDate', 'תאריך חתימת חוזה'], ['paymentTerms', 'תנאי תשלום'],
  ],
  commercial: [
    ['name', 'שם הקמפיין'], ['amount', 'סכום כולל', money], ['commercialClient', 'לקוח / מותג'],
    ['commercialPlatformList', 'פלטפורמות', v => (v || []).join(', ')], ['commercialShootDaysContract', 'ימי צילום בחוזה'],
    ['expectedDate', 'תאריך צפוי'], ['contractSignedDate', 'תאריך חתימת חוזה'], ['paymentTerms', 'תנאי תשלום'],
  ],
  dubbing: [
    ['name', 'שם הפרויקט'], ['amount', 'סכום כולל', money],
    ['dubbingProductionType', 'סוג הפקה', v => DUBBING_TYPE_LABELS[v] || v],
    ['dubbingFirstHourRate', 'שעה ראשונה', money], ['dubbingHalfHourRate', 'חצי שעה נוספת', money],
    ['dubbingSongBonus', 'תוספת שיר', money], ['dubbingTrailerFee', 'טריילר (קבוע)', money],
    ['dubbingFilmHourRate', 'סרט — תעריף לשעה', money], ['expectedDate', 'תאריך צפוי'], ['contractSignedDate', 'תאריך חתימת חוזה'], ['paymentTerms', 'תנאי תשלום'],
  ],
  lecture: [
    ['name', 'שם ההתקשרות'], ['amount', 'סכום כולל', money], ['lectureClient', 'גוף מזמין'], ['lectureEventType', 'סוג אירוע'],
    ['lectureCountContract', 'מספר אירועים מוסכם'], ['lectureEventDates', 'תאריכי אירועים', v => (v || []).join(', ')],
    ['lectureFeePerEvent', 'תשלום לאירוע (מידע בלבד — לא ממולא אוטומטית)', money], ['expectedDate', 'תאריך צפוי'], ['contractSignedDate', 'תאריך חתימת חוזה'], ['paymentTerms', 'תנאי תשלום'],
  ],
  other: [['name', 'שם'], ['amount', 'סכום', money], ['expectedDate', 'תאריך צפוי'], ['contractSignedDate', 'תאריך חתימת חוזה'], ['paymentTerms', 'תנאי תשלום']],
}

// בונה את מסך האישור: שורות (ערך + מקור + ציטוט), אזהרות ודוגמאות חישוב
export const buildScanReview = (result = {}, projectType = 'film', current = {}, opts = {}) => {
  const cites = result.citations && typeof result.citations === 'object' ? result.citations : {}
  // choices = בחירת המשתמש במסך האישור לכל תנאי "ללא תשלום": 'contract' (לפי הכתוב) או 'other' (סוכם אחרת — בתשלום)
  const ch = opts.choices || {}
  const rows = [], warnings = [], samples = []
  const row = (key, label, value, source, extra = {}) => rows.push({ key, label, value, source, quote: cites[key] || null, ...extra })

  if (projectType === 'film') {
    const T = resolveFilmTerms(result, current)
    if (has(result.name)) row('name', 'שם הפרויקט', result.name, 'contract')
    if (pos(result.amount)) row('amount', 'סכום החוזה', money(result.amount), 'contract', opts.hasSessions ? { note: 'כשיש ימים רשומים, סכום הפרויקט הוא סכום הימים' } : {})
    if (T.rate_fromContract) row('photoDayRate', 'תעריף יום צילום', money(T.rate), 'contract')
    else warnings.push(T.rate > 0 ? `לא נמצא תעריף יום צילום בחוזה — נשאר ${money(T.rate)} מהטופס.` : 'לא נמצא תעריף יום צילום בחוזה — יש להזין אותו ידנית כדי שהימים יחושבו.')
    row('baseShootHours', 'שעות ביום צילום (כלולות בתעריף)', `${fmtN(T.baseHours)} שעות`,
      T.baseSource === 'contract' ? 'contract' : T.baseSource === 'inferred' ? 'inferred' : 'default',
      T.baseSource === 'inferred' ? { note: 'החוזה לא מציין שעות יום במפורש — הוסק מהמדרגה הראשונה' } : {})
    row('overtimeHourlyRate', 'ערך שעה נוספת',
      T.hourly ? money(T.hourly) : (T.rate > 0 ? `${money(T.rate / T.baseHours)} (תעריף ÷ ${fmtN(T.baseHours)})` : `תעריף ÷ ${fmtN(T.baseHours)}`),
      T.hourly ? 'contract' : 'default')
    row('overtimeTiers', 'מדרגות שעות נוספות', describeTiers(T.tiers), T.tiersSource,
      T.tiersSource === 'default' && T.baseHours !== STANDARD_BASE_HOURS ? { note: `מדרגות שח״ם שהוזזו ל-${fmtN(T.baseHours)} שעות יום` } : {})
    row('rehearsalPct12', 'חזרה/מדידה — לכל בלוק שעתיים', `${T.rehearsalPct12}%`, T.rehearsalPct12Source)
    if (result.firstRehearsalUnpaid === true && ch.firstRehearsalUnpaid === 'other') {
      row('rehearsalPct3plus', 'חזרה/מדידה בודדת בפרויקט', 'ללא רצפה — כל חזרה לפי בלוקים של שעתיים (סוכם)', 'agreed')
    } else {
      row('rehearsalPct3plus', 'חזרה/מדידה בודדת בפרויקט', `${T.rehearsalPct3plus}%`, T.rehearsalPct3plusSource)
    }
    if (Array.isArray(result.scheduledPayments) && result.scheduledPayments.length) {
      row('scheduledPayments', 'לוח תשלומים (פעימות)',
        result.scheduledPayments.map(p => `${money(p.amount)}${p.dueDate ? ' עד ' + p.dueDate : ''}`).join(' · '), 'contract')
    }
    if (Array.isArray(result.plannedShootDates) && result.plannedShootDates.length) {
      row('plannedShootDates', 'ימי צילום מתוכננים', `${result.plannedShootDates.length} ימים`, 'contract')
    }
    if (has(result.expectedDate)) row('expectedDate', 'תאריך תשלום צפוי', result.expectedDate, 'contract')
    if (has(result.contractSignedDate)) row('contractSignedDate', 'תאריך חתימת חוזה', result.contractSignedDate, 'contract')
    if (has(result.paymentTerms) && String(result.paymentTerms).trim()) row('paymentTerms', 'תנאי תשלום', String(result.paymentTerms).trim(), 'contract')
    // תנאי חוזה שמשנים את החישוב: אורך יום שישי, וחזרה ראשונה / מדידות ללא תשלום (רק אם כתוב במפורש)
    if (pos(result.fridayBaseHours)) row('fridayBaseHours', 'שעות ביום שישי', `${fmtN(result.fridayBaseHours)} שעות`, 'contract')
    if (result.firstRehearsalUnpaid === true) {
      if (ch.firstRehearsalUnpaid === 'other') row('firstRehearsalUnpaid', 'חזרה ראשונה', 'בתשלום — סוכם אחרת מהחוזה', 'agreed', { note: 'החוזה הכתוב קובע ללא תשלום. לפי בחירתך כל החזרות ישולמו בבלוקים של שעתיים (שח״ם).' })
      else row('firstRehearsalUnpaid', 'חזרה ראשונה', 'ללא תשלום', 'contract')
    }
    if (result.fittingsUnpaid === true) {
      if (ch.fittingsUnpaid === 'other') row('fittingsUnpaid', 'מדידות', 'בתשלום — סוכם אחרת מהחוזה', 'agreed', { note: 'החוזה הכתוב קובע ללא תשלום. לפי בחירתך המדידות ישולמו כמו חזרה.' })
      else row('fittingsUnpaid', 'מדידות', 'ללא תשלום', 'contract')
    }
    if (opts.hasRehearsals) {
      const unpaidApplies = (result.firstRehearsalUnpaid === true && ch.firstRehearsalUnpaid !== 'other') || (result.fittingsUnpaid === true && ch.fittingsUnpaid !== 'other')
      const paidApplies = (result.firstRehearsalUnpaid === true && ch.firstRehearsalUnpaid === 'other') || (result.fittingsUnpaid === true && ch.fittingsUnpaid === 'other')
      if (unpaidApplies) warnings.push('יש כבר חזרות/מדידות רשומות בפרויקט — לפי החוזה הן ייחשבו ללא תשלום (הסכום שלהן יתאפס בשמירה).')
      if (paidApplies) warnings.push('יש כבר חזרות/מדידות רשומות בפרויקט — לפי בחירתך הן יחושבו מחדש בתשלום (הסכום שלהן יתעדכן בשמירה).')
    }
    validateTiers(T.tiers, T.baseHours).forEach(w => warnings.push(w))
    if (result.agentCommission || result.addVat) {
      warnings.push(`החוזה מזכיר ${[result.agentCommission ? 'עמלת סוכן' : null, result.addVat ? 'מע״מ' : null].filter(Boolean).join(' ו')} — לא מולא אוטומטית; סמן ידנית בטופס אם רלוונטי.`)
    }
    if (opts.hasSessions) warnings.push('יש כבר ימים רשומים בפרויקט — הם לא יחושבו מחדש. רק ימים חדשים יחושבו לפי תנאי החוזה.')
    if (result.scanVersion !== 2) warnings.push('שרת הסריקה בגרסה ישנה — מדרגות שעות נוספות ואחוזי חזרה לא נלקחו ממנו (הוא עלול להחזיר ערכי דוגמה) ונשארו לפי שח״ם; שעות היום וערך השעה לא נקראו. בדוק את התנאים ידנית מול החוזה.')
    if (T.rate > 0) {
      const opts2 = { baseHours: T.baseHours, hourlyRate: T.hourly }
      ;[T.baseHours, T.baseHours + 2, T.baseHours + 4].forEach(h => {
        const c = computePhotoDayAmount(h, T.rate, T.tiers, opts2)
        samples.push({ hours: h, total: c.total, lines: c.breakdown })
      })
    }
    return { rows, warnings, samples, terms: T }
  }

  const fields = SIMPLE_FIELDS[projectType] || SIMPLE_FIELDS.other
  fields.forEach(([key, label, fmt]) => {
    const v = result[key]
    const empty = v == null || v === '' || (Array.isArray(v) && v.length === 0)
    if (!empty) row(key, label, fmt ? fmt(v) : String(v), 'contract')
  })
  if (Array.isArray(result.scheduledPayments) && result.scheduledPayments.length) {
    row('scheduledPayments', 'לוח תשלומים (פעימות)', result.scheduledPayments.map(p => `${money(p.amount)}${p.dueDate ? ' עד ' + p.dueDate : ''}`).join(' · '), 'contract')
  }
  if (Array.isArray(result.plannedShootDates) && result.plannedShootDates.length) {
    row('plannedShootDates', 'ימי עבודה מתוכננים', `${result.plannedShootDates.length} ימים`, 'contract')
  }
  if (rows.length === 0) warnings.push('לא נמצאו בחוזה נתונים שאפשר למלא אוטומטית.')
  if (projectType === 'dubbing') warnings.push('תנאים שלא נמצאו בחוזה נשארים לפי ברירת המחדל שבטופס (שח״ם).')
  if (result.scanVersion !== 2) warnings.push('שרת הסריקה בגרסה ישנה — ייתכן שחלק מהשדות לא נקראו. בדוק ידנית.')
  return { rows, warnings, samples, terms: null }
}

// ── החלת תוצאת הסריקה על הטופס (אחרי אישור המשתמש) ──
// מחזיר טופס חדש. שדות שלא הוחזרו (null) לא נוגעים — נשארים כפי שהם (ברירת מחדל שח"ם / מה שהוזן).
export const applyScanResult = (prev, result, projectType, { platforms = [], now = Date.now(), choices = {} } = {}) => {
  const u = { ...prev }
  if (has(result.name)) u.name = result.name
  if (result.amount != null && num(result.amount) != null) u.amount = result.amount
  if (has(result.expectedDate)) u.expectedDate = result.expectedDate
  if (has(result.notes)) u.notes = result.notes
  // תאריך חתימה (רק בפורמט תקין YYYY-MM-DD) ותנאי תשלום — שדות ייעודיים בהכנסה, לא רק בהערות. null/ריק לא דורס ערך קיים.
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(result.contractSignedDate || ''))) u.contractSignedDate = result.contractSignedDate
  if (has(result.paymentTerms) && String(result.paymentTerms).trim()) u.paymentTerms = String(result.paymentTerms).trim()
  // agentCommission ו-addVat נשארים ידניים — לא ממלאים מהחוזה

  if (projectType === 'film') {
    const T = resolveFilmTerms(result, prev)
    if (T.rate_fromContract) u.photoDayRate = T.rate
    u.baseHours = T.baseHours
    u.overtimeTiers = T.tiers
    if (T.hourly) u.overtimeHourlyRate = T.hourly
    // תנאים שמשנים את החישוב — רק משרת סריקה חדש (scanVersion 2) ורק כשהחוזה כותב זאת במפורש
    if (result.scanVersion === 2) {
      if (pos(result.fridayBaseHours)) u.fridayBaseHours = Number(result.fridayBaseHours)
      // חזרה ראשונה / מדידות ללא תשלום: החלטת המשתמש גוברת על החוזה הכתוב ונשמרת בהכנסה (termOverrides).
      // סריקה חוזרת לעולם לא דורסת החלטה קיימת, אלא אם המשתמש בחר אחרת במסך האישור.
      const ov = { ...(prev.termOverrides && typeof prev.termOverrides === 'object' ? prev.termOverrides : {}) }
      ;['firstRehearsalUnpaid', 'fittingsUnpaid'].forEach(k => {
        if (result[k] !== true) return
        const choice = choices[k]
        if (choice === 'other') { u[k] = false; ov[k] = true }
        else if (choice === 'contract') { u[k] = true; delete ov[k] }
        else if (!ov[k]) u[k] = true
      })
      // "סוכם אחרת" לחזרה הראשונה: כל החזרות לפי בלוקים של שעתיים, בלי רצפת 30% לחזרה בודדת
      if (result.firstRehearsalUnpaid === true && choices.firstRehearsalUnpaid === 'other') u.rehearsalNoSingleFloor = true
      if (Object.keys(ov).length || prev.termOverrides) u.termOverrides = ov
    }
    if (T.rehearsalPct12Source === 'contract') u.rehearsalPct12 = T.rehearsalPct12
    if (T.rehearsalPct3plusSource === 'contract') u.rehearsalPct3plus = T.rehearsalPct3plus
  }
  if (projectType === 'theater') {
    ;['theaterShowPrice', 'theaterMonthlyRehearsal', 'theaterRehearsalTotal', 'theaterPostRehearsal']
      .forEach(k => { if (num(result[k]) != null) u[k] = result[k] })
  }
  if (projectType === 'commercial') {
    if (has(result.commercialClient)) u.commercialClient = result.commercialClient
    if (Array.isArray(result.commercialPlatformList)) u.commercialPlatformList = result.commercialPlatformList.filter(p => platforms.includes(p))
    if (num(result.commercialShootDaysContract) != null) u.commercialShootDaysContract = result.commercialShootDaysContract
  }
  if (projectType === 'dubbing') {
    if (DUBBING_TYPE_LABELS[result.dubbingProductionType]) u.dubbingProductionType = result.dubbingProductionType
    ;['dubbingFirstHourRate', 'dubbingHalfHourRate', 'dubbingSongBonus', 'dubbingTrailerFee', 'dubbingFilmHourRate']
      .forEach(k => { if (pos(result[k]) != null) u[k] = result[k] })
  }
  if (projectType === 'lecture') {
    if (has(result.lectureClient)) u.lectureClient = result.lectureClient
    if (has(result.lectureEventType)) u.lectureEventType = result.lectureEventType
    const n = pos(result.lectureCountContract) || (Array.isArray(result.lectureEventDates) ? result.lectureEventDates.length : 0)
    if (n > 0) {
      const dates = Array.isArray(result.lectureEventDates) ? result.lectureEventDates : []
      const times = Array.isArray(result.lectureEventTimes) ? result.lectureEventTimes : []
      const locs = Array.isArray(result.lectureEventLocations) ? result.lectureEventLocations : []
      u.lectureCountContract = n
      u.lectureEventDates = Array.from({ length: Math.min(n, 30) }, (_, i) => dates[i] || '')
      u.lectureEventTimes = Array.from({ length: Math.min(n, 30) }, (_, i) => times[i] || '')
      u.lectureEventLocations = Array.from({ length: Math.min(n, 30) }, (_, i) => locs[i] || '')
    }
  }
  // פעימות וימי צילום מהחוזה — רק אם אין כבר קיימים
  if (Array.isArray(result.scheduledPayments) && result.scheduledPayments.length && !(prev.scheduledPayments || []).length) {
    u.scheduledPayments = result.scheduledPayments
      .filter(p => p && p.amount != null)
      .map((p, i) => ({ id: 'scp' + (now + i), amount: Number(p.amount) || 0, dueDate: p.dueDate || '' }))
  }
  if (Array.isArray(result.plannedShootDates) && result.plannedShootDates.length && !(prev.plannedShootDates || []).length) {
    u.plannedShootDates = result.plannedShootDates
      .filter(d => d && d.date)
      .map((d, i) => ({ id: 'wd' + (now + i), date: d.date, startTime: d.startTime || null, endTime: d.endTime || null, location: d.location || null }))
  }
  return u
}
