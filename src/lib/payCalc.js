// חישובי שכר — פונקציות טהורות (בלי React), משותפות לעמוד ההכנסות ולדוח לסוכנות.
//
// עיקרון: ברירת המחדל היא כללי שח"ם (יום של 10 שעות; שעות נוספות 11–12 ב-125%, 13–14 ב-150%,
// 15 ומעלה ב-200%; ערך שעה = תעריף היום ÷ שעות היום). חוזה שקובע אחרת עוקף — ורק הוא:
//   • baseHours   — כמה שעות כולל תעריף יום הצילום לפי החוזה (ברירת מחדל 10). שעות נוספות נספרות רק אחריהן.
//   • hourlyRate  — ערך שעה קבוע אם החוזה קובע כזה (ברירת מחדל: תעריף היום ÷ baseHours).
//   • tiers       — מדרגות שעות נוספות (fromHour = מספר השעה ביום, למשל 13 = השעה ה-13 ואילך).

export const STANDARD_BASE_HOURS = 10

// מדרגות שח"ם לברירת מחדל (ליום של 10 שעות)
// "fromHour: 11" = מהשעה ה-11 ואילך — כלומר ברגע שהשעות המצטברות עוברות את 10
export const DEFAULT_OT_TIERS = [
  { fromHour: 11, pct: 125 },
  { fromHour: 13, pct: 150 },
  { fromHour: 15, pct: 200 },
]

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

// מספר לתצוגה בלי אפסים מיותרים: 250 → "250", 277.75 → "277.75"
const fmtNum = (n) => String(round2(n))

// עיגול כלפי מעלה לרבע שעה (0.25). 10.1 → 10.25, 10.26 → 10.5
export const roundUpQuarter = (h) => {
  const n = Number(h)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.ceil(n * 4) / 4
}

// הפרש בין שני "HH:MM" בשעות עשרוניות. אם הסיום קטן מההתחלה — מניח שהסיום ביום שאחרי.
export const timeDiffHours = (start, end) => {
  if (!start || !end) return 0
  const [sh, sm] = String(start).split(':').map(Number)
  const [eh, em] = String(end).split(':').map(Number)
  if (Number.isNaN(sh) || Number.isNaN(eh)) return 0
  let diff = (eh + (em || 0) / 60) - (sh + (sm || 0) / 60)
  if (diff < 0) diff += 24
  return diff
}

const effectiveBaseHours = (baseHours) => {
  const b = Number(baseHours)
  return Number.isFinite(b) && b > 0 ? b : STANDARD_BASE_HOURS
}

// הזזת מדרגות כשמשנים את שעות היום: יום של 12 שעות במקום 10 → כל מדרגה מתחילה 2 שעות מאוחר יותר
export const shiftTiers = (tiers, delta) =>
  (tiers || []).map(t => ({ ...t, fromHour: (Number(t.fromHour) || 0) + delta }))

// אזהרות על מדרגות שלא מתיישבות עם שעות היום — כדי שלא ייווצר חישוב שגוי בשקט
export const validateTiers = (tiers, baseHours) => {
  const B = effectiveBaseHours(baseHours)
  const list = (tiers || [])
    .map(t => ({ from: Number(t.fromHour) || 0, pct: Number(t.pct) || 0 }))
    .filter(t => t.pct > 0)
    .sort((a, b) => a.from - b.from)
  const warnings = []
  if (list.some(t => t.from - 1 < B)) {
    warnings.push(`יש מדרגה שמתחילה בתוך ${fmtNum(B)} שעות היום (השעה ה-${fmtNum(B)} ומטה) — היא לא תחושב. שעות נוספות מתחילות מהשעה ה-${fmtNum(B + 1)}.`)
  }
  const valid = list.filter(t => t.from - 1 >= B)
  if (valid.length > 0 && valid[0].from - 1 > B) {
    warnings.push(`המדרגה הראשונה מתחילה רק בשעה ${fmtNum(valid[0].from)} — השעות ${fmtNum(B + 1)}–${fmtNum(valid[0].from - 1)} לא ישולמו כשעות נוספות.`)
  }
  return warnings
}

