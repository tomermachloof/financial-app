// חישובי סכומים של הכנסות עתידיות — מקור אמת יחיד לכל האפליקציה (מאגר, עמוד הכנסות, דשבורד, לוח שנה).
//
// הפרויקט מתנהל ב"בסיס". מה שבפועל נכנס לבנק = בסיס × (1 − 15% אם יש עמלת סוכן) × (1 + 18% אם יש מע״מ).
// הבסיס הוא מה שהפרויקט "שווה"; הבנק רואה את הסכום אחרי שהסוכן לוקח את חלקו ואחרי שמע״מ נוסף.

export const getFactors = (item) => {
  const isUSD = item?.currency === 'USD'
  if (isUSD) return { commission: 1, vat: 1 }
  return {
    commission: item?.agentCommission ? 0.85 : 1,
    vat:        item?.addVat          ? 1.18 : 1,
  }
}

// ממיר סכום בבסיס הפרויקט לסכום שבפועל יגיע לבנק
export const baseToBank = (item, base) => {
  const { commission, vat } = getFactors(item)
  return Math.round(base * commission * vat * 100) / 100
}

// ממיר סכום שהגיע לבנק לחלק ה"בסיס" שלו (שמקזז את יתרת הפרויקט)
export const bankToBase = (item, bank) => {
  const { commission, vat } = getFactors(item)
  return Math.round((bank / commission / vat) * 100) / 100
}

// יתרת הפרויקט שעוד לא התקבלה (בבסיס) = סכום הפרויקט פחות תשלומים חלקיים/פעימות שכבר זוכו בחשבון.
// תשלומים לא מקוזזים מפריט "תשלום"/שלילי.
export const incomeRemainingBase = (item) => {
  const total = item?.amount || 0
  if (item?.isPayment || total <= 0) return total
  const paid = (item.payments || []).reduce((s, p) => s + (p.amount || 0), 0)
  return Math.max(0, Math.round((total - paid) * 100) / 100)
}

// האם הפריט הוא תשלום יוצא ולא הכנסה (אותו כלל כמו בדשבורד)
export const isOutgoingIncomeItem = (f) =>
  !!(f?.isPayment || (f?.amount || 0) < 0 || f?.name?.startsWith('החזר ל'))

// ── מיון וקיבוץ רשימת ההכנסות לפי חודש ──

const MONTHS_HE = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר']
export const monthLabel = (ym) => {
  const [y, m] = String(ym).split('-')
  return MONTHS_HE[Number(m) - 1] ? `${MONTHS_HE[Number(m) - 1]} ${y}` : ym
}

// תאריך מקומי כ-YYYY-MM-DD (לא toISOString — שמחזיר UTC ובישראל נותן "אתמול" בשעות הלילה המוקדמות)
export const localDateStr = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

// ממתינות: לפי תאריך צפוי עולה (הקרוב/המאוחר ביותר קודם), בלי תאריך — בסוף. שהתקבלו: לפי תאריך קבלה, החדש ראשון.
// המיון יציב: פריטים עם אותו תאריך נשארים בסדר המקורי.
export const sortIncomeItems = (items) => {
  const pendingList = items.filter(f => f.status !== 'received')
  const receivedList = items.filter(f => f.status === 'received')
  pendingList.sort((a, b) => {
    const da = a.expectedDate, db = b.expectedDate
    if (da && db) return da.localeCompare(db)
    if (da) return -1
    if (db) return 1
    return 0
  })
  receivedList.sort((a, b) => String(b.receivedDate || '').localeCompare(String(a.receivedDate || '')))
  return [...pendingList, ...receivedList]
}

// מקבץ רשימה ממוינת לקבוצות: באיחור / חודש / ללא תאריך. לכל קבוצה ממתינה — סכום צפוי לבנק.
// withStatus=true (תצוגת "הכל") מוסיף לכותרת אם הקבוצה ממתינה או שהתקבלה.
export const groupIncomeSections = (sortedItems, { todayStr = localDateStr(), withStatus = false } = {}) => {
  const sections = []
  sortedItems.forEach(f => {
    let key, title
    if (f.status === 'received') {
      const ym = f.receivedDate ? String(f.receivedDate).slice(0, 7) : ''
      key = 'r|' + ym
      title = (withStatus ? 'התקבל · ' : '') + (ym ? monthLabel(ym) : 'ללא תאריך')
    } else if (f.expectedDate && f.expectedDate < todayStr) {
      key = 'p|overdue'
      title = '⚠️ באיחור'
    } else if (f.expectedDate) {
      const ym = f.expectedDate.slice(0, 7)
      key = 'p|' + ym
      title = (withStatus ? 'ממתין · ' : '') + monthLabel(ym)
    } else {
      key = 'p|none'
      title = (withStatus ? 'ממתין · ' : '') + 'ללא תאריך'
    }
    let s = sections[sections.length - 1]
    if (!s || s.key !== key) { s = { key, title, items: [], pending: f.status !== 'received', totalBank: 0 }; sections.push(s) }
    s.items.push(f)
    if (f.status !== 'received' && !isOutgoingIncomeItem(f) && f.currency !== 'USD') {
      s.totalBank += baseToBank(f, incomeRemainingBase(f))
    }
  })
  sections.forEach(s => { s.totalBank = Math.round(s.totalBank * 100) / 100 })
  return sections
}