// ── יום שישי: חוזים רבים קובעים אורך יום קצר יותר ביום שישי ("ביום ו' 10 שעות") ──
// התאריך נקרא לפי אזור הזמן המקומי (בלי הסטות UTC).
export const isFridayDate = (dateStr) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''))
  if (!m) return false
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay() === 5
}

// תנאי החישוב של יום צילום לפי התאריך שלו.
//   • יום רגיל: שעות היום מהחוזה (baseHours), המדרגות כפי שהן.
//   • יום שישי, כשהחוזה קבע אורך יום שישי (fridayBaseHours): שעות היום = אורך יום שישי, והמדרגות זזות בהפרש
//     (יום רגיל 12 ויום שישי 10 → המדרגות 13/15/17 הופכות ל-11/13/15). ערך שעה = תעריף ÷ שעות אותו יום,
//     אלא אם החוזה קבע ערך שעה קבוע (hourlyRate) — אז הוא נשאר.
// בלי אורך יום שישי בחוזה — כל הימים זהים.
export const photoDayTermsForDate = ({ date, baseHours, fridayBaseHours, hourlyRate, tiers }) => {
  const B = effectiveBaseHours(baseHours)
  const baseTiers = Array.isArray(tiers) ? tiers : DEFAULT_OT_TIERS
  const F = Number(fridayBaseHours)
  if (isFridayDate(date) && Number.isFinite(F) && F > 0 && F !== B) {
    return { baseHours: F, hourlyRate: hourlyRate ?? null, tiers: shiftTiers(baseTiers, F - B), friday: true }
  }
  return { baseHours: B, hourlyRate: hourlyRate ?? null, tiers: baseTiers, friday: false }
}

// חישוב סכום יום צילום לפי שעות העבודה, תעריף היום, מדרגות ושעות היום לפי החוזה.
// מחזיר { baseAmt, overtimeAmt, total, breakdown: [{ label, amount }], baseHours, hourlyBase, hours }
// כל שורה וכל סכום מעוגלים לאגורה, והסה"כ הוא סכום השורות — כך שהפירוט תמיד מסתכם בדיוק.
export const computePhotoDayAmount = (workHours, rate, tiers, opts = {}) => {
  const hours = roundUpQuarter(workHours)
  const r = Number(rate) || 0
  const B = effectiveBaseHours(opts.baseHours)
  const hourlyOverride = Number(opts.hourlyRate) > 0 ? Number(opts.hourlyRate) : null
  const hourlyBase = hourlyOverride != null ? hourlyOverride : (r > 0 ? r / B : 0)
  if (hours <= 0 || r <= 0) {
    return { baseAmt: 0, overtimeAmt: 0, total: 0, breakdown: [], baseHours: B, hourlyBase, hours }
  }

  const baseAmt = round2(r)
  const breakdown = [{ label: `יום בסיס (עד ${fmtNum(B)} שעות)`, amount: baseAmt }]

  if (hours <= B) {
    return { baseAmt, overtimeAmt: 0, total: baseAmt, breakdown, baseHours: B, hourlyBase, hours }
  }

  // ממיר מדרגות (fromHour כפי שהמשתמש רואה) לסף שעות מצטבר: "fromHour: 11" → מתחיל אחרי 10 שעות.
  // מדרגה שמתחילה בתוך שעות הבסיס לא נספרת (ראה validateTiers — האזהרה מוצגת בטופס).
  const sortedTiers = [...(tiers || [])]
    .map(t => ({ startAcc: (Number(t.fromHour) || 0) - 1, pct: Number(t.pct) || 0 }))
    .filter(t => t.startAcc >= B && t.pct > 0)
    .sort((a, b) => a.startAcc - b.startAcc)

  let overtimeAmt = 0

  if (sortedTiers.length === 0) {
    // בלי מדרגות — שעות נוספות בערך שעה רגיל (100%)
    const extra = hours - B
    const amt = round2(extra * hourlyBase)
    overtimeAmt = amt
    breakdown.push({ label: `שעות נוספות: ${fmtNum(extra)} × ₪${fmtNum(hourlyBase)}`, amount: amt })
    return { baseAmt, overtimeAmt, total: round2(baseAmt + overtimeAmt), breakdown, baseHours: B, hourlyBase, hours }
  }

  for (let i = 0; i < sortedTiers.length; i++) {
    const start = sortedTiers[i].startAcc
    const end = i + 1 < sortedTiers.length ? sortedTiers[i + 1].startAcc : Infinity
    if (hours <= start) break
    const hoursInRange = Math.min(hours, end) - start
    if (hoursInRange <= 0) continue
    const rangeAmt = round2(hoursInRange * hourlyBase * (sortedTiers[i].pct / 100))
    overtimeAmt = round2(overtimeAmt + rangeAmt)
    // התווית מציגה את השעות שבאמת עבדו בטווח (למשל "שעה 13" / "שעות 13–14" / "שעות 15–17"), לא את כל טווח המדרגה
    const upper = Math.min(hours, end)
    const from = start + 1
    const to = Number.isInteger(upper) ? upper : Math.ceil(upper)
    const hoursText = from >= to ? `שעה ${fmtNum(to)}` : `שעות ${fmtNum(from)}–${fmtNum(to)}`
    breakdown.push({ label: `${hoursText}: ${fmtNum(hoursInRange)} × ₪${fmtNum(hourlyBase)} × ${sortedTiers[i].pct}%`, amount: rangeAmt })
  }

  return { baseAmt, overtimeAmt, total: round2(baseAmt + overtimeAmt), breakdown, baseHours: B, hourlyBase, hours }
}

// חישוב שכר חזרה/מדידה (קולנוע/טלוויזיה) — לפי שח״ם.
// pct12   = אחוז לכל בלוק של עד שעתיים (ברירת מחדל 15%).
// pct3plus = רצפת אחוז לחזרה *בודדת* בכל הפרויקט (ברירת מחדל 30%, עד 4 שעות).
// isSingle = האם זו החזרה/מדידה היחידה בפרויקט.
//   • בודדת: 30% עד 4 שעות; מעבר ל-4 שעות ממשיך 15% לכל בלוק שעתיים נוסף.
//   • שתיים ומעלה: כל אחת = 15% לכל בלוק של עד שעתיים (≤2ש'=15%, ≤4ש'=30%, ≤6ש'=45%...).
export const computeRehearsalAmount = (hours, rate, pct12, pct3plus, isSingle = false) => {
  const h = roundUpQuarter(hours)
  const r = Number(rate) || 0
  if (h <= 0 || r <= 0) return { total: 0, breakdown: [] }
  const pct12n = Number(pct12) || 15   // אחוז לכל בלוק שעתיים
  const pct3n  = Number(pct3plus) || 30 // רצפת אחוז לחזרה בודדת
  const blocks = Math.ceil(h / 2)
  const blocksPct = blocks * pct12n
  const breakdown = []
  let pct
  if (isSingle && pct3n > blocksPct) {
    pct = pct3n
    breakdown.push({ label: `חזרה בודדת בפרויקט (עד 4 שעות): ₪${r} × ${pct3n}%`, amount: r * pct3n / 100 })
  } else {
    pct = blocksPct
    breakdown.push({ label: `${blocks} × בלוק שעתיים: ₪${r} × ${pct12n}%`, amount: r * blocksPct / 100 })
  }
  return { total: r * pct / 100, breakdown }
}

// ── שחזור פירוט החישוב של יום צילום שנשמר (לתצוגה ולדוח לסוכנות) ──

// השעות שלפיהן חושב היום: נסיעות (דלת לדלת) או שעות צילום; עקיפה ידנית של שעות גוברת
export const sessionCalcHours = (ws) => {
  if (!ws) return 0
  if (ws.useTravelForCalc && ws.travelHours) return roundUpQuarter(ws.travelHours)
  if (ws.workHours != null && ws.workHours !== '') return roundUpQuarter(ws.workHours)
  if (ws.shootStart && ws.shootEnd) return roundUpQuarter(timeDiffHours(ws.shootStart, ws.shootEnd))
  return 0
}

// מחזיר { hours, baseHours, lines: [{label, amount}], total } או null אם אי אפשר לשחזר בוודאות.
// ימים חדשים שומרים את הפירוט עצמו (ws.breakdown). ימים ישנים — משחזרים מהתעריף/מדרגות שנשמרו
// ומציגים רק אם התוצאה תואמת בדיוק את הסכום שנשמר (כדי לא להציג פירוט שגוי).
export const describePhotoDayCalc = (ws) => {
  if (!ws || ws.type !== 'יום צילום' || ws.manualMode) return null
  const hours = ws.hoursForCalc != null ? Number(ws.hoursForCalc) : sessionCalcHours(ws)
  if (Array.isArray(ws.breakdown) && ws.breakdown.length > 0) {
    const total = round2(ws.breakdown.reduce((s, l) => s + (Number(l.amount) || 0), 0))
    return { hours, baseHours: effectiveBaseHours(ws.baseHoursUsed), lines: ws.breakdown, total }
  }
  const rate = Number(ws.photoDayRateUsed) || 0
  if (!(rate > 0) || !(hours > 0) || !Array.isArray(ws.tiersUsed)) return null
  const calc = computePhotoDayAmount(hours, rate, ws.tiersUsed, { baseHours: ws.baseHoursUsed, hourlyRate: ws.hourlyRateUsed })
  if (Math.abs(calc.total - (Number(ws.amount) || 0)) > 0.05) return null
  return { hours: calc.hours, baseHours: calc.baseHours, lines: calc.breakdown, total: calc.total }
}

// ── חוזה מסחרי (קמפיין): מכסת ימי עבודה, אורך יום עבודה, שעה חורגת ויום נוסף ──
// בחוזה מסחרי הסכום קבוע מראש והרישומים הם תיעוד. כאן מחושבות רק התוספות שהחוזה מזכה בהן (לפני מע״מ):
//   • שעות מעבר לאורך יום העבודה — לפי רבעי שעה; יום עבודה נמדד מתחילת עבודה (כולל איפור ושיער) עד סיום, בלי נסיעות.
//   • ימי עבודה מעבר למכסה — מחיר קבוע ליום. סטילס ווידאו נספרים יחד; כמה רישומים באותו תאריך = יום אחד.
export const isCommercialShootType = (t) => t === 'צילום' || t === 'סטילס'

// שעות העבודה של רישום (רבעי שעה) — null אם חסרה שעת התחלה או סיום
export const commercialSessionHours = (s) => {
  if (!s || !s.shootStart || !s.shootEnd) return null
  const h = roundUpQuarter(timeDiffHours(s.shootStart, s.shootEnd))
  return h > 0 ? h : null
}

const posNum = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0 }

// תנאי החוזה המסחרי מתוך הכנסה / טופס
export const commercialTermsFrom = (src) => ({
  quota: posNum(src && src.commercialShootDaysContract),
  dayHours: posNum(src && src.commercialDayHours),
  overtimeRate: posNum(src && src.commercialOvertimeRate),
  extraDayRate: posNum(src && src.commercialExtraDayRate),
})

const COMMERCIAL_CALC_KEYS = ['commercialDateHours', 'commercialOvertimeHours', 'commercialOvertimeAmount', 'commercialExtraDay', 'commercialExtraDayAmount']

// חישוב-מחדש של התוספות ברישומי צילום/סטילס. פונקציה טהורה: מחזירה את אותו מערך אם אין שינוי.
// התוספות נשמרות על הרישום הראשון של כל תאריך. בלי תנאי חוזה — לא נוגע ברישומים (ומנקה רק שדות חישוב ישנים).
export const applyCommercialDays = (sessions, terms) => {
  const list = Array.isArray(sessions) ? sessions : []
  const t = terms || {}
  const overtimeOn = t.dayHours > 0 && t.overtimeRate > 0
  const extraOn = t.quota > 0 && t.extraDayRate > 0
  const patch = new Map()   // אינדקס רישום → שדות חדשים (רק לרישום הראשון בכל תאריך)
  if (overtimeOn || extraOn) {
    const groups = new Map()
    list.forEach((s, i) => {
      if (!s || !isCommercialShootType(s.type)) return
      const key = s.date ? 'd' + s.date : 'u' + i
      if (!groups.has(key)) groups.set(key, { date: s.date || null, idxs: [] })
      groups.get(key).idxs.push(i)
    })
    const ordered = [...groups.values()].sort((a, b) => {
      if (!a.date && !b.date) return a.idxs[0] - b.idxs[0]
      if (!a.date) return 1
      if (!b.date) return -1
      return a.date.localeCompare(b.date) || a.idxs[0] - b.idxs[0]
    })
    ordered.forEach((g, rank) => {
      let total = 0
      g.idxs.forEach(i => { total += commercialSessionHours(list[i]) || 0 })
      const f = {}
      if (t.dayHours > 0 && total > 0) f.commercialDateHours = round2(total)
      const over = overtimeOn ? Math.max(0, round2(total - t.dayHours)) : 0
      if (over > 0) { f.commercialOvertimeHours = over; f.commercialOvertimeAmount = round2(over * t.overtimeRate) }
      if (extraOn && rank >= t.quota) { f.commercialExtraDay = true; f.commercialExtraDayAmount = round2(t.extraDayRate) }
      patch.set(g.idxs[0], f)
    })
  }
  let changed = false
  const out = list.map((s, i) => {
    if (!s || !isCommercialShootType(s.type)) return s
    const want = patch.get(i) || {}
    const same = COMMERCIAL_CALC_KEYS.every(k => (s[k] === undefined ? undefined : s[k]) === (want[k] === undefined ? undefined : want[k]))
    if (same) return s
    changed = true
    const next = { ...s }
    COMMERCIAL_CALC_KEYS.forEach(k => { delete next[k] })
    return { ...next, ...want }
  })
  return changed ? out : list
}

// סיכום התוספות של כל הרישומים (לפני מע״מ)
export const commercialExtrasSummary = (sessions) => {
  let overtimeHours = 0, overtimeAmount = 0, extraDays = 0, extraDaysAmount = 0
  ;(Array.isArray(sessions) ? sessions : []).forEach(s => {
    if (!s) return
    overtimeHours += Number(s.commercialOvertimeHours) || 0
    overtimeAmount += Number(s.commercialOvertimeAmount) || 0
    if (s.commercialExtraDay) { extraDays += 1; extraDaysAmount += Number(s.commercialExtraDayAmount) || 0 }
  })
  return {
    overtimeHours: round2(overtimeHours), overtimeAmount: round2(overtimeAmount),
    extraDays, extraDaysAmount: round2(extraDaysAmount),
    total: round2(overtimeAmount + extraDaysAmount),
  }
}

// כמה ימי צילום נוצלו מהמכסה: צילום וסטילס יחד; כמה רישומים באותו תאריך = יום אחד; רישום בלי תאריך נספר לעצמו
export const commercialShootDaysUsed = (sessions) => {
  const dates = new Set()
  let undated = 0
  ;(Array.isArray(sessions) ? sessions : []).forEach(s => {
    if (!s || !isCommercialShootType(s.type)) return
    if (s.date) dates.add(s.date); else undated++
  })
  return dates.size + undated
}
