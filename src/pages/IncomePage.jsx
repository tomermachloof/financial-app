import { isIlsAccount } from '../utils/currencies'
import { useState, useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import useStore from '../store/useStore'
import { baseToBank, incomeRemainingBase, isOutgoingIncomeItem } from '../lib/incomeMath'
import { makeFileEntry, makePulseInvoice, getFileBody, pulseInvoiceEntry, pulseHasInvoice } from '../lib/cloudFiles'
import Modal, { Field, Input, Select, Textarea, SaveButton, DeleteButton } from '../components/Modal'
import TimePicker from '../components/TimePicker'
import Backdrop from '../components/Backdrop'
import PartialPaymentModal from '../components/PartialPaymentModal'
import { exportIncomeReport, buildReportSummaryText, projectStartDate } from '../lib/exportIncomeReport'
import {
  DEFAULT_OT_TIERS, STANDARD_BASE_HOURS, roundUpQuarter, timeDiffHours,
  computePhotoDayAmount, computeRehearsalAmount, shiftTiers, validateTiers, describePhotoDayCalc, photoDayTermsForDate,
  applyCommercialDays, commercialTermsFrom, commercialShootDaysUsed, commercialExtrasSummary, commercialSessionHours, isCommercialShootType,
} from '../lib/payCalc'
import { calcDistanceFromHome } from '../lib/distanceCalc'
import { analyzeContractDoc } from '../lib/analyzeContractDoc'
import { buildScanReview, applyScanResult } from '../lib/contractScan'
import { formatILS, formatDate, daysUntil, urgencyClass, urgencyLabel } from '../utils/formatters'

// ── Ka-ching coin sound ──────────────────────────────────────────────
function playKaching() {
  try {
    const audio = new Audio(import.meta.env.BASE_URL + 'sounds/ksjsbwuil-cash-register-1-513922.mp3')
    audio.volume = 1.0
    audio.play().catch(() => {})
  } catch {}
}

// ── Helpers: time and amount calculations ────────────────────────────

// Round up to nearest quarter hour (0.25). 10.1 → 10.25, 10.26 → 10.5
// Offset a 'HH:MM' time by whole hours (can be negative). Returns null if input invalid.
// Used to suggest smart default hints in the time picker (e.g. shoot end = start + 9).
const offsetTime = (hhmm, hourDelta) => {
  if (!hhmm || !/^\d{1,2}:\d{2}$/.test(hhmm)) return null
  const [h, m] = hhmm.split(':').map(Number)
  let total = h + Number(hourDelta)
  if (total < 0) total += 24
  if (total >= 24) total -= 24
  const hh = String(Math.floor(total)).padStart(2, '0')
  const mm = String(m).padStart(2, '0')
  return `${hh}:${mm}`
}

// Format a decimal hours value nicely: 10.25 → "10:15", 10.5 → "10:30"
const fmtHoursHM = (h) => {
  const n = Number(h) || 0
  const hours = Math.floor(n)
  const mins = Math.round((n - hours) * 60)
  return `${hours}:${String(mins).padStart(2, '0')}`
}

// חזרה ומדידה נחשבות אותו דבר לחוק — נספרות יחד ומשפיעות זו על זו. הסוג לתיעוד בלבד.
const isRehearsalType = (s) => !!s && (s.type === 'חזרות' || s.type === 'מדידות')
const countRehearsals = (sessions) =>
  (Array.isArray(sessions) ? sessions : []).filter(isRehearsalType).length

// חישוב-מחדש של סכומי כל החזרות/מדידות לפי מספרן הכולל בפרויקט (בודדת=30% / מרובה=15% לבלוק).
// משתמש בערכים השמורים בכל session. לא נוגע ב-manualMode. מחזיר מערך חדש.
// אילו חזרות/מדידות הן "ללא תשלום לפי החוזה": כל המדידות (אם fittingsUnpaid) והחזרה *הראשונה* (אם firstRehearsalUnpaid).
// "ראשונה" נקבעת לפי תאריך (בלי תאריך — אחרונה; בשוויון — לפי סדר ההכנסה), ולא לפי סדר ההקלדה.
// flags = הטופס/ההכנסה (קורא firstRehearsalUnpaid, fittingsUnpaid, ובחישוב-מחדש גם rehearsalNoSingleFloor).
const rehearsalUnpaidIds = (sessions, flags = {}) => {
  const list = Array.isArray(sessions) ? sessions : []
  const ids = new Set()
  if (flags.fittingsUnpaid) list.forEach(s => { if (s.type === 'מדידות') ids.add(s.id) })
  if (flags.firstRehearsalUnpaid) {
    const reh = list.map((s, i) => ({ s, i })).filter(x => x.s.type === 'חזרות')
      .sort((a, b) => String(a.s.date || '9999-99-99').localeCompare(String(b.s.date || '9999-99-99')) || a.i - b.i)
    if (reh.length) ids.add(reh[0].s.id)
  }
  return ids
}
const recomputeRehearsals = (sessions, flags = {}) => {
  const list = Array.isArray(sessions) ? sessions : []
  const single = countRehearsals(list) === 1 && !flags.rehearsalNoSingleFloor
  const unpaidIds = rehearsalUnpaidIds(list, flags)
  return list.map(s => {
    if (isRehearsalType(s) && !s.manualMode) {
      if (unpaidIds.has(s.id)) return { ...s, amount: 0, unpaidByContract: true }
      const calc = computeRehearsalAmount(s.hours, s.photoDayRateUsed, s.pct12Used, s.pct3plusUsed, single)
      const { unpaidByContract, ...rest } = s
      return { ...rest, amount: calc.total }
    }
    return s
  })
}

// מסחרי: תוספות לפי חוזה (שעות חורגות, ימים מעבר למכסה) — נשמרות ברישומים כתמונת מצב, כמו בחזרות.
// בלי תנאי חוזה בהכנסה (או בפרויקט שאינו מסחרי) — הרישומים נשארים בדיוק כמות שהם.
const recomputeCommercial = (sessions, f) =>
  f && f.projectType === 'commercial' ? applyCommercialDays(sessions, commercialTermsFrom(f)) : sessions

// תוויות הפלטפורמות לפרויקט מסחרי — משותף לתצוגת התיבות ולמיפוי סריקת החוזה
const COMMERCIAL_PLATFORMS = ['אינסטגרם','טיקטוק','יוטיוב','פייסבוק','טלוויזיה','רדיו','שילוט חוצות','אתר אינטרנט','הגעה לאירוע','אחר']

const EMPTY_INCOME = {
  name: '', amount: '', expectedDate: '', notes: '', accountId: '',
  contractSignedDate: '', paymentTerms: '',
  fridayBaseHours: '', firstRehearsalUnpaid: false, fittingsUnpaid: false, termOverrides: {}, rehearsalNoSingleFloor: false,   // תנאי חוזה: אורך יום שישי; חזרה ראשונה / מדידות ללא תשלום   // תאריך חתימת חוזה ותנאי תשלום (למשל "שוטף + 30") — ממולאים גם מסריקת חוזה
  sessions: [], scheduledPayments: [], plannedShootDates: [], agentCommission: false, addVat: false, invoiceSent: false, invoiceFile: null, invoiceFileName: null,
  owner: 'tomer',
  projectType: 'film',
  // ── Film rate defaults ──
  photoDayRate: '',
  rehearsalPct12: 15,
  rehearsalPct3plus: 30,
  overtimeTiers: DEFAULT_OT_TIERS,
  // שעות יום הצילום הכלולות בתעריף לפי החוזה (ברירת מחדל שח"ם: 10) — שעות נוספות נספרות רק אחריהן
  baseHours: STANDARD_BASE_HOURS,
  // ערך שעה נוספת קבוע אם החוזה קובע כזה (ריק = תעריף היום ÷ שעות היום)
  overtimeHourlyRate: '',
  // ── Theater rate defaults ──
  theaterShowPrice: '',
  theaterMonthlyRehearsal: '',
  theaterRehearsalTotal: '',
  theaterPostRehearsal: '',
  // ── Commercial (campaign) fields ──
  commercialClient: '',
  commercialPlatform: '',
  commercialPlatformList: [],
  commercialPlatformOther: '',
  commercialShootDaysContract: '',
  commercialDayHours: '',        // אורך יום עבודה לפי החוזה (שעות) — מעבר לו משלמים שעה חורגת
  commercialOvertimeRate: '',    // תוספת לשעה חורגת (₪ לפני מע״מ)
  commercialExtraDayRate: '',    // תוספת ליום עבודה מעבר למכסה (₪ לפני מע״מ)
  // ── Dubbing fields ──
  dubbingProductionType: 'major',
  dubbingFirstHourRate: 300,
  dubbingHalfHourRate: 150,
  dubbingSongBonus: 150,
  dubbingTrailerFee: 200,     // טריילר — סכום קבוע (ברירת מחדל שח"ם)
  dubbingFilmHourRate: 166,   // סרט — תעריף לשעה (ברירת מחדל שח"ם)
  // ── Lecture fields ──
  lectureEventType: '',
  lectureClient: '',
  lectureCountContract: '',
  lectureEventDates: [],
  lectureEventTimes: [],
  lectureTimeSameForAll: false,
  lectureEventLocations: [],
  lectureLocationSameForAll: false,
}
const EMPTY_NEW_SESS = {
  type: 'יום צילום', date: '',
  // Photo day: time fields
  pickupTime: '', shootStart: '', shootEnd: '', returnTime: '',
  // Photo day: manual hours override (empty = auto from shoot times)
  workHours: '',
  // Rehearsal/fitting: direct hours input
  hours: '',
  // Fallback for 'אחר'
  quantity: '1', rate: '', customName: '',
  // Manual amount override (gov the computed total)
  manualMode: false, manualAmount: '',
  // Whether photo day calc uses travel hours (pickup→return) instead of shoot hours
  useTravelForCalc: false,
  // מיקום סט
  setLocation: '',
  setDistanceKm: null,
  setIsAboveThreshold: null,
  // Rehearsal / fitting location (film type)
  rehearsalLocation: '',
  // Dubbing location (studio name)
  dubbingLocation: '',
  // Theater fields
  theaterLocation: '',
  theaterMonth: '',
  // Commercial fields
  commercialNote: '',
  // Dubbing fields
  dubbingStart: '',        // recording start time HH:MM
  dubbingEnd: '',          // recording end time HH:MM
  dubbingHours: '',        // auto-calculated or manual override
  dubbingHasSong: false,   // solo/duet song bonus
  // Lecture fields
  lectureName: '',
  lectureStart: '',
  lectureEnd: '',
  lectureLocation: '',
  lectureClient: '',
  lectureInvoiceReceived: false,
  // per-session note
  notes: '',
}
const unitLabel = t => t === 'יום צילום' ? 'ימים' : 'שעות'

// Human readable description of a session row for the list display.
// Handles both new-shape sessions (workHours / hours) and legacy (quantity × rate).
const formatSessionDetail = (ws) => {
  if (!ws) return '—'

  // בניית תיאור שעות — משותף לכל הסוגים
  const timeParts = []
  if (ws.shootStart && ws.shootEnd) timeParts.push(`${ws.shootStart}–${ws.shootEnd}`)
  if (ws.pickupTime) timeParts.push(`איסוף ${ws.pickupTime}`)
  if (ws.returnTime) timeParts.push(`חזרה ${ws.returnTime}`)
  const timeStr = timeParts.length > 0 ? timeParts.join(' · ') : ''

  if (ws.type === 'יום צילום') {
    const parts = []
    if (timeStr) parts.push(timeStr)
    const effHours = (ws.workHours != null && ws.workHours !== '')
      ? Number(ws.workHours)
      : (ws.shootStart && ws.shootEnd ? roundUpQuarter(timeDiffHours(ws.shootStart, ws.shootEnd)) : null)
    if (effHours != null && effHours > 0) {
      if (ws.useTravelForCalc && ws.travelHours) {
        parts.push(`${ws.travelHours} שעות (דלת לדלת) · צילום ${effHours}`)
      } else {
        const travel = (ws.travelHours != null && ws.travelHours > 0) ? ` · כולל נסיעות ${ws.travelHours}` : ''
        parts.push(`${effHours} שעות${travel}`)
      }
    }

    return parts.length > 0 ? parts.join(' · ') : '—'
  }
  if (ws.type === 'חזרות' || ws.type === 'מדידות') {
    const parts = []
    if (ws.rehearsalLocation) parts.push(`📍 ${ws.rehearsalLocation}`)
    if (timeStr) parts.push(timeStr)
    if (ws.hours != null && ws.hours !== '') parts.push(`${ws.hours} שעות`)
    if (ws.unpaidByContract) parts.push('ללא תשלום לפי החוזה')

    return parts.length > 0 ? parts.join(' · ') : '—'
  }
  // Theater types
  if (ws.type === 'הצגה') {
    const parts = []
    if (ws.theaterLocation) parts.push(`📍 ${ws.theaterLocation}`)
    if (timeStr) parts.push(timeStr)

    return parts.length > 0 ? parts.join(' · ') : 'הצגה'
  }
  if (ws.type === 'חזרות חודשיות') {
    const parts = []
    if (ws.theaterLocation) parts.push(`📍 ${ws.theaterLocation}`)
    parts.push(ws.theaterMonth || 'חודש')
    return parts.join(' · ')
  }
  if (ws.type === 'חזרה אחרי עלייה' || ws.type === 'חזרת רענון' || ws.type === 'חזרת מקומים באולם חדש' || ws.type === 'חזרת טקסט' || ws.type === 'צילומי טריילר' || ws.type === 'צילומי הצגה') {
    const parts = []
    if (timeStr) parts.push(timeStr)

    return parts.length > 0 ? parts.join(' · ') : ws.type
  }
  // Commercial types
  if (COMMERCIAL_TYPE_LABELS[ws.type]) {
    const parts = []
    if (timeStr) parts.push(timeStr)
    if (isCommercialShootType(ws.type)) { const h = commercialSessionHours(ws); if (h) parts.push(`${h} שעות`) }
    if (ws.commercialNote) parts.push(ws.commercialNote)

    return parts.length > 0 ? parts.join(' · ') : COMMERCIAL_TYPE_LABELS[ws.type]
  }
  // Dubbing
  if (['הקלטה', 'השלמה', 'טריילר', 'סרט'].includes(ws.type)) {
    const parts = []
    if (ws.dubbingLocation) parts.push(`📍 ${ws.dubbingLocation}`)
    if (ws.dubbingStart && ws.dubbingEnd) parts.push(`${ws.dubbingStart}–${ws.dubbingEnd}`)
    if (ws.dubbingHours) parts.push(`${ws.dubbingHours} שעות`)

    return parts.length > 0 ? parts.join(' · ') : ws.type
  }
  // Lecture — all event types
  if (LECTURE_EVENT_TYPE_VALUES.includes(ws.type)) {
    const parts = []
    if (ws.lectureName) parts.push(ws.lectureName)
    if (ws.lectureClient) parts.push(ws.lectureClient)
    if (ws.lectureLocation) parts.push(`📍 ${ws.lectureLocation}`)
    if (ws.lectureTime) parts.push(ws.lectureTime)
    if (ws.lectureStart && ws.lectureEnd) parts.push(`${ws.lectureStart}–${ws.lectureEnd}`)
    if (ws.lectureInvoiceReceived) parts.push('✓ חשבונית')
    return parts.length > 0 ? parts.join(' · ') : (ws.type || 'הרצאה')
  }
  // Other / legacy
  if (ws.quantity != null && ws.ratePerUnit != null) {
    const parts = []
    if (ws.customName) parts.push(ws.customName)
    if (ws.theaterLocation) parts.push(`📍 ${ws.theaterLocation}`)
    parts.push(`${ws.quantity} ${unitLabel(ws.type)} × ${formatILS(ws.ratePerUnit)}`)
    return parts.join(' · ')
  }
  if (ws.manualMode) return 'סכום ידני'
  return '—'
}

const FILM_SESSION_TYPES = [
  { value: 'יום צילום', label: 'יום צילום' },
  { value: 'חזרות',     label: 'חזרות'     },
  { value: 'מדידות',    label: 'מדידות'    },
  { value: 'אחר',       label: 'אחר'       },
]
const THEATER_SESSION_TYPES = [
  { value: 'הצגה',                        label: '🎭 הצגה' },
  { value: 'חזרות חודשיות',               label: '📅 חזרות חודשיות' },
  { value: 'חזרה אחרי עלייה',            label: '🔄 חזרה אחרי עלייה' },
  { value: 'חזרת רענון',                 label: '🔁 חזרת רענון' },
  { value: 'חזרת מקומים באולם חדש',      label: '🏛️ חזרת מקומים' },
  { value: 'חזרת טקסט',                  label: '📝 חזרת טקסט' },
  { value: 'צילומי טריילר',              label: '🎬 צילומי טריילר' },
  { value: 'צילומי הצגה',                label: '🎥 צילומי הצגה' },
  { value: 'אחר',                         label: 'אחר' },
]
const COMMERCIAL_SESSION_TYPES = [
  { value: 'צילום',           label: '📷 צילום' },
  { value: 'סטילס',           label: '🖼️ סטילס' },
  { value: 'מדידות מסחרי',    label: '🕺 מדידות' },
  { value: 'פגישה',           label: '🤝 פגישה' },
  { value: 'חזרה מסחרי',      label: '🔄 חזרה' },
  { value: 'עריכה / פוסט',    label: '✂️ עריכה / פוסט' },
  { value: 'ווייס אובר',      label: '🎙️ ווייס אובר' },
  { value: 'אירוע / השקה',    label: '🎉 אירוע / השקה' },
  { value: 'ראיון PR',        label: '📰 ראיון PR' },
  { value: 'העלאת תוכן',      label: '📤 העלאת תוכן' },
  { value: 'אחר',             label: 'אחר' },
]
const DUBBING_SESSION_TYPES = [
  { value: 'הקלטה',  label: '🎙️ הקלטה' },
  { value: 'השלמה',  label: '🔄 השלמה' },
  { value: 'טריילר', label: '🎬 טריילר' },
  { value: 'סרט',    label: '🎥 סרט' },
  { value: 'אחר',    label: 'אחר' },
]
const DUBBING_RATE_PRESETS = {
  major:       { firstHour: 300, halfHour: 150, songBonus: 150 },
  independent: { firstHour: 200, halfHour: 100, songBonus: 150 },
  tv:          { firstHour: 150, halfHour: 75,  songBonus: 150 },
}
const LECTURE_SESSION_TYPES = [
  { value: 'הרצאה', label: '🎤 הרצאה' },
]
const LECTURE_EVENT_OPTIONS = [
  { value: 'הרצאה',          label: '🎤 הרצאה' },
  { value: 'הרצאת בית ספר', label: '🏫 הרצאת בית ספר' },
  { value: 'הדרכה',          label: '📋 הדרכה' },
  { value: 'הרצאת ערב',     label: '👥 הרצאת ערב' },
  { value: 'סטאנד אפ',       label: '🎙️ סטאנד אפ' },
  { value: 'כנס',             label: '🏛️ כנס' },
  { value: 'סדנה',            label: '🎓 סדנה' },
  { value: 'אחר',             label: 'אחר' },
]
const LECTURE_EVENT_TYPE_VALUES = LECTURE_EVENT_OPTIONS.map(o => o.value)
function computeDubbingAmount(hours, firstHourRate, halfHourRate, hasSong, songBonus) {
  if (!hours || hours <= 0) return 0
  // First hour
  let total = firstHourRate
  // Additional half-hours (round up to next half-hour)
  if (hours > 1) {
    const extra = hours - 1
    const halfHours = Math.ceil(extra / 0.5)
    total += halfHours * halfHourRate
  }
  if (hasSong) total += songBonus
  return total
}
const COMMERCIAL_TYPE_LABELS = {
  'צילום':          '📷 צילום',
  'סטילס':          '🖼️ סטילס',
  'מדידות מסחרי':   '🕺 מדידות',
  'פגישה':          '🤝 פגישה',
  'חזרה מסחרי':     '🔄 חזרה',
  'עריכה / פוסט':   '✂️ עריכה / פוסט',
  'ווייס אובר':     '🎙️ ווייס אובר',
  'אירוע / השקה':   '🎉 אירוע / השקה',
  'ראיון PR':       '📰 ראיון PR',
  'העלאת תוכן':     '📤 העלאת תוכן',
}
const EMPTY_SESSION = { type: 'יום צילום', date: '', amount: '', notes: '', location: '' }

// ── קבצים מצורפים לפרויקט: קריאה ומיזוג בלי כפילויות ובלי דריסה ──
const readFileAsDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(reader.result)
  reader.onerror = reject
  reader.readAsDataURL(file)
})
// (קובץ שנשמר בענן אין לו `file` — לכן השוואת תוכן רק כששני הצדדים נושאים תוכן)
const sameFileEntry = (a, b) =>
  a.id === b.id || (a.file != null && a.type === b.type && a.fileName === b.fileName && a.file === b.file)
// מחזיר רשימה חדשה עם הקובץ; אם אותו קובץ כבר קיים — מחזיר את הרשימה כמות שהיא
const withFileEntry = (list, entry) =>
  (list || []).some(f => sameFileEntry(f, entry)) ? list : [...(list || []), entry]

// שדות שמתעדכנים *ישירות במאגר* בזמן שחלון העריכה פתוח (קבצים, תשלומים, פעימות, ימי צילום,
// סטטוס קבלה). העותק שלהם בטופס נלקח בעת פתיחת החלון ולכן ישן — שליחתו בשמירה דורסת את
// המצב העדכני (חוזה/חשבונית שצורפו, תשלום חלקי או פעימה שסומנו כמתקבלים — נעלמים).
// לכן במצב עריכה לא שולחים אותם בשמירה; המאגר הוא מקור האמת שלהם.
const STORE_MANAGED_FIELDS = [
  'files', 'invoiceFile', 'invoiceFileName',
  'payments', 'scheduledPayments', 'plannedShootDates',
  'status', 'receivedDate', '_receivedAmt', '_receivedAccId',
]

export default function IncomePage() {
  const {
    accounts,
    futureIncome, addFutureIncome, updateFutureIncome, deleteFutureIncome,
    markIncomeReceived, markIncomePending,
    addWorkSession, deleteWorkSession, updateWorkSession,
    bubbleIncomeToTop,
    removeIncomePayment, confirmedEvents,
  } = useStore()

  const ilsAccounts = accounts.filter(a => isIlsAccount(a))
  const accountOptions = [
    { value: '', label: 'לא מקושר לחשבון' },
    ...ilsAccounts.map(a => ({ value: a.id, label: a.name })),
  ]

  const [modal,        setModal]      = useState(null)
  const [viewingFile,  setViewingFile] = useState(null)
  const [form,         setForm]       = useState(EMPTY_INCOME)
  const [filter,       setFilter]     = useState('pending')
  const [ownerFilter,  setOwnerFilter] = useState('all') // 'all' | 'tomer' | 'yael'
  // חלון "מסמך תיעוד / דיווח" — טווח תאריכים (מ/עד) + ערוץ פעולה
  const [exportCutoff,  setExportCutoff]  = useState('')   // עד תאריך (ברירת מחדל: היום)
  const [exportFrom,    setExportFrom]    = useState('')   // מתאריך (ברירת מחדל: תחילת פרויקט)
  const [exportChannel, setExportChannel] = useState('save') // 'save' | 'email' | 'whatsapp'
  const [exportEmail,   setExportEmail]   = useState('')
  const [exportPhone,   setExportPhone]   = useState('')
  const [showExport,    setShowExport]    = useState(false)
  const [workModal,    setWorkModal]  = useState(null) // { item }
  const [sessForm,     setSessForm]   = useState(EMPTY_SESSION)
  const [receiveModal, setReceiveModal] = useState(null) // { item }
  const [receiveAccId, setReceiveAccId] = useState('')
  const [newSess,      setNewSess]      = useState(EMPTY_NEW_SESS)
  const [newWorkDay,   setNewWorkDay]   = useState({ date: '', startTime: '', endTime: '', location: '' })
  const [scanWorkDaysLoading, setScanWorkDaysLoading] = useState(false)
  const [workDayDragActive,   setWorkDayDragActive]   = useState(false)
  const [autoOpenWorkDayEnd,  setAutoOpenWorkDayEnd]  = useState(false)
  const [distLoading,  setDistLoading]  = useState(false)
  const [distError,    setDistError]    = useState(false)   // חישוב המרחק נכשל — הודעה קטנה בשורה (לא חלון קופץ)
  const distTimerRef = useRef(null)
  const distReqRef   = useRef(0)
  const [showPartialModal, setShowPartialModal] = useState(false)
  const [analyzing, setAnalyzing] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [contractFile, setContractFile] = useState(null) // { dataUrl, fileName } — לתצוגת התווית בלבד
  const [scanReview, setScanReview] = useState(null)     // { result, fileName, projectType } — מסך אישור אחרי סריקת חוזה
  const [scanChoices, setScanChoices] = useState({})     // בחירת המשתמש במסך האישור: { firstRehearsalUnpaid, fittingsUnpaid } = 'contract' | 'other'
  const [uploadingFile, setUploadingFile] = useState(false) // העלאת קובץ מצורף לענן בתהליך

  const contractInputRef = useRef(null)

  const handleContractFile = async (file) => {
    if (!file) return
    setAnalyzing(true)
    // שלב 1: שומרים את החוזה עצמו *לפני* הניתוח — כך הוא לעולם לא הולך לאיבוד, גם אם הניתוח נכשל.
    //   • פרויקט קיים: מצורף מיד לפרויקט (שמירה מיידית, בלי לחכות ללחיצה על "שמור").
    //   • פרויקט חדש: נכנס לרשימת הקבצים של הטופס ונשמר עם הפרויקט.
    let dataUrl
    try {
      dataUrl = await readFileAsDataUrl(file)
    } catch {
      alert('לא הצלחתי לקרוא את הקובץ')
      setAnalyzing(false)
      return
    }
    // החוזה נשמר בענן ומאומת; אם ההעלאה נכשלת — נשמר בתוך הרשומה כמו בעבר (לעולם לא הולך לאיבוד)
    const entry = await makeFileEntry({ id: 'contract_' + Date.now(), type: 'contract', fileName: file.name, dataUrl, uploadedAt: new Date().toISOString() })
    const attachedNow = modal !== 'add' && !!modal?.item
    if (attachedNow) appendFileToItem(modal.item.id, entry)
    else setForm(f => ({ ...f, files: withFileEntry(Array.isArray(f.files) ? f.files : [], entry) }))
    setContractFile({ dataUrl, fileName: file.name })
    const keptNote = attachedNow ? '\nהחוזה צורף לפרויקט (ניתן למלא את הפרטים ידנית).' : '\nהחוזה יישמר עם הפרויקט (ניתן למלא את הפרטים ידנית).'
    // שלב 2: ניתוח החוזה ומילוי השדות
    try {
      const result = await analyzeContractDoc(file, form.projectType)
      if (result.error) {
        alert('שגיאה בניתוח: ' + result.error + keptNote)
        setAnalyzing(false)
        return
      }
      // לא ממלאים את הטופס ישר: מציגים מסך אישור עם כל תנאי שנקרא (וציטוט מהחוזה) — ורק אחרי אישור המשתמש
      // התנאים נכנסים לטופס (ראה confirmScanReview).
      setScanChoices({})
      setScanReview({ result, fileName: file.name, projectType: form.projectType })
    } catch (err) {
      alert('שגיאה: ' + (err.message || err) + keptNote)
    }
    setAnalyzing(false)
  }

  // מוסיף קובץ לפרויקט קיים. קורא את המצב החי מהמאגר ברגע הכתיבה (ולא עותק ישן מהטופס/מהרינדור),
  // מאחד בלי לדרוס קבצים אחרים, ולא מוסיף את אותו קובץ פעמיים. הכתיבה למאגר נשמרת מיד לענן.
  const appendFileToItem = (itemId, entry) => {
    const live = useStore.getState().futureIncome.find(f => f.id === itemId)
    if (!live) return
    const current = getFilesFromItem(live)
    const next = withFileEntry(current, entry)
    if (next === current) return
    updateFutureIncome(itemId, { files: next })
  }

  // בחירה נוכחית לתנאי "ללא תשלום": מה שנבחר במסך, ובלי בחירה — לפי החלטה קודמת שלך בהכנסה (אם ביטלת ידנית), אחרת לפי החוזה.
  const scanChoiceFor = (k) => scanChoices[k] || ((form.termOverrides || {})[k] && !form[k] ? 'other' : 'contract')

  // אישור מסך הבדיקה אחרי סריקת חוזה — רק עכשיו התנאים נכנסים לטופס.
  const confirmScanReview = () => {
    if (!scanReview) return
    const { result, projectType } = scanReview
    const isEdit = modal !== 'add' && !!modal?.item
    const live = isEdit ? useStore.getState().futureIncome.find(f => f.id === modal.item.id) : null
    // בעריכה פעימות/ימי צילום נשמרים ישר במאגר — לכן בודקים "האם כבר קיימים" מול המאגר ולא מול העותק הישן שבטופס
    const base = isEdit ? { ...form, scheduledPayments: live?.scheduledPayments || [], plannedShootDates: live?.plannedShootDates || [] } : form
    const updated = applyScanResult(base, result, projectType, { platforms: COMMERCIAL_PLATFORMS, choices: { firstRehearsalUnpaid: scanChoiceFor('firstRehearsalUnpaid'), fittingsUnpaid: scanChoiceFor('fittingsUnpaid') } })
    setForm(updated)
    if (isEdit) {
      const patch = {}
      if (updated.scheduledPayments !== base.scheduledPayments) patch.scheduledPayments = updated.scheduledPayments
      if (updated.plannedShootDates !== base.plannedShootDates) patch.plannedShootDates = updated.plannedShootDates
      if (Object.keys(patch).length) updateFutureIncome(modal.item.id, patch)
    }
    setScanReview(null)
  }

  // ── Helper: files תאימות לאחור לשדה invoiceFile הישן ──
  const getFilesFromItem = (it) => {
    if (!it) return []
    if (Array.isArray(it.files) && it.files.length > 0) return it.files
    if (it.invoiceFile) {
      return [{
        id: 'legacy_inv',
        type: 'invoice',
        file: it.invoiceFile,
        fileName: it.invoiceFileName || 'חשבונית',
        uploadedAt: null,
      }]
    }
    return []
  }

  const closeProject  = (id, e) => { e.stopPropagation(); updateFutureIncome(id, { isWorkLog: false }) }
  const reopenProject = (id, e) => { e.stopPropagation(); updateFutureIncome(id, { isWorkLog: true  }) }

  // ── ימי צילום מתוכננים (plannedShootDates) ──
  // נשמרים על ה-form; במצב עריכה גם נשמרים מיד לפריט (שמירה מיידית)
  const persistPlanned = (next) => {
    setForm(f => ({ ...f, plannedShootDates: next }))
    if (modal !== 'add' && modal?.item) updateFutureIncome(modal.item.id, { plannedShootDates: next })
  }
  const addWorkDayToForm = () => {
    if (!newWorkDay.date) return
    const wd = {
      id: 'wd' + Date.now(),
      date: newWorkDay.date,
      startTime: newWorkDay.startTime || null,
      endTime: newWorkDay.endTime || null,
      location: newWorkDay.location || null,
    }
    persistPlanned([...(form.plannedShootDates || []), wd])
    setNewWorkDay({ date: '', startTime: '', endTime: '', location: '' })
  }
  const removeWorkDayFromForm = (id) => {
    persistPlanned((form.plannedShootDates || []).filter(d => d.id !== id))
  }
  // סריקת מסמך → חילוץ ימי עבודה/צילום והוספתם (ללא כפילויות)
  const scanWorkDays = async (file) => {
    if (!file) return
    setScanWorkDaysLoading(true)
    try {
      // שומרים את המסמך הנסרק ל"קבצים מצורפים" — תמיד, גם אם הניתוח לא מצא ימי עבודה
      // או נכשל, כדי שהמסמך המקורי (לוז/תיאום צילומים) לעולם לא ילך לאיבוד.
      try {
        const dataUrl = await readFileAsDataUrl(file)
        const fileEntry = await makeFileEntry({ id: 'f' + Date.now(), type: 'schedule', fileName: file.name, dataUrl, uploadedAt: new Date().toISOString() })
        if (modal !== 'add' && modal?.item) appendFileToItem(modal.item.id, fileEntry)
        else setForm(f => ({ ...f, files: withFileEntry(Array.isArray(f.files) ? f.files : [], fileEntry) }))
      } catch (fileErr) {
        console.warn('[scanWorkDays] failed to store scanned file:', fileErr)
      }

      const result = await analyzeContractDoc(file, 'workdays')
      if (result.error) { alert('שגיאה בסריקה: ' + result.error); return }
      const days = (Array.isArray(result.workDays) ? result.workDays : []).filter(d => d && d.date)
      if (days.length === 0) { alert('לא נמצאו ימי עבודה במסמך'); return }
      const existing = form.plannedShootDates || []
      const seen = new Set(existing.map(d => `${d.date}|${d.startTime || ''}`))
      const additions = []
      days.forEach((d, i) => {
        const key = `${d.date}|${d.startTime || ''}`
        if (seen.has(key)) return
        seen.add(key)
        additions.push({
          id: 'wd' + (Date.now() + i),
          date: d.date,
          startTime: d.startTime || null,
          endTime: d.endTime || null,
          location: d.location || null,
        })
      })
      if (additions.length) persistPlanned([...existing, ...additions])
    } catch (err) {
      alert('שגיאה: ' + (err.message || err))
    } finally {
      setScanWorkDaysLoading(false)
    }
  }

  // סינון לפי בעלים: 'all' מציג הכל, אחרת רק של הבעלים שנבחר
  const ownerMatches = (f) => {
    if (ownerFilter === 'all') return true
    return (f.owner || '') === ownerFilter
  }
  const pending  = futureIncome.filter(f => f.status === 'pending'  && ownerMatches(f))
  const received = futureIncome.filter(f => f.status === 'received' && ownerMatches(f))
  const visible  = filter === 'pending' ? pending : filter === 'received' ? received : futureIncome.filter(ownerMatches)

  // ── סכומי הכותרת — מה שבאמת צפוי להגיע ──
  // יתרה שטרם התקבלה (אחרי תשלומים חלקיים/פעימות שכבר זוכו), ומה שיגיע בפועל לבנק אחרי עמלת סוכן ומע״מ.
  // תשלומים יוצאים (כמו "תשלום לאמא") ופריטי דולר לא נספרים כהכנסה ₪ — מוצגים בנפרד.
  const pendingIncoming = pending.filter(f => !isOutgoingIncomeItem(f) && f.currency !== 'USD')
  const totalPendingBase = pendingIncoming.reduce((s, f) => s + incomeRemainingBase(f), 0)
  const totalPendingBank = pendingIncoming.reduce((s, f) => s + baseToBank(f, incomeRemainingBase(f)), 0)
  const totalPendingOutgoing = pending.filter(f => isOutgoingIncomeItem(f)).reduce((s, f) => s + Math.abs(f.amount || 0), 0)
  const totalPendingUsd = pending.filter(f => !isOutgoingIncomeItem(f) && f.currency === 'USD').reduce((s, f) => s + incomeRemainingBase(f), 0)

  const location = useLocation()
  const navigate = useNavigate()

  const [showTypePicker, setShowTypePicker] = useState(false)
  const [pickerOwner, setPickerOwner] = useState('tomer')
  const openAdd  = (projectType = 'film', owner = 'tomer') => {
    const defaultSessType = projectType === 'commercial' ? 'צילום' : projectType === 'theater' ? 'הצגה' : projectType === 'dubbing' ? 'הקלטה' : projectType === 'lecture' ? 'הרצאה' : projectType === 'other' ? 'אחר' : 'יום צילום'
    setForm({ ...EMPTY_INCOME, projectType, owner })
    setNewSess({ ...EMPTY_NEW_SESS, type: defaultSessType })
    setModal('add')
    setShowTypePicker(false)
  }
  const openEdit = (item) => {
    const sessions = item.sessions || []
    setForm({
      ...EMPTY_INCOME,
      ...item,
      expectedDate: item.expectedDate || '',
      contractSignedDate: item.contractSignedDate || '',
      paymentTerms: item.paymentTerms || '',
      fridayBaseHours: item.fridayBaseHours ?? '',
      firstRehearsalUnpaid: !!item.firstRehearsalUnpaid,
      fittingsUnpaid: !!item.fittingsUnpaid,
      termOverrides: (item.termOverrides && typeof item.termOverrides === 'object') ? item.termOverrides : {},
      rehearsalNoSingleFloor: !!item.rehearsalNoSingleFloor,
      sessions,
      owner: item.owner || '',
      projectType: item.projectType || 'film',
      photoDayRate: item.photoDayRate ?? '',
      rehearsalPct12: item.rehearsalPct12 ?? 15,
      rehearsalPct3plus: item.rehearsalPct3plus ?? 30,
      overtimeTiers: item.overtimeTiers || DEFAULT_OT_TIERS,
      baseHours: item.baseHours ?? STANDARD_BASE_HOURS,
      overtimeHourlyRate: item.overtimeHourlyRate ?? '',
      theaterShowPrice: item.theaterShowPrice ?? '',
      theaterMonthlyRehearsal: item.theaterMonthlyRehearsal ?? '',
      theaterRehearsalTotal: item.theaterRehearsalTotal ?? '',
      theaterPostRehearsal: item.theaterPostRehearsal ?? '',
      commercialClient: item.commercialClient ?? '',
      commercialPlatform: item.commercialPlatform ?? '',
      commercialPlatformList: item.commercialPlatformList?.length
        ? item.commercialPlatformList
        : (item.commercialPlatform && item.commercialPlatform !== '__multi__' ? [item.commercialPlatform] : []),
      commercialPlatformOther: item.commercialPlatformOther || '',
      commercialShootDaysContract: item.commercialShootDaysContract ?? '',
      commercialDayHours: item.commercialDayHours ?? '',
      commercialOvertimeRate: item.commercialOvertimeRate ?? '',
      commercialExtraDayRate: item.commercialExtraDayRate ?? '',
      dubbingTrailerFee: item.dubbingTrailerFee ?? 200,
      dubbingFilmHourRate: item.dubbingFilmHourRate ?? 166,
      lectureEventType: item.lectureEventType ?? '',
      lectureClient: item.lectureClient ?? '',
      lectureCountContract: item.lectureCountContract ?? '',
      lectureEventDates: item.lectureEventDates || [],
      lectureEventTimes: item.lectureEventTimes || [],
      lectureTimeSameForAll: item.lectureTimeSameForAll || false,
      lectureEventLocations: item.lectureEventLocations || [],
      lectureLocationSameForAll: item.lectureLocationSameForAll || false,
    })
    const editDefaultType = (item.projectType || 'film') === 'commercial' ? 'צילום' : (item.projectType || 'film') === 'theater' ? 'הצגה' : (item.projectType || 'film') === 'dubbing' ? 'הקלטה' : (item.projectType || 'film') === 'lecture' ? 'הרצאה' : 'יום צילום'
    setNewSess({ ...EMPTY_NEW_SESS, type: editDefaultType })
    setModal({ item })
  }

  // Open edit modal automatically when navigated from QuickAdd with an id
  useEffect(() => {
    const openId = location.state?.openEditId
    if (!openId) return
    const item = futureIncome.find(f => f.id === openId)
    if (item) openEdit(item)
    // clear state so refresh doesn't re-open
    navigate('/income', { replace: true, state: {} })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state?.openEditId])

  // Open new project from QuickAdd navigation
  useEffect(() => {
    const projectType = location.state?.newProjectType
    if (!projectType) return
    const owner = location.state?.newProjectOwner || 'tomer'
    openAdd(projectType, owner)
    navigate('/income', { replace: true, state: {} })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state?.newProjectType])

  // תנאי החוזה שמשפיעים על חישוב יום צילום: כמה שעות כולל התעריף, וערך שעה קבוע (אם החוזה קובע כזה).
  // בלי ערכים — ברירת מחדל שח"ם (10 שעות, ערך שעה = תעריף ÷ שעות היום).
  const photoDayOpts = {
    baseHours: Number(form.baseHours) > 0 ? Number(form.baseHours) : STANDARD_BASE_HOURS,
    hourlyRate: Number(form.overtimeHourlyRate) > 0 ? Number(form.overtimeHourlyRate) : null,
  }

  // שינוי "שעות יום לפי החוזה": המדרגות זזות איתן (יום של 12 שעות → השעות הנוספות מתחילות בשעה 13),
  // כך שלעולם לא נשארת מדרגה שמתחילה בתוך שעות היום. ההזזה מצטברת נכון גם בהקלדה ספרה-ספרה.
  const setBaseHours = (raw) => {
    setForm(f => {
      const oldB = Number(f.baseHours) > 0 ? Number(f.baseHours) : STANDARD_BASE_HOURS
      const newB = Number(raw) > 0 ? Number(raw) : STANDARD_BASE_HOURS
      const delta = newB - oldB
      return {
        ...f,
        baseHours: raw,
        overtimeTiers: delta !== 0 ? shiftTiers(f.overtimeTiers || DEFAULT_OT_TIERS, delta) : f.overtimeTiers,
      }
    })
  }

  // Effective work hours for the photo day session preview:
  // manual override (workHours field) takes precedence, otherwise computed from shoot times
  const getEffectiveWorkHours = () => {
    if (newSess.workHours !== '' && newSess.workHours != null) {
      return Number(newSess.workHours) || 0
    }
    if (newSess.shootStart && newSess.shootEnd) {
      return roundUpQuarter(timeDiffHours(newSess.shootStart, newSess.shootEnd))
    }
    return 0
  }

  const getTravelHours = () => {
    if (newSess.pickupTime && newSess.returnTime) {
      return roundUpQuarter(timeDiffHours(newSess.pickupTime, newSess.returnTime))
    }
    return null
  }

  // ── מרחק מהבית (אוטומטי): מעל 20 ק"מ → החישוב עובר לשעות מהאיסוף עד החזור ("כולל נסיעות"); עד 20 → לפי שעות הצילום ──
  // רץ אוטומטית 1.2 שניות אחרי שמפסיקים להקליד מיקום סט (ובלחיצה על "בדוק"). תשובה מאוחרת של מיקום ישן מתעלמים ממנה.
  const lookupDistance = async (loc) => {
    const reqId = ++distReqRef.current
    setDistLoading(true)
    setDistError(false)
    const result = await calcDistanceFromHome(loc)
    if (reqId !== distReqRef.current) return
    setDistLoading(false)
    if (!result) { setDistError(true); return }
    setNewSess(s => (String(s.setLocation || '').trim() !== loc ? s : {
      ...s,
      setDistanceKm: result.distanceKm,
      setIsAboveThreshold: result.isAboveThreshold,
      useTravelForCalc: result.isAboveThreshold,
    }))
  }
  const onSetLocationChange = (v) => {
    setNewSess(s => ({ ...s, setLocation: v, setDistanceKm: null, setIsAboveThreshold: null }))
    setDistError(false)
    clearTimeout(distTimerRef.current)
    distReqRef.current++   // מבטל בקשה קודמת שעדיין רצה
    setDistLoading(false)
    if (v.trim().length >= 3) distTimerRef.current = setTimeout(() => lookupDistance(v.trim()), 1200)
  }

  // בונה אובייקט רישום מתוך ערכי הטופס הנוכחיים. מחזיר null אם אין מספיק נתונים.
  // אם קיבל editingId — משתמש בו כ-id של הרישום (לשמירה על מיקום ברשימה).
  const buildSessionFromNewSess = (editingId = null) => {
    const t = newSess.type
    const id = editingId || ('ws' + Date.now())

    // ── Commercial types — documentation only, no amount calc ──
    if (form.projectType === 'commercial' && t !== 'אחר') {
      // אל תיצור רישום ריק — רק אם יש תאריך או הערה או שמדובר בעריכה קיימת
      if (!editingId && !newSess.date && !newSess.commercialNote) return null
      return {
        id,
        type: t,
        date: newSess.date || null,
        ...(isCommercialShootType(t) ? { pickupTime: newSess.pickupTime || null } : {}),
        shootStart: newSess.shootStart || null,
        shootEnd: newSess.shootEnd || null,
        setLocation: newSess.setLocation || null,
        commercialNote: newSess.commercialNote || null,
        amount: 0,
        notes: newSess.notes || null,
      }
    }
    if (t === 'יום צילום') {
      const shootH = getEffectiveWorkHours()
      const travelH = getTravelHours()
      const hasTravel = travelH != null && travelH > 0
      const useTravel = !!newSess.useTravelForCalc && hasTravel
      const hoursForCalc = useTravel ? travelH : shootH
      const rate = Number(form.photoDayRate) || 0
      // תנאי היום לפי התאריך: ביום שישי — אורך יום שישי מהחוזה (אם נקבע), והמדרגות זזות בהתאם
      const terms = photoDayTermsForDate({ date: newSess.date, baseHours: photoDayOpts.baseHours, fridayBaseHours: form.fridayBaseHours, hourlyRate: photoDayOpts.hourlyRate, tiers: form.overtimeTiers || DEFAULT_OT_TIERS })
      const tiers = terms.tiers
      const calc = computePhotoDayAmount(hoursForCalc, rate, tiers, { baseHours: terms.baseHours, hourlyRate: terms.hourlyRate })
      const finalAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : calc.total
      if (finalAmt < 0) return null
      if (finalAmt === 0 && !newSess.manualMode) return null
      return {
        id,
        type: t,
        date: newSess.date || null,
        pickupTime: newSess.pickupTime || null,
        shootStart: newSess.shootStart || null,
        shootEnd:   newSess.shootEnd   || null,
        returnTime: newSess.returnTime || null,
        workHours: (newSess.workHours !== '' && newSess.workHours != null)
          ? (Number(newSess.workHours) || null)
          : null,
        travelHours: travelH,
        useTravelForCalc: useTravel,
        photoDayRateUsed: rate,
        tiersUsed: tiers,
        // תמונת מצב של תנאי החוזה ושל החישוב עצמו — כדי שאפשר יהיה להוכיח כל יום מול הסוכנות
        baseHoursUsed: calc.baseHours,
        fridayApplied: terms.friday,
        hourlyRateUsed: photoDayOpts.hourlyRate ?? null,
        hoursForCalc: calc.hours,
        breakdown: newSess.manualMode ? null : calc.breakdown,
        baseAmt: calc.baseAmt,
        overtimeAmt: calc.overtimeAmt,
        manualMode: !!newSess.manualMode,
        manualAmount: newSess.manualMode ? (Number(newSess.manualAmount) || 0) : null,
        amount: finalAmt,
        setLocation: newSess.setLocation || null,
        setDistanceKm: newSess.setDistanceKm ?? null,
        setIsAboveThreshold: newSess.setIsAboveThreshold ?? null,
        notes: newSess.notes || null,
      }
    }
    if (t === 'חזרות' || t === 'מדידות') {
      const autoH = (newSess.shootStart && newSess.shootEnd)
        ? roundUpQuarter(timeDiffHours(newSess.shootStart, newSess.shootEnd))
        : 0
      const h = newSess.hours !== '' ? Number(newSess.hours) : autoH
      const rate = Number(form.photoDayRate) || 0
      // האם זה יהיה רישום החזרה/מדידה היחיד בפרויקט (חוץ מהנערך כרגע) → רצפת 30%. נספרות יחד.
      const willBeSingle = !form.rehearsalNoSingleFloor && (form.sessions || []).filter(s => (s.type === 'חזרות' || s.type === 'מדידות') && s.id !== editingSessId).length === 0
      const calc = computeRehearsalAmount(h, rate, form.rehearsalPct12, form.rehearsalPct3plus, willBeSingle)
      // לפי החוזה: חזרה ראשונה / מדידות ללא תשלום → הסכום 0 כברירת מחדל (אלא אם בוחרים "סכום ידני")
      const others = (form.sessions || []).filter(s => s.id !== editingSessId)
      const unpaid = !newSess.manualMode && rehearsalUnpaidIds([...others, { id, type: t, date: newSess.date || null }], form).has(id)
      const finalAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : (unpaid ? 0 : calc.total)
      if (finalAmt < 0) return null
      if (finalAmt === 0 && !newSess.manualMode && !unpaid) return null
      return {
        id,
        type: t,
        date: newSess.date || null,
        ...(unpaid ? { unpaidByContract: true } : {}),
        shootStart: newSess.shootStart || null,
        shootEnd: newSess.shootEnd || null,
        hours: roundUpQuarter(h),
        photoDayRateUsed: rate,
        pct12Used:     Number(form.rehearsalPct12) || 15,
        pct3plusUsed:  Number(form.rehearsalPct3plus) || 30,
        rehearsalLocation: newSess.rehearsalLocation || null,
        manualMode: !!newSess.manualMode,
        manualAmount: newSess.manualMode ? (Number(newSess.manualAmount) || 0) : null,
        amount: finalAmt,
        notes: newSess.notes || null,
      }
    }
    // ── Theater: חזרות חודשיות — סכום ידני תמיד (מול סכום כולל חזרות) ──
    if (t === 'חזרות חודשיות') {
      const finalAmt = Number(newSess.manualAmount) || 0
      if (newSess.manualAmount === '' || newSess.manualAmount === undefined) return null
      return {
        id,
        type: t,
        date: newSess.date || null,
        theaterMonth: newSess.theaterMonth || null,
        theaterLocation: newSess.theaterLocation || null,
        amount: finalAmt,
        notes: newSess.notes || null,
      }
    }
    // ── Theater types ──
    const theaterTypes = {
      'הצגה':                       'theaterShowPrice',
      'חזרה אחרי עלייה':           'theaterPostRehearsal',
      'חזרת רענון':                 'theaterPostRehearsal',
      'חזרת מקומים באולם חדש':     'theaterPostRehearsal',
      'חזרת טקסט':                  'theaterPostRehearsal',
      'צילומי טריילר':              'theaterPostRehearsal',
      'צילומי הצגה':                'theaterPostRehearsal',
    }
    if (theaterTypes[t]) {
      const price = Number(form[theaterTypes[t]]) || 0
      const finalAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : price
      if (finalAmt < 0) return null
      if (finalAmt === 0 && !newSess.manualMode) return null
      return {
        id,
        type: t,
        date: newSess.date || null,
        shootStart: newSess.shootStart || null,
        shootEnd: newSess.shootEnd || null,
        theaterLocation: newSess.theaterLocation || null,
        theaterMonth: newSess.theaterMonth || null,
        manualMode: !!newSess.manualMode,
        manualAmount: newSess.manualMode ? (Number(newSess.manualAmount) || 0) : null,
        amount: finalAmt,
        notes: newSess.notes || null,
      }
    }
    // ── Dubbing: הקלטה / השלמה ──
    if (form.projectType === 'dubbing' && (t === 'הקלטה' || t === 'השלמה')) {
      const autoH = (newSess.dubbingStart && newSess.dubbingEnd)
        ? roundUpQuarter(timeDiffHours(newSess.dubbingStart, newSess.dubbingEnd))
        : 0
      const h = newSess.dubbingHours !== '' ? Number(newSess.dubbingHours) : autoH
      const firstHR = Number(form.dubbingFirstHourRate) || 0
      const halfHR = Number(form.dubbingHalfHourRate) || 0
      const hasSong = !!newSess.dubbingHasSong
      const songB = Number(form.dubbingSongBonus) || 0
      const computed = computeDubbingAmount(h, firstHR, halfHR, hasSong, songB)
      const finalAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : computed
      if (finalAmt < 0) return null
      if (finalAmt === 0 && !newSess.manualMode) return null
      return {
        id,
        type: t,
        date: newSess.date || null,
        dubbingStart: newSess.dubbingStart || null,
        dubbingEnd: newSess.dubbingEnd || null,
        dubbingHours: h,
        dubbingHasSong: hasSong,
        dubbingLocation: newSess.dubbingLocation || null,
        dubbingFirstHourRateUsed: firstHR,
        dubbingHalfHourRateUsed: halfHR,
        dubbingSongBonusUsed: songB,
        manualMode: !!newSess.manualMode,
        manualAmount: newSess.manualMode ? (Number(newSess.manualAmount) || 0) : null,
        amount: finalAmt,
        notes: newSess.notes || null,
      }
    }
    // טריילר — ₪200 קבוע
    if (form.projectType === 'dubbing' && t === 'טריילר') {
      return { id, type: t, date: newSess.date || null, dubbingLocation: newSess.dubbingLocation || null, amount: Number(form.dubbingTrailerFee) || 200, notes: newSess.notes || null }
    }
    // סרט — שעות × ₪166
    if (form.projectType === 'dubbing' && t === 'סרט') {
      const autoH = (newSess.dubbingStart && newSess.dubbingEnd)
        ? roundUpQuarter(timeDiffHours(newSess.dubbingStart, newSess.dubbingEnd))
        : 0
      const h = newSess.dubbingHours !== '' ? Number(newSess.dubbingHours) : autoH
      const finalAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : Math.round(h * (Number(form.dubbingFilmHourRate) || 166))
      if (finalAmt <= 0 && !newSess.manualMode) return null
      return {
        id, type: t, date: newSess.date || null,
        dubbingStart: newSess.dubbingStart || null,
        dubbingEnd: newSess.dubbingEnd || null,
        dubbingHours: h,
        dubbingLocation: newSess.dubbingLocation || null,
        manualMode: !!newSess.manualMode,
        manualAmount: newSess.manualMode ? (Number(newSess.manualAmount) || 0) : null,
        amount: finalAmt,
        notes: newSess.notes || null,
      }
    }
    // ── Lecture ──
    if (form.projectType === 'lecture') {
      if (!newSess.date && !newSess.lectureName && !newSess.manualAmount) return null
      return {
        id,
        type: form.lectureEventType || 'הרצאה',
        date: newSess.date || null,
        lectureName: newSess.lectureName || null,
        lectureStart: newSess.lectureStart || null,
        lectureEnd: newSess.lectureEnd || null,
        lectureLocation: newSess.lectureLocation || null,
        lectureClient: newSess.lectureClient || (form.lectureClient || null),
        lectureTime: (newSess.lectureStart && newSess.lectureEnd) ? `${newSess.lectureStart}–${newSess.lectureEnd}` : null,
        lectureInvoiceReceived: !!newSess.lectureInvoiceReceived,
        amount: Number(newSess.manualAmount) || 0,
        notes: newSess.notes || null,
      }
    }
    // ── Other — הכנסה חופשית ──
    if (form.projectType === 'other') {
      if (!newSess.date && !newSess.customName && !newSess.manualAmount) return null
      return {
        id,
        type: 'אחר',
        date: newSess.date || null,
        customName: newSess.customName || null,
        amount: Number(newSess.manualAmount) || 0,
        notes: newSess.notes || null,
      }
    }
    // 'אחר' — לפי כמות × תעריף
    if (!newSess.rate) return null
    const qty  = Number(newSess.quantity) || 1
    const rate = Number(newSess.rate)
    return {
      id,
      type: t,
      date: newSess.date || null,
      shootStart: newSess.shootStart || null,
      shootEnd: newSess.shootEnd || null,
      quantity: qty,
      ratePerUnit: rate,
      customName: newSess.customName || null,
      theaterLocation: newSess.theaterLocation || null,
      amount: qty * rate,
      notes: newSess.notes || null,
    }
  }

  const [editingEventIndex, setEditingEventIndex] = useState(null)
  // רישומים שפירוט החישוב שלהם פתוח ברשימה
  const [openCalcIds, setOpenCalcIds] = useState([])
  // מזהה של רישום שנמצא כרגע בעריכה — אם לא ריק, הוא יחליף את הישן במקומו
  const [editingSessId, setEditingSessId] = useState(null)
  // Auto-open next time picker after selecting start time
  const [autoOpenEnd, setAutoOpenEnd] = useState(false)
  const [autoOpenReturn, setAutoOpenReturn] = useState(false)
  const [autoOpenDubbingEnd, setAutoOpenDubbingEnd] = useState(false)
  const [autoOpenLectureEnd, setAutoOpenLectureEnd] = useState(false)

  const defaultSessType = () =>
    form.projectType === 'commercial' ? 'צילום' :
    form.projectType === 'theater'    ? 'הצגה'  :
    form.projectType === 'dubbing'    ? 'הקלטה' :
    form.projectType === 'lecture'    ? 'הרצאה' :
    form.projectType === 'other'      ? 'אחר'   : 'יום צילום'

  const addSessToForm = () => {
    const sess = buildSessionFromNewSess(editingSessId)
    if (!sess) return
    const base = form.sessions || []
    const sessions = recomputeCommercial(recomputeRehearsals(editingSessId
      ? base.map(w => w.id === editingSessId ? sess : w)
      : [...base, sess], form), form)
    if (!editingSessId) playKaching()
    const totalAmount = sessions.reduce((s, w) => s + (w.amount || 0), 0)
    // מסחרי: לא לדרוס את הסכום הקבוע עם סכום הרישומים (שהוא 0)
    const updatedAmount = form.projectType === 'commercial' ? form.amount : totalAmount
    setForm(f => ({ ...f, sessions, amount: updatedAmount }))
    // שמירה מיידית לענן במצב עריכה — שלא נאבד רישום אם הדף ייסגר/ייטען מחדש
    if (modal !== 'add' && modal?.item) {
      updateFutureIncome(modal.item.id, form.projectType === 'commercial' ? { sessions } : { sessions, amount: totalAmount })
    }
    setNewSess({ ...EMPTY_NEW_SESS, type: defaultSessType() })
    setEditingSessId(null)
  }

  const addPlannedEvent = (i) => {
    const id = Date.now().toString()
    const sess = {
      id,
      type: form.lectureEventType || 'הרצאה',
      date: (form.lectureEventDates || [])[i] || null,
      lectureClient: form.lectureClient || null,
      lectureInvoiceReceived: false,
      lectureTime: (form.lectureEventTimes || [])[i] || null,
      lectureLocation: (form.lectureEventLocations || [])[i] || null,
      plannedEventIndex: i,
      amount: 0,
      notes: null,
    }
    const base = form.sessions || []
    const sessions = [...base, sess]
    setForm(f => ({ ...f, sessions }))
    if (modal !== 'add' && modal?.item) {
      updateFutureIncome(modal.item.id, { sessions })
    }
  }

  // טוען רישום קיים לטופס כדי לערוך אותו. שומר את המזהה כדי להחליפו בשמירה.
  const startEditSess = (ws) => {
    setEditingSessId(ws.id)
    setNewSess({
      type: ws.type || 'יום צילום',
      date: ws.date || '',
      pickupTime: ws.pickupTime || '',
      shootStart: ws.shootStart || '',
      shootEnd:   ws.shootEnd   || '',
      returnTime: ws.returnTime || '',
      workHours:  ws.workHours != null ? String(ws.workHours) : '',
      hours:      ws.hours     != null ? String(ws.hours)     : '',
      quantity:   ws.quantity  != null ? String(ws.quantity)  : '1',
      rate:       ws.ratePerUnit != null ? String(ws.ratePerUnit) : '',
      customName: ws.customName || '',
      manualMode: !!ws.manualMode,
      manualAmount: ws.type === 'חזרות חודשיות' || ws.type === 'הרצאה'
        ? (ws.amount != null ? String(ws.amount) : '')
        : (ws.manualAmount != null ? String(ws.manualAmount) : ''),
      useTravelForCalc: !!ws.useTravelForCalc,
      setLocation: ws.setLocation || '',
      setDistanceKm: ws.setDistanceKm ?? null,
      setIsAboveThreshold: ws.setIsAboveThreshold ?? null,
      rehearsalLocation: ws.rehearsalLocation || '',
      dubbingLocation: ws.dubbingLocation || '',
      theaterLocation: ws.theaterLocation || '',
      theaterMonth: ws.theaterMonth || '',
      commercialNote: ws.commercialNote || '',
      dubbingStart: ws.dubbingStart || '',
      dubbingEnd: ws.dubbingEnd || '',
      dubbingHours: ws.dubbingHours != null ? String(ws.dubbingHours) : '',
      dubbingHasSong: !!ws.dubbingHasSong,
      lectureName: ws.lectureName || '',
      lectureStart: ws.lectureStart || '',
      lectureEnd: ws.lectureEnd || '',
      lectureLocation: ws.lectureLocation || '',
      lectureClient: ws.lectureClient || '',
      lectureInvoiceReceived: !!ws.lectureInvoiceReceived,
      notes: ws.notes || '',
    })
  }

  const cancelEditSess = () => {
    setEditingSessId(null)
    setNewSess({ ...EMPTY_NEW_SESS, type: defaultSessType() })
  }
  const removeSessFromForm = (id) => {
    // אחרי מחיקה ייתכן שנשארה חזרה/מדידה בודדת → recompute מחזיר אותה ל-30%
    const sessions = recomputeCommercial(recomputeRehearsals((form.sessions || []).filter(w => w.id !== id), form), form)
    const totalAmount = sessions.reduce((s, w) => s + (w.amount || 0), 0)
    setForm(f => ({ ...f, sessions, ...(form.projectType === 'commercial' ? {} : { amount: totalAmount }) }))
    // שמירה מיידית לענן במצב עריכה
    if (modal !== 'add' && modal?.item) {
      updateFutureIncome(modal.item.id, form.projectType === 'commercial' ? { sessions } : { sessions, amount: totalAmount })
    }
    // אם היינו בעריכה של הרישום שנמחק — לצאת ממצב עריכה
    if (editingSessId === id) {
      setEditingSessId(null)
      setNewSess({ ...EMPTY_NEW_SESS, type: defaultSessType() })
    }
  }
  // נעילת-שמירה: מונעת יצירת כפילות מלחיצה כפולה על "שמור". מתאפסת בכל סגירת חלון.
  const savingRef = useRef(false)
  const closeModal = () => { savingRef.current = false; setModal(null); setEditingSessId(null); setNewSess(EMPTY_NEW_SESS); setContractFile(null) }

  // חזרה/מדידה בודדת בפרויקט מקבלת רצפת 30%. ההערה מוצגת רק כשתוספת רישום *תקטין* את הסכום (עד שעתיים).
  const isRehearsalSingleBonus = (ws) => {
    if (!isRehearsalType(ws) || ws.manualMode) return false
    if (form.rehearsalNoSingleFloor) return false
    if (countRehearsals(form.sessions) !== 1) return false
    const p12 = (Number(ws.pct12Used) || 15) / 100
    const p3  = (Number(ws.pct3plusUsed) || 30) / 100
    return p3 > Math.ceil(roundUpQuarter(ws.hours) / 2) * p12
  }

  // גוף השמירה (בלי נעילה ובלי סגירת חלון). עטוף ב-save() למטה — כדי שכשל לא ישאיר את החלון פתוח ואת הנעילה תקועה.
  const saveNow = () => {
    // אם יש רישום תקף בטופס הרישום החדש שלא נלחץ "+ הוסף רישום" — להוסיפו אוטומטית
    let sessions = form.sessions || []
    const pending = newSess.date ? buildSessionFromNewSess(editingSessId) : null
    if (pending) {
      sessions = editingSessId
        ? sessions.map(w => w.id === editingSessId ? pending : w)
        : [...sessions, pending]
    }
    sessions = recomputeCommercial(recomputeRehearsals(sessions, form), form)
    const totalFromSessions = sessions.reduce((s, w) => s + (w.amount || 0), 0)
    // מסחרי: הסכום קבוע מראש, לא מחושב מהרישומים (רישומים הם תיעוד בלבד)
    const finalAmount = form.projectType === 'commercial'
      ? (form.amount === '' ? null : Number(form.amount))
      : sessions.length > 0
        ? totalFromSessions
        : (form.amount === '' ? null : Number(form.amount))
    const data = {
      ...form,
      sessions,
      amount:       finalAmount,
      expectedDate: form.expectedDate || null,
      contractSignedDate: form.contractSignedDate || null,
      paymentTerms: String(form.paymentTerms || '').trim() || null,
    }
    if (modal === 'add') {
      // פרויקט חדש: הקבצים (חוזה / לוז שנסרקו) נמצאים ב-form.files ונשמרים עם הפרויקט
      data.files = Array.isArray(form.files) ? form.files : []
      addFutureIncome(data)
    } else {
      // פרויקט קיים: קבצים/תשלומים/פעימות מתעדכנים ישירות במאגר בזמן שהחלון פתוח — לא דורסים אותם
      // בעותק הישן שבטופס (ראה STORE_MANAGED_FIELDS). כך חוזה שצורף לעולם לא נמחק בשמירה.
      STORE_MANAGED_FIELDS.forEach(k => { delete data[k] })
      updateFutureIncome(modal.item.id, data)
      bubbleIncomeToTop(modal.item.id)
    }
  }
  const save = () => {
    if (savingRef.current) return   // הגנה מפני לחיצה כפולה — שמירה אחת בלבד לכל פתיחת חלון
    savingRef.current = true
    const listBefore = useStore.getState().futureIncome
    let failure = null
    try { saveNow() } catch (err) { failure = err; console.error('[IncomePage.save] failed:', err) }
    if (!failure) { closeModal(); return }

    const reason = String(failure?.message || failure)
    // המאגר מתעדכן לפני שהגיבוי המקומי בדפדפן נכתב — אם הרשימה השתנתה, ההכנסה כבר שמורה
    const reachedStore = useStore.getState().futureIncome !== listBefore
    if (!reachedStore) {
      // לא נשמר כלום: החלון נשאר פתוח (כדי שלא יאבד מה שהוקלד), והנעילה משתחררת — אפשר ללחוץ "שמור" שוב
      savingRef.current = false
      alert('השמירה נכשלה — ההכנסה לא נשמרה. החלון נשאר פתוח כדי שלא תאבד מה שהקלדת.\nסיבה: ' + reason)
      return
    }
    // נשמר במאגר, אבל שלב משני נכשל. בעריכה — מקפיצים לראש בכל זאת, וסוגרים בשקט (בלי הודעה; הסיבה בקונסול).
    if (modal !== 'add' && modal?.item?.id) { try { bubbleIncomeToTop(modal.item.id) } catch { /* משני */ } }
    console.warn('[IncomePage.save] secondary step failed after the item was stored:', reason)
    closeModal()
  }
  const remove       = () => { if (!window.confirm('למחוק את ההכנסה?')) return; deleteFutureIncome(modal.item.id); closeModal() }
  const openReceive  = (item, e) => { e.stopPropagation(); setReceiveAccId(item.accountId || ''); setReceiveModal({ item }) }
  const confirmReceive = () => {
    markIncomeReceived(receiveModal.item.id, receiveAccId || null)
    setReceiveModal(null)
  }
  const undoReceived = (id, e) => { e.stopPropagation(); markIncomePending(id) }

  // מציג תוכן קובץ שכבר נטען. popup = חלון שנפתח מראש (בתוך הלחיצה) עבור קבצים שנטענו מהענן.
  const showLoadedFile = (dataUrl, fileName, popup) => {
    const isImage = dataUrl.startsWith('data:image/')
    if (isImage) {
      try { popup?.close() } catch { /* ignore */ }
      setViewingFile({ url: dataUrl, name: fileName, isImage: true })
      return
    }
    // PDF או קובץ אחר — פתיחה בטאב חדש כ-blob URL (מציג את כל העמודים ב-Safari)
    try {
      const [meta, b64] = dataUrl.split(',')
      const mime = meta.match(/:(.*?);/)?.[1] || 'application/pdf'
      const bytes = atob(b64)
      const arr = new Uint8Array(bytes.length)
      for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i)
      const blob = new Blob([arr], { type: mime })
      const blobUrl = URL.createObjectURL(blob)
      if (popup && !popup.closed) popup.location.href = blobUrl
      else window.open(blobUrl, '_blank')
    } catch {
      try { popup?.close() } catch { /* ignore */ }
      setViewingFile({ url: dataUrl, name: fileName, isImage: false })
    }
  }
  const openFile = (f) => {
    // קובץ שהתוכן שלו בתוך הרשומה (פורמט ישן) — בדיוק כמו תמיד, מיידי
    if (typeof f.file === 'string' && f.file.startsWith('data:')) { showLoadedFile(f.file, f.fileName, null); return }
    // קובץ שבענן: נטען מהמטמון המקומי או מהענן. חלון ריק נפתח מיד (בתוך הלחיצה) כדי ש-Safari לא יחסום אותו אחרי ההמתנה.
    const looksImage = /\.(png|jpe?g|gif|webp|heic|heif)$/i.test(f.fileName || '')
    let popup = null
    if (!looksImage) {
      try {
        popup = window.open('', '_blank')
        popup?.document.write('<p style="font-family:sans-serif;direction:rtl;padding:16px">טוען את הקובץ…</p>')
      } catch { popup = null }
    }
    getFileBody(f)
      .then(dataUrl => {
        if (!dataUrl) throw new Error('missing')
        showLoadedFile(dataUrl, f.fileName, popup)
      })
      .catch(() => {
        try { popup?.close() } catch { /* ignore */ }
        alert('לא הצלחתי לפתוח את הקובץ. בדוק שיש חיבור לאינטרנט ונסה שוב.')
      })
  }

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  // שינוי ידני של תנאי חוזה (חזרה ראשונה / מדידות ללא תשלום): נשמר כהחלטה שלך — סריקה חוזרת לא תדרוס אותו
  const setTerm = (k, v) => setForm(f => ({ ...f, [k]: v, termOverrides: { ...(f.termOverrides || {}), [k]: true } }))

  // ── Work log ──
  const openWorkLog  = (item, e) => { e.stopPropagation(); setWorkModal({ item }); setSessForm(EMPTY_SESSION) }
  const closeWorkLog = () => { setWorkModal(null); setEditingWsId(null) }

  const [editingWsId,  setEditingWsId]  = useState(null)
  const [editWsForm,   setEditWsForm]   = useState({})

  const startEditWs = (ws) => { setEditingWsId(ws.id); setEditWsForm({ type: ws.type, date: ws.date || '', amount: String(ws.amount), notes: ws.notes || '', location: ws.location || '' }) }
  const cancelEditWs = () => setEditingWsId(null)
  const saveEditWs = () => {
    if (!editWsForm.amount) return
    updateWorkSession(workModal.item.id, editingWsId, { type: editWsForm.type, date: editWsForm.date || null, amount: Number(editWsForm.amount), notes: editWsForm.notes, location: editWsForm.location || null })
    setEditingWsId(null)
  }

  const getWorklogSessionTypes = (item) => {
    const pt = item?.projectType
    if (pt === 'commercial') return COMMERCIAL_SESSION_TYPES
    if (pt === 'theater')    return THEATER_SESSION_TYPES
    if (pt === 'dubbing')    return DUBBING_SESSION_TYPES
    if (pt === 'lecture')    return LECTURE_SESSION_TYPES
    return FILM_SESSION_TYPES
  }

  const saveSession = () => {
    if (!sessForm.amount) return
    playKaching()
    addWorkSession(workModal.item.id, {
      type:     sessForm.type,
      date:     sessForm.date || null,
      amount:   Number(sessForm.amount),
      notes:    sessForm.notes,
      location: sessForm.location || null,
    })
    setSessForm(EMPTY_SESSION)
  }

  const setS = (k, v) => setSessForm(f => ({ ...f, [k]: v }))

  // refresh workModal item from store after session changes
  const workItem = workModal
    ? futureIncome.find(f => f.id === workModal.item.id)
    : null

  if (viewingFile) {
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 9999, background: '#000', display: 'flex', flexDirection: 'column', height: '100dvh' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 16px', background: '#1f2937', flexShrink: 0 }}>
          <span style={{ color: 'white', fontSize: '14px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{viewingFile.name}</span>
          <button onClick={() => setViewingFile(null)} style={{ color: 'white', fontSize: '24px', padding: '0 8px', flexShrink: 0, background: 'none', border: 'none', cursor: 'pointer' }}>✕</button>
        </div>
        {viewingFile.isImage
          ? <img src={viewingFile.url} style={{ flex: 1, objectFit: 'contain', width: '100%', height: 0, minHeight: 0 }} alt={viewingFile.name} />
          : <div style={{ flex: 1, overflow: 'hidden', position: 'relative', height: 0, minHeight: 0 }}>
              <iframe
                src={viewingFile.url}
                style={{ position: 'absolute', top: 0, left: 0, width: '200%', height: '200%', border: 'none', transform: 'scale(0.5)', transformOrigin: '0 0' }}
                title={viewingFile.name}
              />
            </div>
        }
      </div>
    )
  }

  // הרישומים כפי שמוצגים בחלון. במסחרי — התוספות מחושבות מחדש לפי התנאים שבטופס, כך ששינוי תנאי מתעדכן מיד
  const viewSessions = recomputeCommercial(form.sessions || [], form)

  return (
    <div className="page-content">
      {/* Header */}
      <div className="bg-white border-b border-gray-100 px-4 pt-4 pb-4 sticky top-0 z-10">
        <div className="flex items-center justify-between mb-3">
          <h1 className="text-xl font-bold text-gray-800">הכנסות צפויות</h1>
          <button onClick={() => setShowTypePicker(true)} className="bg-green-600 text-white text-sm font-semibold px-4 py-2 rounded-xl">
            + הוסף
          </button>
        </div>

        <div className="bg-green-50 rounded-xl px-3 py-3 text-center">
          <p className="text-xs text-green-500">צפוי להגיע</p>
          <p className="text-xl font-bold text-green-700">{formatILS(totalPendingBank)}</p>
          <p className="text-[10px] text-green-600 opacity-70">יתרה שטרם התקבלה — כפי שתגיע לבנק</p>
          {Math.abs(totalPendingBank - totalPendingBase) > 0.5 && (
            <p className="text-[11px] text-gray-500 mt-0.5">יתרה בבסיס (לפני עמלת סוכן/מע״מ): {formatILS(totalPendingBase)}</p>
          )}
          {totalPendingUsd > 0 && (
            <p className="text-[11px] text-gray-500 mt-0.5">בנוסף: ${new Intl.NumberFormat('en', { maximumFractionDigits: 0 }).format(totalPendingUsd)}</p>
          )}
          {totalPendingOutgoing > 0 && (
            <p className="text-[11px] text-red-400 mt-0.5">תשלומים יוצאים ממתינים (לא נספרים למעלה): {formatILS(totalPendingOutgoing)}</p>
          )}
        </div>

        <div className="flex gap-2 mt-3">
          {[['pending','ממתין'],['received','התקבל'],['all','הכל']].map(([val, label]) => (
            <button
              key={val}
              onClick={() => setFilter(val)}
              className={`flex-1 py-1.5 text-xs font-medium rounded-lg transition-colors
                ${filter === val ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-500'}`}
            >
              {label}
              {val === 'pending'  && pending.length  > 0 && <span className="mr-1">({pending.length})</span>}
              {val === 'received' && received.length > 0 && <span className="mr-1">({received.length})</span>}
            </button>
          ))}
        </div>

        {/* ── סינון לפי בעלים של הפרויקט ── */}
        <div className="flex items-center gap-1.5 mt-3 pt-2 border-t border-dashed border-gray-200">
          <span className="text-[10px] text-gray-400 font-medium ml-1">בעלים:</span>
          {[['tomer','תומר','indigo'],['yael','יעל','pink'],['all','הכל','gray']].map(([val, label, color]) => {
            const active = ownerFilter === val
            const activeCls = color === 'indigo'
              ? 'bg-indigo-100 text-indigo-700 border-indigo-300'
              : color === 'pink'
                ? 'bg-pink-200 text-pink-800 border-pink-400'
                : 'bg-gray-200 text-gray-700 border-gray-300'
            return (
              <button
                key={val}
                onClick={() => setOwnerFilter(val)}
                className={`px-3 py-1 text-[11px] font-semibold rounded-full border transition-colors
                  ${active ? activeCls : 'bg-white text-gray-400 border-gray-200'}`}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>

      <div className="px-4 pt-4 space-y-3">
        {/* סדר הרשימה = סדר המאגר: הכנסה חדשה נכנסת לראש, ושמירת שינוי מקפיצה אותה לראש (bubbleIncomeToTop) */}
        {visible.map(item => (
          <IncomeCard
            key={item.id}
            item={item}
            onEdit={() => openEdit(item)}
            onReceive={(e) => openReceive(item, e)}
            onUndo={(e) => undoReceived(item.id, e)}
            onWorkLog={(e) => openWorkLog(item, e)}
            onClose={(e) => closeProject(item.id, e)}
            onReopen={(e) => reopenProject(item.id, e)}
          />
        ))}
        {visible.length === 0 && (
          <div className="card p-8 text-center text-gray-400">
            <p className="text-2xl mb-2">💰</p>
            <p className="text-sm">אין הכנסות — הוסף ראשונה</p>
          </div>
        )}
      </div>

      {/* ── Type picker ── */}
      {showTypePicker && (
        <Modal title="הכנסה חדשה" onClose={() => setShowTypePicker(false)}>
          <div className="flex gap-2 mb-4">
            <button
              type="button"
              onClick={() => setPickerOwner('tomer')}
              className={`flex-1 py-2 text-xs font-semibold rounded-xl transition-colors ${pickerOwner === 'tomer' ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-400'}`}
            >תומר</button>
            <button
              type="button"
              onClick={() => setPickerOwner('yael')}
              className={`flex-1 py-2 text-xs font-semibold rounded-xl transition-colors ${pickerOwner === 'yael' ? 'bg-pink-500 text-white' : 'bg-gray-100 text-gray-400'}`}
            >יעל</button>
          </div>
          <div className="space-y-3">
            <button
              onClick={() => openAdd('film', pickerOwner)}
              className="w-full py-5 bg-blue-50 hover:bg-blue-100 rounded-2xl flex flex-col items-center gap-1 transition-colors active:scale-95"
            >
              <span className="text-3xl">🎬</span>
              <span className="text-sm font-bold text-blue-700">קולנוע / טלוויזיה</span>
            </button>
            <button
              onClick={() => openAdd('theater', pickerOwner)}
              className="w-full py-5 bg-purple-50 hover:bg-purple-100 rounded-2xl flex flex-col items-center gap-1 transition-colors active:scale-95"
            >
              <span className="text-3xl">🎭</span>
              <span className="text-sm font-bold text-purple-700">תיאטרון</span>
            </button>
            <button
              onClick={() => openAdd('commercial', pickerOwner)}
              className="w-full py-5 bg-orange-50 hover:bg-orange-100 rounded-2xl flex flex-col items-center gap-1 transition-colors active:scale-95"
            >
              <span className="text-3xl">💼</span>
              <span className="text-sm font-bold text-orange-700">מסחרי / קמפיין</span>
            </button>
            <button
              onClick={() => openAdd('dubbing', pickerOwner)}
              className="w-full py-5 bg-pink-100 hover:bg-pink-200 rounded-2xl flex flex-col items-center gap-1 transition-colors active:scale-95"
            >
              <span className="text-3xl">🎙️</span>
              <span className="text-sm font-bold text-pink-700">דיבוב</span>
            </button>
            <button
              onClick={() => openAdd('lecture', pickerOwner)}
              className="w-full py-5 bg-teal-50 hover:bg-teal-100 rounded-2xl flex flex-col items-center gap-1 transition-colors active:scale-95"
            >
              <span className="text-3xl">🎤</span>
              <span className="text-sm font-bold text-teal-700">הרצאות</span>
            </button>
            <button
              onClick={() => openAdd('other', pickerOwner)}
              className="w-full py-5 bg-violet-50 hover:bg-violet-100 rounded-2xl flex flex-col items-center gap-1 transition-colors active:scale-95"
            >
              <span className="text-3xl">✨</span>
              <span className="text-sm font-bold text-violet-700">הכנסה חופשית</span>
            </button>
          </div>
        </Modal>
      )}

      {/* ── Edit / Add modal ── */}
      {modal && (
        <Modal
          title={modal === 'add' ? 'הכנסה חדשה' : (
            <div>
              <div className="text-base font-extrabold leading-tight">{form.name || 'פרויקט'}</div>
              <div className="text-[11px] font-medium opacity-80">{form.owner === 'tomer' ? 'תומר מכלוף' : form.owner === 'yael' ? 'יעל אלקנה' : ''}</div>
            </div>
          )}
          headerStyle={modal !== 'add' ? { background: form.owner === 'tomer' ? 'linear-gradient(135deg, #4338ca, #6366f1)' : form.owner === 'yael' ? 'linear-gradient(135deg, #db2777, #ec4899)' : undefined } : undefined}
          onClose={closeModal}
          onSave={save}
        >
          <Field label="שם"><Input value={form.name} onChange={v => set('name', v)} placeholder="שם ההכנסה" /></Field>
          {/* ── בעלים של הפרויקט — רק בהקמה ── */}
          {modal === 'add' && (
            <div className="space-y-1">
              <p className="text-xs font-semibold text-gray-500">בעלים של הפרויקט</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => set('owner', 'tomer')}
                  className={`flex-1 py-2 text-xs font-semibold rounded-xl transition-colors ${form.owner === 'tomer' ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-400'}`}
                >
                  תומר
                </button>
                <button
                  type="button"
                  onClick={() => set('owner', 'yael')}
                  className={`flex-1 py-2 text-xs font-semibold rounded-xl transition-colors ${form.owner === 'yael' ? 'bg-pink-500 text-white' : 'bg-gray-100 text-gray-400'}`}
                >
                  יעל
                </button>
              </div>
            </div>
          )}
          {/* ── סוג פרויקט (תצוגה בלבד) ── */}
          <div className={`text-center text-xs font-bold px-3 py-1.5 rounded-full mb-2 ${form.projectType === 'commercial' ? 'bg-orange-100 text-orange-700' : form.projectType === 'theater' ? 'bg-purple-100 text-purple-700' : form.projectType === 'dubbing' ? 'bg-pink-200 text-pink-800' : form.projectType === 'lecture' ? 'bg-teal-100 text-teal-700' : form.projectType === 'other' ? 'bg-violet-100 text-violet-700' : 'bg-blue-100 text-blue-700'}`}>
            {form.projectType === 'commercial' ? '💼 מסחרי / קמפיין' : form.projectType === 'theater' ? '🎭 תיאטרון' : form.projectType === 'dubbing' ? '🎙️ דיבוב' : form.projectType === 'lecture' ? '🎤 הרצאות' : form.projectType === 'other' ? '✨ הכנסה חופשית' : '🎬 קולנוע / טלוויזיה'}
          </div>
          {/* ── סרוק חוזה ── */}
          <label
            className={`flex items-center justify-center gap-2 w-full border-2 border-dashed rounded-2xl py-3 cursor-pointer transition-colors mb-2 ${analyzing ? 'bg-purple-50 border-purple-300 opacity-60 pointer-events-none' : contractFile ? 'bg-green-50 border-green-300 hover:bg-green-100' : 'bg-purple-50 border-purple-300 hover:bg-purple-100'}`}
            onDragOver={e => { e.preventDefault() }}
            onDrop={e => { e.preventDefault(); handleContractFile(e.dataTransfer.files[0]) }}
          >
            <input ref={contractInputRef} type="file" accept="image/*,.pdf" className="hidden" onChange={e => { handleContractFile(e.target.files[0]); e.target.value = '' }} />
            {analyzing
              ? <svg className="animate-spin w-5 h-5 text-purple-600 shrink-0" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"/></svg>
              : <span className="text-base">{contractFile ? '📎' : '📄'}</span>
            }
            <span className={`text-sm font-bold ${contractFile ? 'text-green-700' : 'text-purple-700'}`}>
              {analyzing ? 'מנתח חוזה...' : contractFile ? contractFile.fileName : 'סרוק חוזה'}
            </span>
          </label>
          <Field label="סכום (₪)">
            <div className="flex flex-col gap-1">
              <Input type="number" value={form.amount} onChange={v => set('amount', v)} placeholder="0" />
              {Number(form.amount) > 0 && (form.agentCommission || form.addVat) && (() => {
                const base = Number(form.amount)
                const afterAgent = form.agentCommission ? base * 0.85 : base
                const afterVat = form.addVat ? afterAgent * 1.18 : null
                return (
                  <div className="flex flex-col gap-0.5 text-xs text-orange-500 font-semibold">
                    {form.agentCommission && (
                      <span>אחרי עמלת סוכן: {formatILS(afterAgent)}</span>
                    )}
                    {form.addVat && (
                      <span>אחרי מע״מ: {formatILS(afterVat)}</span>
                    )}
                  </div>
                )
              })()}
            </div>
          </Field>
          <div className="flex items-center gap-2 -mt-1 mb-1">
            <button
              type="button"
              onClick={() => set('agentCommission', !form.agentCommission)}
              className={`w-9 h-5 rounded-full transition-colors relative ${form.agentCommission ? 'bg-orange-400' : 'bg-gray-200'}`}
            >
              <span className={`absolute top-0.5 w-4 h-4 bg-white rounded-full shadow transition-all ${form.agentCommission ? 'right-0.5' : 'left-0.5'}`} />
            </button>
            <span className="text-xs text-gray-500">עמלת סוכן 15%</span>
          </div>
          <div className="flex items-center gap-2 -mt-1 mb-1">
            <button
              type="button"
              onClick={() => set('addVat', !form.addVat)}
              className={`w-9 h-5 rounded-full transition-colors relative ${form.addVat ? 'bg-orange-400' : 'bg-gray-200'}`}
            >
              <span className={`absolute top-0.5 w-4 h-4 bg-white rounded-full shadow transition-all ${form.addVat ? 'right-0.5' : 'left-0.5'}`} />
            </button>
            <span className="text-xs text-gray-500">מע״מ 18%</span>
          </div>
          {/* ── דגל סטטוס חשבונית ── */}
          <div className="space-y-2">
            <p className="text-xs font-semibold text-gray-500">סטטוס חשבונית</p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => set('invoiceSent', false)}
                className={`flex-1 py-2 text-xs font-semibold rounded-xl transition-colors ${!form.invoiceSent ? 'bg-red-100 text-red-600' : 'bg-gray-100 text-gray-400'}`}
              >
                לא יצאה חשבונית
              </button>
              <button
                type="button"
                onClick={() => set('invoiceSent', true)}
                className={`flex-1 py-2 text-xs font-semibold rounded-xl transition-colors ${form.invoiceSent ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-400'}`}
              >
                ✓ יצאה חשבונית
              </button>
            </div>
          </div>

          {/* ── קבצים ותשלומים (רק במצב עריכה — לא בהוספה) ── */}
          {modal !== 'add' && modal?.item && (() => {
            const liveItem = futureIncome.find(f => f.id === modal.item.id) || modal.item
            const files    = getFilesFromItem(liveItem)
            const payments = liveItem.payments || []
            const totalAmount   = Number(form.amount) || liveItem.amount || 0
            const totalReceived = payments.reduce((s, p) => s + p.amount, 0)
            const remaining     = totalAmount - totalReceived

            const addFile = (type) => (e) => {
              const file = e.target.files?.[0]
              if (!file) return
              const reader = new FileReader()
              reader.onload = async ev => {
                setUploadingFile(true)
                try {
                  // הקובץ נשמר בענן ומאומת; אם ההעלאה נכשלת — נשמר בתוך הרשומה כמו בעבר (לעולם לא הולך לאיבוד)
                  const newFile = await makeFileEntry({
                    id: 'f' + Date.now(),
                    type,
                    fileName: file.name,
                    dataUrl: ev.target.result,
                    uploadedAt: new Date().toISOString(),
                  })
                  // קורא את המצב החי ברגע הכתיבה — לא את הרשימה מרגע הרינדור
                  appendFileToItem(liveItem.id, newFile)
                } finally { setUploadingFile(false) }
              }
              reader.readAsDataURL(file)
              e.target.value = ''
            }

            const removeFile = (fileId) => {
              const target = files.find(f => f.id === fileId)
              const kind = target?.type === 'contract' ? 'החוזה' : 'הקובץ'
              if (!window.confirm(`למחוק את ${kind} "${target?.fileName || ''}"?\nלא ניתן לשחזר.`)) return
              const liveNow = useStore.getState().futureIncome.find(f => f.id === liveItem.id) || liveItem
              const newFiles = getFilesFromItem(liveNow).filter(f => f.id !== fileId)
              const updates = { files: newFiles }
              if (fileId === 'legacy_inv') {
                updates.invoiceFile = null
                updates.invoiceFileName = null
              }
              updateFutureIncome(liveItem.id, updates)
            }

            return (
              <>
                {/* ── קבצים מצורפים ── */}
                <div className="border-t border-gray-100 pt-3 mt-3 space-y-2">
                  <p className="text-xs font-semibold text-gray-500">קבצים מצורפים</p>

                  {files.length > 0 && (
                    <div className="divide-y divide-gray-100 rounded-xl border border-gray-100 overflow-hidden">
                      {files.map(f => {
                        const isInvoice  = f.type === 'invoice'
                        const isContract = f.type === 'contract'
                        const isSchedule = f.type === 'schedule'
                        return (
                          <div key={f.id} className="flex items-center justify-between px-3 py-2 bg-white">
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${isInvoice ? 'bg-blue-100 text-blue-700' : isContract ? 'bg-purple-100 text-purple-700' : isSchedule ? 'bg-teal-100 text-teal-700' : 'bg-green-100 text-green-700'}`}>
                                {isInvoice ? 'חשבונית' : isContract ? 'חוזה' : isSchedule ? 'לוז ימי עבודה' : 'פירוט תשלום'}
                              </span>
                              <button type="button" onClick={() => openFile(f)} className="text-xs text-blue-600 underline truncate text-right">
                                {f.fileName}
                              </button>
                              {f.uploadedAt && <span className="text-[10px] text-gray-400 shrink-0">{formatDate(f.uploadedAt)}</span>}
                            </div>
                            <button type="button" onClick={() => removeFile(f.id)} className="text-red-400 text-xs px-1.5 hover:bg-red-50 rounded shrink-0">✕</button>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  <div className="grid grid-cols-3 gap-2">
                    <label className="flex items-center justify-center gap-1 border-2 border-dashed border-purple-200 rounded-xl py-2.5 cursor-pointer hover:bg-purple-50 transition-colors">
                      <span className="text-sm">📎</span>
                      <span className="text-xs text-purple-600 font-medium">+ חוזה</span>
                      <input type="file" accept="image/*,application/pdf" className="hidden" onChange={addFile('contract')} />
                    </label>
                    <label className="flex items-center justify-center gap-1 border-2 border-dashed border-blue-200 rounded-xl py-2.5 cursor-pointer hover:bg-blue-50 transition-colors">
                      <span className="text-sm">📎</span>
                      <span className="text-xs text-blue-600 font-medium">+ חשבונית</span>
                      <input type="file" accept="image/*,application/pdf" className="hidden" onChange={addFile('invoice')} />
                    </label>
                    <label className="flex items-center justify-center gap-1 border-2 border-dashed border-green-200 rounded-xl py-2.5 cursor-pointer hover:bg-green-50 transition-colors">
                      <span className="text-sm">📎</span>
                      <span className="text-xs text-green-600 font-medium">+ פירוט תשלום</span>
                      <input type="file" accept="image/*,application/pdf" className="hidden" onChange={addFile('payment')} />
                    </label>
                  </div>
                  {uploadingFile && <p className="text-xs text-blue-500 text-center">מעלה את הקובץ לענן…</p>}
                </div>

                {/* ── תשלומים שהתקבלו ── */}
                <div className="border-t border-gray-100 pt-3 mt-3 space-y-2">
                  <p className="text-xs font-semibold text-gray-500">תשלומים שהתקבלו</p>

                  <div className="bg-gray-50 rounded-xl px-3 py-2 space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-gray-500">סכום כולל</span>
                      <span className="font-bold text-gray-800">{formatILS(totalAmount)}</span>
                    </div>
                    <div className="flex justify-between text-xs">
                      <span className="text-gray-500">התקבל עד כה</span>
                      <span className="font-semibold text-green-600">{formatILS(totalReceived)}</span>
                    </div>
                    <div className="flex justify-between text-xs border-t border-gray-200 pt-1">
                      <span className="text-gray-500">נותר</span>
                      <span className={`font-bold ${remaining > 0 ? 'text-orange-600' : 'text-green-600'}`}>{formatILS(remaining)}</span>
                    </div>
                  </div>

                  {payments.length > 0 && (() => {
                    const itemLocked = (confirmedEvents || []).some(e => {
                      const bare = String(e.id || '').replace(/_ro$/, '').replace(/_m\d+$/, '')
                      return bare === liveItem.id
                    })
                    const handleRemovePayment = (paymentId) => {
                      if (itemLocked) {
                        alert('הפריט כבר אושר בלוח הבית. בטל אישור לפני מחיקת תשלום חלקי.')
                        return
                      }
                      if (!window.confirm('למחוק את התשלום?')) return
                      removeIncomePayment(liveItem.id, paymentId)
                    }
                    return (
                      <div className="space-y-1">
                        {payments.map(p => {
                          const acc = accounts.find(a => a.id === p.accountId)
                          const shownBank = p.bankAmount != null ? p.bankAmount : p.amount
                          return (
                            <div key={p.id} className="flex items-center justify-between bg-green-50 rounded-xl px-3 py-1.5 text-xs">
                              <div className="flex-1 min-w-0">
                                <span className="font-semibold text-green-700">{formatILS(shownBank)}</span>
                                <span className="text-gray-400 mr-2">{formatDate(p.date)}{acc ? ' · ' + acc.name : ''}</span>
                              </div>
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); handleRemovePayment(p.id) }}
                                disabled={itemLocked}
                                title={itemLocked ? 'בטל אישור בדשבורד לפני מחיקה' : 'בטל תשלום'}
                                className={`w-7 h-7 flex items-center justify-center text-sm font-bold rounded-full shrink-0 ${itemLocked ? 'text-gray-300 bg-gray-100 cursor-not-allowed' : 'text-red-500 bg-red-50 active:bg-red-200'}`}
                                style={{ touchAction: 'manipulation' }}
                              >✕</button>
                            </div>
                          )
                        })}
                      </div>
                    )
                  })()}

                  <button type="button" onClick={() => setShowPartialModal(true)}
                    className="w-full border-2 border-dashed border-orange-200 text-orange-600 text-xs font-semibold py-2.5 rounded-xl hover:bg-orange-50 transition-colors">
                    + רשום תשלום שהתקבל
                  </button>
                </div>
              </>
            )
          })()}

          {/* ── תשלומים מתוכננים / פעימות (מוצג גם ביצירה וגם בעריכה) ── */}
          {(() => {
            const isEdit = modal !== 'add' && modal?.item
            const liveItem = isEdit ? (futureIncome.find(f => f.id === modal.item.id) || modal.item) : null
            const pulses = isEdit ? (liveItem.scheduledPayments || []) : (form.scheduledPayments || [])
            const totalAmt = Number(form.amount) || liveItem?.amount || 0
            const directPaid = (liveItem?.payments || []).reduce((s, p) => s + (p.amount || 0), 0)
            const setPulses = (next) => {
              if (isEdit) updateFutureIncome(liveItem.id, { scheduledPayments: next })
              else setForm(f => ({ ...f, scheduledPayments: next }))
            }
            return (
              <ScheduledPaymentsSection
                isEdit={isEdit}
                itemId={liveItem?.id}
                item={liveItem}
                pulses={pulses}
                totalAmount={totalAmt}
                directPaymentsTotal={directPaid}
                onSetPulses={setPulses}
                onViewFile={openFile}
              />
            )
          })()}

          {/* ── Project rate defaults ── */}
          <div className="border-t border-gray-100 pt-3 space-y-2">
            {form.projectType === 'commercial' ? (
              <>
                <p className="text-xs font-semibold text-gray-500">פרטי קמפיין</p>
                <div className="bg-orange-50 rounded-xl p-3 space-y-3">
                  <Field label="שם לקוח / מותג">
                    <Input value={form.commercialClient} onChange={v => set('commercialClient', v)} placeholder="למשל: קוקה קולה, פוקס..." />
                  </Field>
                  <div>
                    <div className="flex items-center gap-2 mb-2">
                      <div className="flex-1 h-px bg-amber-300" />
                      <span className="text-xs font-semibold text-amber-600 tracking-wide">פלטפורמה</span>
                      <div className="flex-1 h-px bg-amber-300" />
                    </div>
                    <div className="grid grid-cols-2 gap-1 mt-1">
                      {COMMERCIAL_PLATFORMS.map(p => {
                        const allPlatforms = (form.commercialPlatformList || []).includes('כל פלטפורמה – שיקול דעת הלקוח')
                        return (
                          <label key={p} className={`flex items-center gap-2 text-sm ${allPlatforms ? 'opacity-30 cursor-not-allowed' : 'cursor-pointer'}`}>
                            <input
                              type="checkbox"
                              disabled={allPlatforms}
                              checked={(form.commercialPlatformList || []).includes(p)}
                              onChange={e => {
                                const list = form.commercialPlatformList || []
                                set('commercialPlatformList', e.target.checked ? [...list, p] : list.filter(x => x !== p))
                              }}
                            />
                            {p}
                          </label>
                        )
                      })}
                      {(form.commercialPlatformList || []).includes('אחר') && (
                        <div className="col-span-2 mt-1">
                          <input
                            type="text"
                            value={form.commercialPlatformOther || ''}
                            onChange={e => set('commercialPlatformOther', e.target.value)}
                            placeholder="פרט..."
                            className="w-full border-2 border-gray-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-blue-500 bg-white"
                          />
                        </div>
                      )}
                      <label className="col-span-2 flex items-center justify-center gap-2 mt-1 cursor-pointer text-indigo-700 font-semibold text-xs border border-indigo-200 rounded-lg py-1.5 px-2 bg-indigo-50">
                        <input
                          type="checkbox"
                          checked={(form.commercialPlatformList || []).includes('כל פלטפורמה – שיקול דעת הלקוח')}
                          onChange={e => {
                            const list = form.commercialPlatformList || []
                            set('commercialPlatformList', e.target.checked ? [...list, 'כל פלטפורמה – שיקול דעת הלקוח'] : list.filter(x => x !== 'כל פלטפורמה – שיקול דעת הלקוח'))
                          }}
                        />
                        כל פלטפורמה – שיקול דעת הלקוח
                      </label>
                    </div>
                  </div>
                  <Field label="ימי צילום לפי חוזה" hint="השאר ריק אם לא מוגבל">
                    <Input type="number" value={form.commercialShootDaysContract} onChange={v => set('commercialShootDaysContract', v)} placeholder="0" />
                  </Field>
                  {Number(form.commercialShootDaysContract) > 0 && (() => {
                    const used = commercialShootDaysUsed(form.sessions)
                    const total = Number(form.commercialShootDaysContract)
                    const pct = Math.min(used / total, 1)
                    const isOver = used >= total
                    return (
                      <div className="mt-1 mb-2">
                        <div className="flex justify-between text-xs font-semibold mb-1">
                          <span className={isOver ? 'text-red-600' : 'text-orange-600'}>📷 ימי צילום</span>
                          <span className={isOver ? 'text-red-600' : 'text-orange-700'}>{used} / {total}</span>
                        </div>
                        <div className="w-full bg-orange-100 rounded-full h-1.5">
                          <div className={`h-1.5 rounded-full transition-all ${isOver ? 'bg-red-500' : 'bg-orange-400'}`} style={{ width: `${pct * 100}%` }} />
                        </div>
                      </div>
                    )
                  })()}
                  <div className="border-t border-orange-200 pt-2 space-y-2">
                    <p className="text-[11px] font-semibold text-orange-700">תוספות לפי חוזה (אופציונלי)</p>
                    <div className="grid grid-cols-3 gap-2">
                      <Field label="שעות ביום"><Input type="number" value={form.commercialDayHours} onChange={v => set('commercialDayHours', v)} placeholder="13" /></Field>
                      <Field label="₪ לשעה חורגת"><Input type="number" value={form.commercialOvertimeRate} onChange={v => set('commercialOvertimeRate', v)} placeholder="5000" /></Field>
                      <Field label="₪ ליום נוסף"><Input type="number" value={form.commercialExtraDayRate} onChange={v => set('commercialExtraDayRate', v)} placeholder="25000" /></Field>
                    </div>
                    <p className="text-[10px] text-gray-400 leading-snug">הסכומים לפני מע״מ. יום עבודה נמדד מתחילת עבודה (כולל איפור ושיער) עד סיום, בלי נסיעות. ריק = לא מחושב.</p>
                  </div>
                </div>
              </>
            ) : form.projectType === 'dubbing' ? (
              <>
                <p className="text-xs font-semibold text-gray-500">תעריפי דיבוב (שח"ם)</p>
                <div className="bg-pink-50 rounded-xl p-3 space-y-3">
                  <Field label="סוג הפקה">
                    <Select value={form.dubbingProductionType} onChange={v => {
                      const preset = DUBBING_RATE_PRESETS[v] || DUBBING_RATE_PRESETS.major
                      set('dubbingProductionType', v)
                      set('dubbingFirstHourRate', preset.firstHour)
                      set('dubbingHalfHourRate', preset.halfHour)
                      set('dubbingSongBonus', preset.songBonus)
                    }} options={[
                      { value: 'major', label: '🎬 מייג\'ור (Disney, Paramount...)' },
                      { value: 'independent', label: '🎥 עצמאי' },
                      { value: 'tv', label: '📺 טלוויזיה' },
                    ]} />
                  </Field>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="שעה ראשונה (₪)">
                      <Input type="number" value={form.dubbingFirstHourRate} onChange={v => set('dubbingFirstHourRate', v)} />
                    </Field>
                    <Field label="חצי שעה נוספת (₪)">
                      <Input type="number" value={form.dubbingHalfHourRate} onChange={v => set('dubbingHalfHourRate', v)} />
                    </Field>
                  </div>
                  <Field label="תוספת שיר סולו/דואט (₪)">
                    <Input type="number" value={form.dubbingSongBonus} onChange={v => set('dubbingSongBonus', v)} />
                  </Field>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="טריילר — סכום קבוע (₪)">
                      <Input type="number" value={form.dubbingTrailerFee} onChange={v => set('dubbingTrailerFee', v)} placeholder="200" />
                    </Field>
                    <Field label="סרט — לשעה (₪)">
                      <Input type="number" value={form.dubbingFilmHourRate} onChange={v => set('dubbingFilmHourRate', v)} placeholder="166" />
                    </Field>
                  </div>
                </div>
              </>
            ) : (
            <>
            <p className="text-xs font-semibold text-gray-500">תעריפי ברירת מחדל</p>
            {form.projectType === 'theater' ? (
              <div className="bg-purple-50 rounded-xl p-3 space-y-3">
                <Field label="מחיר הצגה (₪)">
                  <Input type="number" value={form.theaterShowPrice} onChange={v => set('theaterShowPrice', v)} placeholder="0" />
                </Field>
                <Field label="תעריף חזרות מוסכם לפני עלייה (₪)">
                  <Input type="number" value={form.theaterRehearsalTotal} onChange={v => set('theaterRehearsalTotal', v)} placeholder="0" />
                </Field>
                {(() => {
                  const total = Number(form.theaterRehearsalTotal) || 0
                  if (total <= 0) return null
                  const paid = (form.sessions || [])
                    .filter(s => s.type !== 'הצגה')
                    .reduce((sum, s) => sum + (s.amount || 0), 0)
                  const remaining = total - paid
                  const pct = Math.min(Math.round((paid / total) * 100), 100)
                  return (
                    <div className="bg-purple-100 rounded-lg px-3 py-2 space-y-1.5">
                      <div className="flex justify-between text-xs">
                        <span className="text-gray-500">שולם</span>
                        <span className="font-bold text-purple-700">{formatILS(paid)} / {formatILS(total)}</span>
                      </div>
                      <div className="w-full bg-purple-200 rounded-full h-2">
                        <div className="bg-purple-600 h-2 rounded-full transition-all" style={{ width: `${pct}%` }} />
                      </div>
                      <div className="flex justify-between text-xs">
                        <span className="text-gray-500">נותר</span>
                        <span className={`font-bold ${remaining > 0 ? 'text-orange-600' : 'text-green-600'}`}>{formatILS(remaining)}</span>
                      </div>
                    </div>
                  )
                })()}
                <Field label="חזרה בודדת / רענון (₪)">
                  <Input type="number" value={form.theaterPostRehearsal} onChange={v => set('theaterPostRehearsal', v)} placeholder="0" />
                </Field>
              </div>
            ) : form.projectType === 'lecture' ? (
              <>
                <p className="text-xs font-semibold text-gray-500">פרטי התקשרות</p>
                <div className="bg-teal-50 rounded-xl p-3 space-y-3">
                  {modal !== 'add' ? (
                    <div className="space-y-0.5">
                      <div className="text-sm font-semibold text-teal-700">
                        {LECTURE_EVENT_OPTIONS.find(o => o.value === form.lectureEventType)?.label || '🎤 הרצאה'}
                      </div>
                      {form.lectureClient && <div className="text-xs text-gray-500">{form.lectureClient}</div>}
                      {Number(form.lectureCountContract) > 0 && (
                        <div className="text-xs text-gray-400">{form.lectureCountContract} אירועים מוסכמים</div>
                      )}
                    </div>
                  ) : (
                    <>
                      <Field label="סוג אירוע">
                        <Select value={form.lectureEventType || 'הרצאה'} onChange={v => set('lectureEventType', v)} options={LECTURE_EVENT_OPTIONS} />
                      </Field>
                      <Field label="גוף מזמין">
                        <Input value={form.lectureClient} onChange={v => set('lectureClient', v)} placeholder="חברה / עמותה / בית ספר..." />
                      </Field>
                      <Field label="מספר אירועים מוסכם" hint="השאר ריק אם לא מוגבל">
                        <Input type="number" value={form.lectureCountContract} onChange={v => {
                          const n = Number(v) || 0
                          const curDates = form.lectureEventDates || []
                          const curTimes = form.lectureEventTimes || []
                          const curLocs = form.lectureEventLocations || []
                          const firstTime = curTimes[0] || ''
                          const firstLoc = curLocs[0] || ''
                          setForm(f => ({
                            ...f,
                            lectureCountContract: v,
                            lectureEventDates: Array.from({ length: n }, (_, i) => curDates[i] || ''),
                            lectureEventTimes: Array.from({ length: n }, (_, i) => f.lectureTimeSameForAll ? firstTime : (curTimes[i] || '')),
                            lectureEventLocations: Array.from({ length: n }, (_, i) => f.lectureLocationSameForAll ? firstLoc : (curLocs[i] || ''))
                          }))
                        }} placeholder="0" />
                      </Field>
                      {Number(form.lectureCountContract) > 0 && (() => {
                        const done = (form.sessions || []).filter(s => LECTURE_EVENT_TYPE_VALUES.includes(s.type)).length
                        const total = Number(form.lectureCountContract)
                        const pct = Math.min(done / total, 1)
                        const isOver = done >= total
                        return (
                          <div className="mt-1 mb-1">
                            <div className="flex justify-between text-xs font-semibold mb-1">
                              <span className={isOver ? 'text-red-600' : 'text-teal-600'}>🎤 אירועים שבוצעו</span>
                              <span className={isOver ? 'text-red-600' : 'text-teal-700'}>{done} / {total}</span>
                            </div>
                            <div className="w-full bg-teal-100 rounded-full h-1.5">
                              <div className={`h-1.5 rounded-full transition-all ${isOver ? 'bg-red-500' : 'bg-teal-400'}`} style={{ width: `${pct * 100}%` }} />
                            </div>
                          </div>
                        )
                      })()}
                      {Number(form.lectureCountContract) > 0 && (
                        <div className="space-y-2">
                          {Array.from({ length: Math.min(Number(form.lectureCountContract), 30) }, (_, i) => (
                            <div key={i} className="bg-white rounded-xl border border-teal-200 p-3 space-y-2">
                              <p className="text-xs font-semibold text-teal-600 pb-1.5 border-b border-teal-100">אירוע {i + 1}</p>
                              <div>
                                <label className="block text-xs font-medium text-gray-600 mb-1">תאריך</label>
                                <Input type="date" value={(form.lectureEventDates || [])[i] || ''} onChange={v => {
                                  const dates = [...(form.lectureEventDates || [])]
                                  dates[i] = v
                                  set('lectureEventDates', dates)
                                }} />
                              </div>
                              <div>
                                <label className="block text-xs font-medium text-gray-600 mb-1">שעה</label>
                                {i > 0 && form.lectureTimeSameForAll ? (
                                  <div className="w-full border-2 border-gray-100 rounded-xl px-3 py-2.5 text-xs bg-gray-50 text-gray-400 text-center">
                                    {(form.lectureEventTimes || [])[i] || '—'}
                                  </div>
                                ) : (
                                  <TimePicker value={(form.lectureEventTimes || [])[i] || ''} onChange={v => {
                                    if (form.lectureTimeSameForAll) {
                                      const n = Math.min(Number(form.lectureCountContract), 30)
                                      set('lectureEventTimes', Array.from({ length: n }, () => v))
                                    } else {
                                      const times = [...(form.lectureEventTimes || [])]
                                      times[i] = v
                                      set('lectureEventTimes', times)
                                    }
                                  }} placeholder="בחר שעה" />
                                )}
                              </div>
                              {i === 0 && Number(form.lectureCountContract) > 1 && (
                                <label className="flex items-center gap-2 px-1 cursor-pointer">
                                  <input type="checkbox" checked={!!form.lectureTimeSameForAll} onChange={e => {
                                    const checked = e.target.checked
                                    const firstTime = (form.lectureEventTimes || [])[0] || ''
                                    const n = Number(form.lectureCountContract) || 0
                                    setForm(f => ({ ...f, lectureTimeSameForAll: checked, lectureEventTimes: checked ? Array.from({ length: n }, () => firstTime) : f.lectureEventTimes }))
                                  }} />
                                  <span className="text-xs font-medium text-gray-500">שעה זהה לכולם</span>
                                </label>
                              )}
                              <div>
                                <label className="block text-xs font-medium text-gray-600 mb-1">מיקום</label>
                                {i > 0 && form.lectureLocationSameForAll ? (
                                  <div className="w-full border-2 border-gray-100 rounded-xl px-3 py-2.5 text-xs bg-gray-50 text-gray-400">{(form.lectureEventLocations || [])[i] || '—'}</div>
                                ) : (
                                  <Input value={(form.lectureEventLocations || [])[i] || ''} onChange={v => {
                                    if (form.lectureLocationSameForAll) {
                                      const n = Math.min(Number(form.lectureCountContract), 30)
                                      set('lectureEventLocations', Array.from({ length: n }, () => v))
                                    } else {
                                      const locs = [...(form.lectureEventLocations || [])]
                                      locs[i] = v
                                      set('lectureEventLocations', locs)
                                    }
                                  }} placeholder="עיר / כתובת" />
                                )}
                              </div>
                              {i === 0 && Number(form.lectureCountContract) > 1 && (
                                <label className="flex items-center gap-2 px-1 cursor-pointer">
                                  <input type="checkbox" checked={!!form.lectureLocationSameForAll} onChange={e => {
                                    const checked = e.target.checked
                                    const firstLoc = (form.lectureEventLocations || [])[0] || ''
                                    const n = Number(form.lectureCountContract) || 0
                                    setForm(f => ({ ...f, lectureLocationSameForAll: checked, lectureEventLocations: checked ? Array.from({ length: n }, () => firstLoc) : f.lectureEventLocations }))
                                  }} />
                                  <span className="text-xs font-medium text-gray-500">מיקום זהה לכולם</span>
                                </label>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                  {modal !== 'add' && Number(form.lectureCountContract) > 0 && (
                    <div className="space-y-2 pt-1">
                      <p className="text-xs font-semibold text-gray-500">אירועים מתוכננים</p>
                      {Array.from({ length: Math.min(Number(form.lectureCountContract), 30) }, (_, i) => {
                        const alreadyAdded = (form.sessions || []).some(s => s.plannedEventIndex === i)
                        const isEditing = editingEventIndex === i
                        const date = (form.lectureEventDates || [])[i]
                        const time = (form.lectureEventTimes || [])[i]
                        const location = (form.lectureEventLocations || [])[i]
                        return (
                          <div key={i} className={`rounded-xl border ${alreadyAdded ? 'bg-teal-50 border-teal-100' : 'bg-white border-teal-200'}`}>
                            <div className="flex items-center justify-between p-2.5 gap-3">
                              <div className="flex-1 text-xs space-y-0.5">
                                <div className="font-semibold text-gray-700">אירוע {i + 1}</div>
                                {form.lectureClient && <div className="text-gray-500">{form.lectureClient}</div>}
                                {date && <div className="text-gray-400">{formatDate(date)}</div>}
                                {time && <div className="text-gray-400">{time}</div>}
                                {location && <div className="text-gray-400">{location}</div>}
                                {!form.lectureClient && !date && !time && !location && <div className="text-gray-400">ללא פרטים</div>}
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <button onClick={() => setEditingEventIndex(isEditing ? null : i)} className="text-gray-400 hover:text-gray-600 p-1" title="ערוך">
                                  <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor"><path d="M13.586 3.586a2 2 0 112.828 2.828l-.793.793-2.828-2.828.793-.793zM11.379 5.793L3 14.172V17h2.828l8.38-8.379-2.83-2.828z" /></svg>
                                </button>
                                {alreadyAdded ? (
                                  <span className="text-teal-500 font-bold text-base">✓</span>
                                ) : (
                                  <button onClick={() => addPlannedEvent(i)} className="text-xs font-semibold text-white bg-teal-500 px-3 py-1.5 rounded-lg">✓ בוצע</button>
                                )}
                              </div>
                            </div>
                            {isEditing && (
                              <div className="px-2.5 pb-2.5 space-y-2 border-t border-teal-100 pt-2.5">
                                <div>
                                  <label className="block text-xs font-medium text-gray-600 mb-1">תאריך</label>
                                  <Input type="date" value={(form.lectureEventDates || [])[i] || ''} onChange={v => {
                                    const dates = [...(form.lectureEventDates || [])]
                                    dates[i] = v
                                    set('lectureEventDates', dates)
                                    if (modal?.item) updateFutureIncome(modal.item.id, { lectureEventDates: dates })
                                  }} />
                                </div>
                                <div>
                                  <label className="block text-xs font-medium text-gray-600 mb-1">שעה</label>
                                  <TimePicker value={(form.lectureEventTimes || [])[i] || ''} onChange={v => {
                                    const times = [...(form.lectureEventTimes || [])]
                                    times[i] = v
                                    set('lectureEventTimes', times)
                                    if (modal?.item) updateFutureIncome(modal.item.id, { lectureEventTimes: times })
                                  }} placeholder="בחר שעה" />
                                </div>
                                <div>
                                  <label className="block text-xs font-medium text-gray-600 mb-1">מיקום</label>
                                  <Input value={(form.lectureEventLocations || [])[i] || ''} onChange={v => {
                                    const locs = [...(form.lectureEventLocations || [])]
                                    locs[i] = v
                                    set('lectureEventLocations', locs)
                                    if (modal?.item) updateFutureIncome(modal.item.id, { lectureEventLocations: locs })
                                  }} placeholder="עיר / כתובת" />
                                </div>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </>
            ) : form.projectType !== 'other' ? (
              <div className="bg-indigo-50 rounded-xl p-3 space-y-3">
                <Field label="תעריף יום צילום (₪)" hint="משמש בסיס לחישוב חזרות, מדידות ושעות נוספות">
                  <Input type="number" value={form.photoDayRate} onChange={v => set('photoDayRate', v)} placeholder="0" />
                </Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="שעות ביום צילום (לפי החוזה)" hint="ברירת מחדל שח״ם: 10">
                    <Input type="number" value={form.baseHours} onChange={v => setBaseHours(v)} placeholder="10" />
                  </Field>
                  <Field label="ערך שעה נוספת (₪)" hint="ריק = תעריף ÷ שעות היום">
                    <Input type="number" value={form.overtimeHourlyRate} onChange={v => set('overtimeHourlyRate', v)} placeholder="אוטומטי" />
                  </Field>
                </div>
                {(() => {
                  const rateN = Number(form.photoDayRate) || 0
                  const B = photoDayOpts.baseHours
                  const hourly = photoDayOpts.hourlyRate ?? (rateN > 0 ? rateN / B : 0)
                  const warns = validateTiers(form.overtimeTiers || [], B)
                  return (
                    <div className="space-y-1 -mt-1">
                      {rateN > 0 && (
                        <p className="text-[11px] text-indigo-700">
                          ערך שעה: {formatILS(hourly, { maximumFractionDigits: 2 })}
                          {photoDayOpts.hourlyRate == null ? ` (${formatILS(rateN)} ÷ ${B})` : ' (לפי החוזה)'}
                          {' · '}שעות נוספות מהשעה ה-{B + 1}
                        </p>
                      )}
                      {B !== STANDARD_BASE_HOURS && (
                        <p className="text-[11px] text-gray-500">החוזה קובע {B} שעות ליום (במקום 10 של שח״ם) — המדרגות למטה זזו בהתאם.</p>
                      )}
                      {warns.map((w, i) => (
                        <p key={i} className="text-[11px] text-amber-700 bg-amber-50 rounded-lg px-2 py-1">⚠️ {w}</p>
                      ))}
                    </div>
                  )
                })()}
                <Field label="שעות ביום שישי (לפי החוזה)" hint="ריק = אותן שעות כמו שאר הימים. כשמזינים יום צילום בתאריך של יום שישי — החישוב עובר לשעות האלה אוטומטית">
                  <Input type="number" value={form.fridayBaseHours} onChange={v => set('fridayBaseHours', v)} placeholder="זהה לשאר הימים" />
                </Field>
                {Number(form.fridayBaseHours) > 0 && Number(form.photoDayRate) > 0 && Number(form.fridayBaseHours) !== photoDayOpts.baseHours && (
                  <p className="text-[11px] text-indigo-700 -mt-2 mb-2">
                    ביום שישי: יום בסיס של {Number(form.fridayBaseHours)} שעות, שעות נוספות מהשעה ה-{Number(form.fridayBaseHours) + 1}
                    {photoDayOpts.hourlyRate == null ? ` · ערך שעה ${formatILS(Number(form.photoDayRate) / Number(form.fridayBaseHours), { maximumFractionDigits: 2 })}` : ''}
                  </p>
                )}
                <div className="space-y-1 mb-3">
                  <label className="flex items-center gap-2 text-xs text-gray-700">
                    <input type="checkbox" checked={!!form.firstRehearsalUnpaid} onChange={e => setTerm('firstRehearsalUnpaid', e.target.checked)} />
                    חזרה ראשונה ללא תשלום (לפי החוזה)
                  </label>
                  <label className="flex items-center gap-2 text-xs text-gray-700">
                    <input type="checkbox" checked={!!form.fittingsUnpaid} onChange={e => setTerm('fittingsUnpaid', e.target.checked)} />
                    מדידות ללא תשלום (לפי החוזה)
                  </label>
                  <label className="flex items-center gap-2 text-xs text-gray-700">
                    <input type="checkbox" checked={!!form.rehearsalNoSingleFloor} onChange={e => set('rehearsalNoSingleFloor', e.target.checked)} />
                    בלי רצפה לחזרה בודדת — כל חזרה לפי בלוקים של שעתיים (סוכם)
                  </label>
                  {(form.firstRehearsalUnpaid || form.fittingsUnpaid) && (
                    <p className="text-[11px] text-gray-500">רישום כזה נכנס בסכום 0. כדי לשלם בכל זאת, הפעל ברישום ״סכום ידני״.</p>
                  )}
                  {Object.keys(form.termOverrides || {}).length > 0 && (
                    <p className="text-[11px] text-indigo-700">הבחירה שלך נשמרת — סריקה חדשה של החוזה לא תשנה אותה.</p>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="% לכל בלוק שעתיים">
                    <Input type="number" value={form.rehearsalPct12} onChange={v => set('rehearsalPct12', v)} placeholder="15" />
                  </Field>
                  <Field label="% חזרה בודדת בפרויקט">
                    <Input type="number" value={form.rehearsalPct3plus} onChange={v => set('rehearsalPct3plus', v)} placeholder="30" />
                  </Field>
                </div>
                <div>
                  <p className="text-xs font-medium text-gray-600 mb-1.5">מדרגות שעות נוספות ביום צילום</p>
                  {(form.overtimeTiers || []).map((tier, idx) => (
                    <div key={idx} className="flex items-center gap-2 mb-1.5">
                      <span className="text-xs text-gray-500 whitespace-nowrap">החל משעה</span>
                      <input
                        type="number"
                        value={tier.fromHour ?? ''}
                        onChange={e => {
                          const val = e.target.value === '' ? '' : Number(e.target.value)
                          set('overtimeTiers', (form.overtimeTiers || []).map((t, i) => i === idx ? { ...t, fromHour: val } : t))
                        }}
                        className="w-14 border border-gray-200 rounded-lg px-2 py-1 text-xs bg-white text-center"
                      />
                      <span className="text-xs text-gray-500">=</span>
                      <input
                        type="number"
                        value={tier.pct ?? ''}
                        onChange={e => {
                          const val = e.target.value === '' ? '' : Number(e.target.value)
                          set('overtimeTiers', (form.overtimeTiers || []).map((t, i) => i === idx ? { ...t, pct: val } : t))
                        }}
                        className="w-16 border border-gray-200 rounded-lg px-2 py-1 text-xs bg-white text-center"
                      />
                      <span className="text-xs text-gray-500">%</span>
                      <button
                        type="button"
                        onClick={() => set('overtimeTiers', (form.overtimeTiers || []).filter((_, i) => i !== idx))}
                        className="text-red-400 text-xs px-1.5 hover:bg-red-50 rounded mr-auto"
                      >✕</button>
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      const tiers = form.overtimeTiers || []
                      const last = tiers[tiers.length - 1]
                      const nextFrom = last ? (Number(last.fromHour) || photoDayOpts.baseHours) + 2 : photoDayOpts.baseHours + 1
                      set('overtimeTiers', [...tiers, { fromHour: nextFrom, pct: 200 }])
                    }}
                    className="text-xs text-indigo-600 font-medium mt-1"
                  >+ הוסף מדרגה</button>
                </div>
              </div>
            ) : null}
            </>
            )}
          </div>

          {/* ── Work sessions ── */}
          <div className="border-t border-gray-100 pt-3 space-y-2">
            <p className="text-xs font-semibold text-gray-500">{form.projectType === 'commercial' ? 'תיעוד פעילויות' : form.projectType === 'dubbing' ? 'פירוט הקלטות' : form.projectType === 'lecture' ? 'פירוט הרצאות' : form.projectType === 'other' ? 'פירוט הכנסות' : 'פירוט ימי עבודה'}</p>

            {/* Existing sessions */}
            {viewSessions.length > 0 && (
              <div className="divide-y divide-gray-100 rounded-xl border border-gray-100 overflow-hidden mb-2">
                {viewSessions.map(ws => {
                  const isBeingEdited = editingSessId === ws.id
                  return (
                    <div key={ws.id} className={isBeingEdited ? 'bg-indigo-50' : 'bg-white'}>
                    <div className="flex items-center justify-between px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-gray-700">{COMMERCIAL_TYPE_LABELS[ws.type] || ws.type}{isBeingEdited && <span className="text-[10px] text-indigo-600 mr-2">· בעריכה</span>}</p>
                        <p className="text-xs text-gray-400">
                          {ws.date ? formatDate(ws.date) : 'ללא תאריך'} · {formatSessionDetail(ws)}
                        </p>
                        {ws.notes && (
                          <p className="text-xs text-gray-500 italic">{ws.notes}</p>
                        )}
                        {ws.setLocation && (
                          <p className={`text-xs font-medium ${ws.setIsAboveThreshold ? 'text-orange-500' : 'text-green-600'}`}>
                            {ws.setIsAboveThreshold ? '🚗' : '📍'} {ws.setLocation}{ws.setDistanceKm != null ? ` (${ws.setDistanceKm} ק״מ) — ${ws.setIsAboveThreshold ? 'מהבית' : 'מהסט'}` : ''}
                          </p>
                        )}
                        {ws.overtimeAmt > 0 && (
                          <p className="text-xs text-orange-400">כולל שעות נוספות: {formatILS(ws.overtimeAmt)}</p>
                        )}
                        {ws.commercialOvertimeAmount > 0 && (
                          <p className="text-xs text-orange-600 font-medium">⏱ {ws.commercialDateHours} שעות ביום · חריגה {ws.commercialOvertimeHours} ש׳ = {formatILS(ws.commercialOvertimeAmount)} + מע״מ</p>
                        )}
                        {ws.commercialExtraDay && (
                          <p className="text-xs text-orange-600 font-medium">➕ יום מעבר למכסה{Number(ws.commercialExtraDayAmount) > 0 ? ` = ${formatILS(ws.commercialExtraDayAmount)} + מע״מ` : ''}</p>
                        )}
                        {isRehearsalSingleBonus(ws) && (
                          <p className="text-[11px] text-amber-600 leading-snug">⚠️ חזרה/מדידה בודדת בפרויקט (30%). הוספת רישום חזרה/מדידה נוסף תהפוך אותה ל-15% לכל שעתיים.</p>
                        )}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {ws.amount != null && <span className={`text-sm font-bold ml-1 ${ws.amount > 0 ? 'text-green-600' : 'text-gray-400'}`}>{formatILS(ws.amount)}</span>}
                        <button
                          type="button"
                          onClick={() => startEditSess(ws)}
                          title="ערוך רישום"
                          className="w-7 h-7 flex items-center justify-center text-sm rounded-full text-indigo-500 bg-indigo-50 active:bg-indigo-200"
                        >✎</button>
                        <button
                          type="button"
                          onClick={() => removeSessFromForm(ws.id)}
                          title="מחק רישום"
                          className="w-7 h-7 flex items-center justify-center text-sm font-bold rounded-full text-red-500 bg-red-50 active:bg-red-200"
                        >✕</button>
                      </div>
                    </div>
                    <div className="px-3 pb-2">
                    {(() => {
                      // פירוט החישוב של יום הצילום — כדי שתמיד אפשר יהיה להוכיח מאיפה הסכום (מול הסוכנות)
                      const d = describePhotoDayCalc(ws)
                      if (!d) return null
                      const open = openCalcIds.includes(ws.id)
                      return (
                        <div>
                          <button
                            type="button"
                            onClick={() => setOpenCalcIds(ids => open ? ids.filter(i => i !== ws.id) : [...ids, ws.id])}
                            className="text-[11px] text-indigo-500 font-medium"
                          >{open ? 'הסתר פירוט חישוב ▴' : 'פירוט חישוב ▾'}</button>
                          {open && (
                            <div className="mt-1 bg-indigo-50 rounded-lg px-2 py-1.5 space-y-0.5">
                              <p className="text-[11px] text-indigo-700 font-semibold">{d.hours} שעות · יום של {d.baseHours} שעות</p>
                              {d.lines.map((l, i) => (
                                <div key={i} className="flex justify-between gap-2 text-[11px] text-gray-600">
                                  <span>{l.label}</span>
                                  <span className="shrink-0">{formatILS(l.amount, { maximumFractionDigits: 2 })}</span>
                                </div>
                              ))}
                              <div className="flex justify-between text-[11px] font-bold text-green-700 border-t border-indigo-100 pt-0.5">
                                <span>סה״כ</span>
                                <span>{formatILS(d.total, { maximumFractionDigits: 2 })}</span>
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })()}
                    </div>
                    </div>
                  )
                })}
                {form.projectType === 'commercial' ? (
                  <>
                    <div className="flex justify-between px-3 py-2 bg-orange-50">
                      <span className="text-xs font-semibold text-orange-700">סה״כ פעילויות</span>
                      <span className="text-sm font-bold text-orange-700">{viewSessions.length}</span>
                    </div>
                    {(() => {
                      const ex = commercialExtrasSummary(viewSessions)
                      if (!(ex.total > 0)) return null
                      return (
                        <div className="px-3 py-2 bg-amber-50 space-y-0.5">
                          <div className="flex justify-between">
                            <span className="text-xs font-semibold text-amber-800">תוספות לפי חוזה (לפני מע״מ)</span>
                            <span className="text-sm font-bold text-amber-800">{formatILS(ex.total)}</span>
                          </div>
                          {ex.overtimeAmount > 0 && <p className="text-[11px] text-amber-700">שעות חורגות: {ex.overtimeHours} ש׳ = {formatILS(ex.overtimeAmount)}</p>}
                          {ex.extraDaysAmount > 0 && <p className="text-[11px] text-amber-700">ימים מעבר למכסה: {ex.extraDays} = {formatILS(ex.extraDaysAmount)}</p>}
                          <p className="text-[10px] text-gray-400">לא נכלל בסכום ההכנסה למעלה</p>
                        </div>
                      )
                    })()}
                  </>
                ) : (
                  <div className="flex justify-between px-3 py-2 bg-green-50">
                    <span className="text-xs font-semibold text-green-700">סה״כ</span>
                    <span className="text-sm font-bold text-green-700">{formatILS((form.sessions || []).reduce((s, w) => s + (w.amount || 0), 0))}</span>
                  </div>
                )}
              </div>
            )}

            {/* ── ימי עבודה / צילום מתוכננים (plannedShootDates) ── */}
            {['film', 'theater', 'commercial', 'dubbing'].includes(form.projectType) && (
              <div className="bg-purple-100 border-2 border-purple-300 rounded-2xl p-3">
                <div className="flex items-center justify-between mb-2.5">
                  <span className="text-sm font-bold text-gray-700">ימי עבודה / צילום</span>
                  <label
                    onDragOver={e => { e.preventDefault(); setWorkDayDragActive(true) }}
                    onDragLeave={() => setWorkDayDragActive(false)}
                    onDrop={e => { e.preventDefault(); setWorkDayDragActive(false); scanWorkDays(e.dataTransfer.files?.[0]) }}
                    className={`flex items-center gap-1.5 text-xs font-bold text-purple-700 border border-dashed rounded-xl px-2.5 py-1.5 cursor-pointer transition-colors ${workDayDragActive ? 'bg-purple-200 border-purple-500 ring-2 ring-purple-300' : 'bg-purple-50 border-purple-300 hover:bg-purple-100'} ${scanWorkDaysLoading ? 'opacity-60 pointer-events-none' : ''}`}
                  >
                    {scanWorkDaysLoading
                      ? <svg className="animate-spin w-4 h-4 text-purple-600 shrink-0" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"/></svg>
                      : <span className="text-sm">📄</span>}
                    {scanWorkDaysLoading ? 'סורק...' : workDayDragActive ? 'שחרר כאן' : 'סריקת ימי עבודה'}
                    <input type="file" accept="image/*,application/pdf" className="hidden" onChange={e => { scanWorkDays(e.target.files?.[0]); e.target.value = '' }} />
                  </label>
                </div>

                {(form.plannedShootDates || []).length > 0 && (
                  <div className="flex flex-col gap-1.5 mb-3">
                    {[...(form.plannedShootDates || [])].sort((a, b) => (a.date || '').localeCompare(b.date || '')).map(d => (
                      <div key={d.id} className="flex items-center gap-2 bg-gray-50 rounded-xl px-2.5 py-1.5 text-xs">
                        <span className="font-bold text-gray-800 shrink-0">{d.date ? d.date.split('-').reverse().join('/') : 'ללא תאריך'}</span>
                        {(d.startTime || d.endTime) && <span className="text-gray-500 shrink-0">{d.startTime || ''}{d.endTime ? `–${d.endTime}` : ''}</span>}
                        {d.location && <span className="text-gray-500 truncate">· {d.location}</span>}
                        <button type="button" onClick={() => removeWorkDayFromForm(d.id)} className="mr-auto text-gray-300 hover:text-red-500 text-sm shrink-0">✕</button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2">
                  <Field label="תאריך"><Input type="date" value={newWorkDay.date} onChange={v => setNewWorkDay(s => ({ ...s, date: v }))} /></Field>
                  <Field label="מיקום"><Input value={newWorkDay.location} onChange={v => setNewWorkDay(s => ({ ...s, location: v }))} placeholder="אופציונלי" /></Field>
                  <Field label="משעה">
                    <TimePicker value={newWorkDay.startTime} onChange={v => setNewWorkDay(s => ({ ...s, startTime: v }))} defaultHint="10:00" label="משעה" onPicked={() => setTimeout(() => setAutoOpenWorkDayEnd(true), 150)} />
                  </Field>
                  <Field label="עד שעה">
                    <TimePicker value={newWorkDay.endTime} onChange={v => setNewWorkDay(s => ({ ...s, endTime: v }))} defaultHint={offsetTime(newWorkDay.startTime, 2) || '12:00'} label="עד שעה" triggerOpen={autoOpenWorkDayEnd} onOpenHandled={() => setAutoOpenWorkDayEnd(false)} minTime={newWorkDay.startTime || null} />
                  </Field>
                </div>
                <button type="button" disabled={!newWorkDay.date} onClick={addWorkDayToForm}
                  className="w-full bg-indigo-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl mt-2">הוסף יום +</button>
              </div>
            )}

            {/* New session adder */}
            <div className="bg-gray-50 rounded-xl p-3 space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <Field label="סוג">
                  <Select value={newSess.type} onChange={v => setNewSess(s => ({ ...s, type: v }))} options={form.projectType === 'commercial' ? COMMERCIAL_SESSION_TYPES : form.projectType === 'theater' ? THEATER_SESSION_TYPES : form.projectType === 'dubbing' ? DUBBING_SESSION_TYPES : form.projectType === 'lecture' ? LECTURE_SESSION_TYPES : FILM_SESSION_TYPES} />
                </Field>
                <Field label="תאריך">
                  <Input type="date" value={newSess.date} onChange={v => setNewSess(s => ({ ...s, date: v }))} />
                </Field>
              </div>

              {/* בחירה מהירה מימי הצילום המתוכננים שטרם נוצלו */}
              {newSess.type === 'יום צילום' && (() => {
                const usedDates = new Set((form.sessions || []).filter(s => s.id !== editingSessId).map(s => s.date).filter(Boolean))
                const avail = (form.plannedShootDates || []).filter(d => d.date && !usedDates.has(d.date)).sort((a, b) => a.date.localeCompare(b.date))
                if (avail.length === 0) return null
                return (
                  <div className="flex flex-wrap gap-1.5">
                    <span className="text-[11px] text-gray-400 self-center">ימים מתוכננים:</span>
                    {avail.map(d => (
                      <button key={d.id} type="button"
                        onClick={() => setNewSess(s => ({ ...s, date: d.date, setLocation: d.location || s.setLocation }))}
                        className={`text-[11px] px-2 py-1 rounded-lg border ${newSess.date === d.date ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-indigo-700 border-indigo-200'}`}>
                        {formatDate(d.date)}{d.location ? ` · ${d.location}` : ''}
                      </button>
                    ))}
                  </div>
                )
              })()}

              {/* ═══ מיקום סט ═══ */}
              {newSess.type === 'יום צילום' && (
                <div className="space-y-1">
                  <Field label="מיקום סט">
                    <div className="flex gap-2">
                      <Input
                        value={newSess.setLocation}
                        onChange={onSetLocationChange}
                        placeholder="למשל: הרצליה, באר שבע, ירושלים..."
                      />
                      <button
                        type="button"
                        disabled={distLoading || !newSess.setLocation || newSess.setLocation.trim().length < 3}
                        onClick={() => { clearTimeout(distTimerRef.current); lookupDistance(newSess.setLocation.trim()) }}
                        className="shrink-0 px-3 py-2 bg-blue-600 text-white text-xs font-semibold rounded-xl disabled:opacity-40"
                      >
                        {distLoading ? '...' : 'בדוק'}
                      </button>
                    </div>
                  </Field>
                  {newSess.setDistanceKm != null && (
                    <div className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold ${newSess.setIsAboveThreshold ? 'bg-orange-50 text-orange-700' : 'bg-green-50 text-green-700'}`}>
                      <span>{newSess.setIsAboveThreshold ? '🚗' : '📍'}</span>
                      <span>{newSess.setDistanceKm} ק״מ מהבית</span>
                      <span className="mr-auto">—</span>
                      <span>{newSess.setIsAboveThreshold ? 'חישוב משעת האיסוף (מעל 20 ק״מ)' : 'חישוב מהגעה לסט'}</span>
                    </div>
                  )}
                  {newSess.setIsAboveThreshold && newSess.setDistanceKm != null && getTravelHours() == null && (
                    <p className="text-[11px] text-orange-600">מעל 20 ק״מ: החישוב הוא משעת האיסוף עד שעת החזור — מלא שעת איסוף ושעת חזור למטה.</p>
                  )}
                  {distError && newSess.setDistanceKm == null && (
                    <p className="text-[11px] text-gray-400">לא הצלחתי לחשב את המרחק אוטומטית. אפשר ללחוץ שוב על ״בדוק״ או לבחור ידנית ״כולל נסיעות״.</p>
                  )}
                </div>
              )}

              {/* ═══ Photo day ═══ */}
              {newSess.type === 'יום צילום' && (() => {
                const rate = Number(form.photoDayRate) || 0
                const shootH = getEffectiveWorkHours()
                const travelH = getTravelHours()
                const hasTravel = travelH != null && travelH > 0
                const useTravel = !!newSess.useTravelForCalc && hasTravel
                const hoursForCalc = useTravel ? travelH : shootH
                const terms  = photoDayTermsForDate({ date: newSess.date, baseHours: photoDayOpts.baseHours, fridayBaseHours: form.fridayBaseHours, hourlyRate: photoDayOpts.hourlyRate, tiers: form.overtimeTiers || DEFAULT_OT_TIERS })
                const tiers  = terms.tiers
                const termOpts = { baseHours: terms.baseHours, hourlyRate: terms.hourlyRate }
                const calc    = computePhotoDayAmount(hoursForCalc, rate, tiers, termOpts)
                const altCalc = hasTravel && shootH > 0
                  ? computePhotoDayAmount(useTravel ? shootH : travelH, rate, tiers, termOpts)
                  : null
                const finalAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : calc.total
                const canAdd = newSess.manualMode ? newSess.manualAmount !== '' : finalAmt > 0
                return (
                  <>
                    <div className="bg-white rounded-lg p-2 space-y-2">
                      <p className="text-xs text-gray-500 font-medium">שעות הצילום (לחישוב)</p>
                      <div className="grid grid-cols-2 gap-2" dir="rtl">
                        <Field label="תחילת צילומים">
                          <TimePicker
                            value={newSess.shootStart}
                            onChange={v => setNewSess(s => ({ ...s, shootStart: v }))}
                            defaultHint="10:00"
                            label="תחילת צילומים"
                            onPicked={() => setTimeout(() => setAutoOpenEnd(true), 150)}
                          />
                        </Field>
                        <Field label="סיום צילומים">
                          <TimePicker
                            value={newSess.shootEnd}
                            onChange={v => setNewSess(s => ({ ...s, shootEnd: v }))}
                            defaultHint={offsetTime(newSess.shootStart, 9) || '17:00'}
                            label="סיום צילומים"
                            triggerOpen={autoOpenEnd}
                            onOpenHandled={() => setAutoOpenEnd(false)}
                            minTime={newSess.shootStart || null}
                          />
                        </Field>
                      </div>
                      <p className="text-xs text-gray-500 font-medium">שעות איסוף וחזור (אופציונלי)</p>
                      <div className="grid grid-cols-2 gap-2" dir="rtl">
                        <Field label="שעת איסוף">
                          <TimePicker
                            value={newSess.pickupTime}
                            onChange={v => setNewSess(s => ({ ...s, pickupTime: v }))}
                            defaultHint={offsetTime(newSess.shootStart, -1) || '07:00'}
                            label="שעת איסוף"
                            onPicked={() => setTimeout(() => setAutoOpenReturn(true), 150)}
                          />
                        </Field>
                        <Field label="שעת חזור">
                          <TimePicker
                            value={newSess.returnTime}
                            onChange={v => setNewSess(s => ({ ...s, returnTime: v }))}
                            defaultHint={offsetTime(newSess.shootEnd, 1) || '18:00'}
                            label="שעת חזור"
                            triggerOpen={autoOpenReturn}
                            onOpenHandled={() => setAutoOpenReturn(false)}
                            minTime={newSess.pickupTime || null}
                          />
                        </Field>
                      </div>
                      <Field label="שעות לחישוב (עשרוני — לעקיפת זמנים)" hint="השאר ריק כדי לחשב אוטומטית מזמני הצילום">
                        <Input type="number" value={newSess.workHours} onChange={v => setNewSess(s => ({ ...s, workHours: v }))} placeholder={`${shootH || 0}`} step="0.25" />
                      </Field>
                    </div>

                    {/* Rate used + warning */}
                    {rate === 0 ? (
                      <div className="bg-yellow-50 rounded-lg px-3 py-2 text-xs text-yellow-700">
                        ⚠ הגדר "תעריף יום צילום" למעלה כדי שהחישוב יפעל אוטומטית — או הפעל "סכום ידני"
                      </div>
                    ) : (
                      <div className="text-xs text-gray-500">תעריף יום צילום שמשמש: <span className="font-semibold text-gray-700">{formatILS(rate)}</span></div>
                    )}

                    {/* Calculation mode selector — shoot hours vs travel hours */}
                    {!newSess.manualMode && (shootH > 0 || hasTravel) && (
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => setNewSess(s => ({ ...s, useTravelForCalc: false }))}
                          className={`py-2 px-2 rounded-lg text-xs font-semibold transition-colors ${!useTravel ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-400'}`}
                        >
                          <div>לפי שעות צילום</div>
                          <div className="text-xs opacity-80 font-normal">{shootH || 0} שעות</div>
                        </button>
                        <button
                          type="button"
                          disabled={!hasTravel}
                          onClick={() => setNewSess(s => ({ ...s, useTravelForCalc: true }))}
                          className={`py-2 px-2 rounded-lg text-xs font-semibold transition-colors ${useTravel ? 'bg-indigo-600 text-white' : hasTravel ? 'bg-gray-100 text-gray-400' : 'bg-gray-50 text-gray-300 cursor-not-allowed'}`}
                        >
                          <div>כולל נסיעות</div>
                          <div className="text-xs opacity-80 font-normal">{hasTravel ? `${travelH} שעות` : 'מלא שעות איסוף וחזור'}</div>
                        </button>
                      </div>
                    )}

                    {/* Breakdown of the SELECTED mode */}
                    {!newSess.manualMode && hoursForCalc > 0 && rate > 0 && (
                      <div className="bg-white rounded-lg p-2 space-y-1 border border-indigo-200">
                        <p className="text-xs font-semibold text-indigo-700">
                          חישוב {useTravel ? 'כולל נסיעות' : 'לפי שעות צילום'} — {hoursForCalc} שעות
                        </p>
                        {terms.friday && <p className="text-[11px] text-indigo-500">יום שישי — לפי {terms.baseHours} שעות ביום (לפי החוזה)</p>}
                        {calc.breakdown.map((b, i) => (
                          <div key={i} className="flex justify-between text-xs">
                            <span className="text-gray-500">{b.label}</span>
                            <span className="font-medium text-gray-700">{formatILS(b.amount)}</span>
                          </div>
                        ))}
                        <div className="flex justify-between text-sm pt-1 border-t border-gray-100">
                          <span className="font-semibold text-green-700">סה״כ</span>
                          <span className="font-bold text-green-700">{formatILS(calc.total)}</span>
                        </div>
                      </div>
                    )}

                    {/* Comparison note — amount for the OTHER mode */}
                    {!newSess.manualMode && altCalc && rate > 0 && (
                      <p className="text-xs text-gray-400 text-center">
                        הערה: לפי {useTravel ? 'שעות צילום' : 'סך כולל נסיעות'} הסכום היה {formatILS(altCalc.total)}
                      </p>
                    )}

                    {/* Manual override toggle */}
                    <label className="flex items-center gap-2 text-xs text-gray-600">
                      <input
                        type="checkbox"
                        checked={!!newSess.manualMode}
                        onChange={e => setNewSess(s => ({ ...s, manualMode: e.target.checked }))}
                      />
                      סכום ידני (עוקף את החישוב)
                    </label>
                    {newSess.manualMode && (
                      <Field label="סכום ידני (₪)">
                        <Input type="number" value={newSess.manualAmount} onChange={v => setNewSess(s => ({ ...s, manualAmount: v }))} placeholder="0" />
                      </Field>
                    )}

                    <Field label="הערה">
                      <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} disabled={!canAdd} className="w-full bg-blue-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום · ' : '+ הוסף רישום · '}{formatILS(finalAmt)}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                        ביטול עריכה
                      </button>
                    )}
                  </>
                )
              })()}

              {/* ═══ Rehearsal / fitting ═══ */}
              {(newSess.type === 'חזרות' || newSess.type === 'מדידות') && (() => {
                const rate = Number(form.photoDayRate) || 0
                const autoH = (newSess.shootStart && newSess.shootEnd)
                  ? roundUpQuarter(timeDiffHours(newSess.shootStart, newSess.shootEnd))
                  : 0
                const h = newSess.hours !== '' ? Number(newSess.hours) : autoH
                const willBeSingle = !form.rehearsalNoSingleFloor && (form.sessions || []).filter(s => (s.type === 'חזרות' || s.type === 'מדידות') && s.id !== editingSessId).length === 0
                const calc = computeRehearsalAmount(h, rate, form.rehearsalPct12, form.rehearsalPct3plus, willBeSingle)
                const p12n = (Number(form.rehearsalPct12) || 15) / 100
                const p3n  = (Number(form.rehearsalPct3plus) || 30) / 100
                const singleBonusActive = willBeSingle && p3n > Math.ceil(roundUpQuarter(h) / 2) * p12n
                const candId = editingSessId || '__new__'
                const othersNow = (form.sessions || []).filter(s => s.id !== editingSessId)
                const unpaidNow = !newSess.manualMode && rehearsalUnpaidIds([...othersNow, { id: candId, type: newSess.type, date: newSess.date || null }], form).has(candId)
                const finalAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : (unpaidNow ? 0 : calc.total)
                const canAdd = newSess.manualMode ? newSess.manualAmount !== '' : (unpaidNow || finalAmt > 0)
                return (
                  <>
                    <Field label="מיקום">
                      <Input value={newSess.rehearsalLocation} onChange={v => setNewSess(s => ({ ...s, rehearsalLocation: v }))} placeholder="שם מקום / אולם / סטודיו..." />
                    </Field>
                    <div className="bg-white rounded-lg p-2 space-y-2">
                      <p className="text-xs text-gray-500 font-medium">שעות חזרה (לחישוב)</p>
                      <div className="grid grid-cols-2 gap-2" dir="rtl">
                        <Field label="תחילת חזרה">
                          <TimePicker
                            value={newSess.shootStart}
                            onChange={v => setNewSess(s => ({ ...s, shootStart: v }))}
                            defaultHint="10:00"
                            label="תחילת חזרה"
                            onPicked={() => setTimeout(() => setAutoOpenEnd(true), 150)}
                          />
                        </Field>
                        <Field label="סיום חזרה">
                          <TimePicker
                            value={newSess.shootEnd}
                            onChange={v => setNewSess(s => ({ ...s, shootEnd: v }))}
                            defaultHint={offsetTime(newSess.shootStart, 3) || '13:00'}
                            label="סיום חזרה"
                            triggerOpen={autoOpenEnd}
                            onOpenHandled={() => setAutoOpenEnd(false)}
                            minTime={newSess.shootStart || null}
                          />
                        </Field>
                      </div>
                      <Field label="שעות לחישוב (עשרוני — לעקיפת זמנים)" hint="השאר ריק כדי לחשב אוטומטית מזמני החזרה">
                        <Input type="number" value={newSess.hours} onChange={v => setNewSess(s => ({ ...s, hours: v }))} placeholder={`${autoH || 0}`} step="0.25" />
                      </Field>
                    </div>

                    {rate === 0 ? (
                      <div className="bg-yellow-50 rounded-lg px-3 py-2 text-xs text-yellow-700">
                        ⚠ הגדר "תעריף יום צילום" למעלה כדי שהחישוב יפעל אוטומטית — או הפעל "סכום ידני"
                      </div>
                    ) : (
                      <div className="text-xs text-gray-500">
                        תעריף יום צילום: <span className="font-semibold text-gray-700">{formatILS(rate)}</span>
                        {' · '}
                        בלוק שעתיים: {form.rehearsalPct12 || 15}% · {form.rehearsalNoSingleFloor ? 'בלי רצפה לחזרה בודדת' : `חזרה בודדת: ${form.rehearsalPct3plus || 30}%`}
                      </div>
                    )}

                    {unpaidNow && (
                      <div className="bg-emerald-50 rounded-lg px-3 py-2 text-xs text-emerald-800">
                        ללא תשלום לפי החוזה — הסכום 0 (הרישום נשמר לתיעוד). כדי לשלם בכל זאת, סמן ״סכום ידני״ למטה.
                      </div>
                    )}
                    {!newSess.manualMode && !unpaidNow && h > 0 && rate > 0 && (
                      <div className="bg-white rounded-lg p-2 space-y-1">
                        {calc.breakdown.map((b, i) => (
                          <div key={i} className="flex justify-between text-xs">
                            <span className="text-gray-500">{b.label}</span>
                            <span className="font-medium text-gray-700">{formatILS(b.amount)}</span>
                          </div>
                        ))}
                        <div className="flex justify-between text-sm pt-1 border-t border-gray-100">
                          <span className="font-semibold text-green-700">סה״כ</span>
                          <span className="font-bold text-green-700">{formatILS(calc.total)}</span>
                        </div>
                        {singleBonusActive && (
                          <p className="text-[11px] text-amber-600 leading-snug pt-1">⚠️ חזרה/מדידה בודדת בפרויקט (30%). הוספת רישום חזרה/מדידה נוסף תהפוך אותה ל-15% לכל שעתיים.</p>
                        )}
                      </div>
                    )}

                    <label className="flex items-center gap-2 text-xs text-gray-600">
                      <input
                        type="checkbox"
                        checked={!!newSess.manualMode}
                        onChange={e => setNewSess(s => ({ ...s, manualMode: e.target.checked }))}
                      />
                      סכום ידני (עוקף את החישוב)
                    </label>
                    {newSess.manualMode && (
                      <Field label="סכום ידני (₪)">
                        <Input type="number" value={newSess.manualAmount} onChange={v => setNewSess(s => ({ ...s, manualAmount: v }))} placeholder="0" />
                      </Field>
                    )}

                    <Field label="הערה">
                      <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} disabled={!canAdd} className="w-full bg-blue-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום · ' : '+ הוסף רישום · '}{formatILS(finalAmt)}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                        ביטול עריכה
                      </button>
                    )}
                  </>
                )
              })()}

              {/* ═══ Theater: חזרות חודשיות — סכום ידני מול סכום כולל ═══ */}
              {newSess.type === 'חזרות חודשיות' && (() => {
                const amt = Number(newSess.manualAmount) || 0
                const totalBudget = Number(form.theaterRehearsalTotal) || 0
                const paidSoFar = (form.sessions || [])
                  .filter(s => s.type === 'חזרות חודשיות')
                  .reduce((sum, s) => sum + (s.amount || 0), 0)
                return (
                  <>
                    <Field label="חודש">
                      <Input type="month" value={newSess.theaterMonth} onChange={v => setNewSess(s => ({ ...s, theaterMonth: v }))} />
                    </Field>
                    <Field label="מיקום">
                      <Input value={newSess.theaterLocation} onChange={v => setNewSess(s => ({ ...s, theaterLocation: v }))} placeholder="שם התיאטרון / עיר" />
                    </Field>
                    <Field label="סכום שהתקבל (₪)">
                      <Input type="number" value={newSess.manualAmount} onChange={v => setNewSess(s => ({ ...s, manualAmount: v }))} placeholder="0" />
                    </Field>
                    {totalBudget > 0 && (
                      <div className="bg-purple-50 rounded-lg px-3 py-2 space-y-1.5">
                        <div className="flex justify-between text-xs">
                          <span className="text-gray-500">שולם עד כה</span>
                          <span className="font-bold text-purple-700">{formatILS(paidSoFar)} / {formatILS(totalBudget)}</span>
                        </div>
                        <div className="w-full bg-purple-200 rounded-full h-2">
                          <div className="bg-purple-600 h-2 rounded-full transition-all" style={{ width: `${Math.min(Math.round((paidSoFar / totalBudget) * 100), 100)}%` }} />
                        </div>
                        {amt > 0 && (
                          <div className="flex justify-between text-xs">
                            <span className="text-gray-500">נותר אחרי רישום זה</span>
                            <span className={`font-bold ${(totalBudget - paidSoFar - amt) > 0 ? 'text-orange-600' : 'text-green-600'}`}>{formatILS(totalBudget - paidSoFar - amt)}</span>
                          </div>
                        )}
                      </div>
                    )}
                    <Field label="הערה">
                      <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} disabled={newSess.manualAmount === '' || newSess.manualAmount === undefined} className="w-full bg-purple-700 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום · ' : '+ הוסף רישום · '}{formatILS(amt)}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                        ביטול עריכה
                      </button>
                    )}
                  </>
                )
              })()}

              {/* ═══ Theater types (other than חזרות חודשיות) ═══ */}
              {form.projectType === 'theater' && newSess.type !== 'חזרות חודשיות' && newSess.type !== 'אחר' && (() => {
                const theaterTypes = {
                  'הצגה':                      'theaterShowPrice',
                  'חזרה אחרי עלייה':           'theaterPostRehearsal',
                  'חזרת רענון':                'theaterPostRehearsal',
                  'חזרת מקומים באולם חדש':    'theaterPostRehearsal',
                  'חזרת טקסט':                 'theaterPostRehearsal',
                  'צילומי טריילר':             'theaterPostRehearsal',
                  'צילומי הצגה':               'theaterPostRehearsal',
                }
                const rateKey = theaterTypes[newSess.type]
                const price = rateKey ? Number(form[rateKey]) || 0 : 0
                const showAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : price
                const canAdd = newSess.manualMode ? !!newSess.manualAmount : price > 0
                return (
                  <>
                    <Field label="מיקום">
                      <Input value={newSess.theaterLocation} onChange={v => setNewSess(s => ({ ...s, theaterLocation: v }))} placeholder="שם האולם / עיר" />
                    </Field>
                    <div className="grid grid-cols-2 gap-2" dir="rtl">
                      <Field label="שעת התחלה">
                        <TimePicker
                          value={newSess.shootStart}
                          onChange={v => setNewSess(s => ({ ...s, shootStart: v }))}
                          defaultHint={newSess.type === 'הצגה' ? '20:00' : '10:00'}
                          label="שעת התחלה"
                          onPicked={() => setTimeout(() => setAutoOpenEnd(true), 150)}
                        />
                      </Field>
                      <Field label="שעת סיום">
                        <TimePicker
                          value={newSess.shootEnd}
                          onChange={v => setNewSess(s => ({ ...s, shootEnd: v }))}
                          defaultHint={offsetTime(newSess.shootStart, newSess.type === 'הצגה' ? 2 : 3) || (newSess.type === 'הצגה' ? '22:00' : '13:00')}
                          label="שעת סיום"
                          triggerOpen={autoOpenEnd}
                          onOpenHandled={() => setAutoOpenEnd(false)}
                          minTime={newSess.shootStart || null}
                        />
                      </Field>
                    </div>
                    {rateKey && !newSess.manualMode && price > 0 && (
                      <div className="bg-purple-100 rounded-xl px-3 py-2 flex justify-between text-sm">
                        <span className="text-gray-600">{newSess.type}</span>
                        <span className="font-bold text-purple-700">{formatILS(price)}</span>
                      </div>
                    )}
                    <label className="flex items-center gap-2 px-1 cursor-pointer">
                      <input type="checkbox" checked={!!newSess.manualMode} onChange={e => setNewSess(s => ({ ...s, manualMode: e.target.checked }))} className="w-4 h-4 rounded border-gray-300 text-purple-600 focus:ring-purple-500" />
                      <span className="text-xs font-medium text-gray-600">סכום ידני (עוקף את החישוב)</span>
                    </label>
                    {newSess.manualMode && (
                      <Field label="סכום ידני (₪)">
                        <Input type="number" value={newSess.manualAmount} onChange={v => setNewSess(s => ({ ...s, manualAmount: v }))} placeholder="0" />
                      </Field>
                    )}
                    <Field label="הערה">
                      <Textarea value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} disabled={!canAdd} className="w-full bg-purple-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום' : 'הוסף רישום +'}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">ביטול עריכה</button>
                    )}
                  </>
                )
              })()}

              {/* ═══ Commercial types ═══ */}
              {form.projectType === 'commercial' && newSess.type !== 'אחר' && (() => {
                const shootDaysUsed = commercialShootDaysUsed(form.sessions)
                const isCommShoot = isCommercialShootType(newSess.type)
                const contractDays = Number(form.commercialShootDaysContract) || 0
                const isCommRehearsal = ['חזרה מסחרי', 'מדידות מסחרי'].includes(newSess.type)
                return (
                  <>
                    {isCommRehearsal && (
                      <div className="bg-white rounded-lg p-2 space-y-2">
                        <p className="text-xs text-gray-500 font-medium">שעות {newSess.type === 'חזרה מסחרי' ? 'חזרה' : 'מדידות'}</p>
                        <div className="grid grid-cols-2 gap-2" dir="rtl">
                          <Field label="תחילה">
                            <TimePicker
                              value={newSess.shootStart}
                              onChange={v => setNewSess(s => ({ ...s, shootStart: v }))}
                              defaultHint="10:00"
                              label="תחילה"
                              onPicked={() => setTimeout(() => setAutoOpenEnd(true), 150)}
                            />
                          </Field>
                          <Field label="סיום">
                            <TimePicker
                              value={newSess.shootEnd}
                              onChange={v => setNewSess(s => ({ ...s, shootEnd: v }))}
                              defaultHint={offsetTime(newSess.shootStart, 3) || '13:00'}
                              label="סיום"
                              triggerOpen={autoOpenEnd}
                              onOpenHandled={() => setAutoOpenEnd(false)}
                              minTime={newSess.shootStart || null}
                            />
                          </Field>
                        </div>
                      </div>
                    )}
                    {isCommShoot && (
                      <div className="bg-white rounded-lg p-2 space-y-2">
                        <p className="text-xs text-gray-500 font-medium">שעות היום (לחישוב שעות חורגות)</p>
                        <div className="grid grid-cols-3 gap-2" dir="rtl">
                          <Field label="איסוף">
                            <TimePicker value={newSess.pickupTime} onChange={v => setNewSess(s => ({ ...s, pickupTime: v }))} defaultHint="06:00" label="שעת איסוף (לא נספרת)" />
                          </Field>
                          <Field label="תחילת עבודה">
                            <TimePicker
                              value={newSess.shootStart}
                              onChange={v => setNewSess(s => ({ ...s, shootStart: v }))}
                              defaultHint="08:00"
                              label="תחילת עבודה (כולל איפור ושיער)"
                              onPicked={() => setTimeout(() => setAutoOpenEnd(true), 150)}
                            />
                          </Field>
                          <Field label="סיום">
                            <TimePicker
                              value={newSess.shootEnd}
                              onChange={v => setNewSess(s => ({ ...s, shootEnd: v }))}
                              defaultHint={offsetTime(newSess.shootStart, 10) || '18:00'}
                              label="סיום צילום"
                              triggerOpen={autoOpenEnd}
                              onOpenHandled={() => setAutoOpenEnd(false)}
                            />
                          </Field>
                        </div>
                        <p className="text-[10px] text-gray-400 leading-snug">שעת האיסוף לא נספרת. יום עבודה נמדד מתחילת עבודה (כולל איפור ושיער) עד סיום.</p>
                        {(() => {
                          const h = commercialSessionHours(newSess)
                          if (!h) return null
                          const cand = { id: editingSessId || '__preview__', type: newSess.type, date: newSess.date || null, shootStart: newSess.shootStart, shootEnd: newSess.shootEnd }
                          const others = (form.sessions || []).filter(s => s.id !== editingSessId)
                          const out = applyCommercialDays([...others, cand], commercialTermsFrom(form)).find(s => s.id === cand.id) || cand
                          return (
                            <div className="text-[11px] space-y-0.5">
                              <p className="text-gray-600 font-semibold">⏱ {h} שעות עבודה{out.commercialDateHours && out.commercialDateHours !== h ? ` · ${out.commercialDateHours} שעות באותו יום` : ''}</p>
                              {out.commercialOvertimeAmount > 0 && <p className="text-orange-600 font-semibold">חריגה של {out.commercialOvertimeHours} ש׳ = {formatILS(out.commercialOvertimeAmount)} + מע״מ</p>}
                              {out.commercialExtraDay && <p className="text-orange-600 font-semibold">➕ יום מעבר למכסה{Number(out.commercialExtraDayAmount) > 0 ? ` = ${formatILS(out.commercialExtraDayAmount)} + מע״מ` : ''}</p>}
                            </div>
                          )
                        })()}
                      </div>
                    )}
                    <Field label="מיקום">
                      <Input value={newSess.setLocation || ''} onChange={v => setNewSess(s => ({ ...s, setLocation: v }))} placeholder="למשל: תל אביב, סטודיו, ירושלים..." />
                    </Field>
                    <Field label="פירוט">
                      <Input value={newSess.commercialNote} onChange={v => setNewSess(s => ({ ...s, commercialNote: v }))} placeholder="למשל: צילום בסטודיו, פגישת הפקה..." />
                    </Field>

                    {isCommShoot && contractDays > 0 && (
                      <div className={`flex items-center justify-between px-3 py-2 rounded-lg text-xs font-semibold ${shootDaysUsed >= contractDays ? 'bg-red-50 text-red-700' : 'bg-orange-50 text-orange-700'}`}>
                        <span>📷 ימי צילום</span>
                        <span>{shootDaysUsed} / {contractDays}</span>
                      </div>
                    )}

                    <Field label="הערה">
                      <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} className="w-full bg-orange-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום' : '+ הוסף רישום'}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                        ביטול עריכה
                      </button>
                    )}
                  </>
                )
              })()}

              {/* ═══ Dubbing: הקלטה / השלמה ═══ */}
              {form.projectType === 'dubbing' && (newSess.type === 'הקלטה' || newSess.type === 'השלמה') && (() => {
                // Auto-calc hours from start/end times
                const autoH = (newSess.dubbingStart && newSess.dubbingEnd)
                  ? roundUpQuarter(timeDiffHours(newSess.dubbingStart, newSess.dubbingEnd))
                  : 0
                const h = newSess.dubbingHours !== '' ? Number(newSess.dubbingHours) : autoH
                const firstHR = Number(form.dubbingFirstHourRate) || 0
                const halfHR = Number(form.dubbingHalfHourRate) || 0
                const hasSong = !!newSess.dubbingHasSong
                const songB = Number(form.dubbingSongBonus) || 0
                const computed = h > 0 ? computeDubbingAmount(h, firstHR, halfHR, hasSong, songB) : 0
                return (
                  <>
                    <Field label="מיקום (סטודיו)">
                      <Input value={newSess.dubbingLocation} onChange={v => setNewSess(s => ({ ...s, dubbingLocation: v }))} placeholder="שם הסטודיו / עיר..." />
                    </Field>
                    <div className="bg-white rounded-lg p-2 space-y-2">
                      <p className="text-xs text-gray-500 font-medium">שעות הקלטה</p>
                      <div className="grid grid-cols-2 gap-2" dir="rtl">
                        <Field label="תחילת הקלטה">
                          <TimePicker
                            value={newSess.dubbingStart}
                            onChange={v => setNewSess(s => ({ ...s, dubbingStart: v, dubbingHours: '' }))}
                            defaultHint="10:00"
                            label="תחילת הקלטה"
                            onPicked={() => setTimeout(() => setAutoOpenDubbingEnd(true), 150)}
                          />
                        </Field>
                        <Field label="סיום הקלטה">
                          <TimePicker
                            value={newSess.dubbingEnd}
                            onChange={v => setNewSess(s => ({ ...s, dubbingEnd: v, dubbingHours: '' }))}
                            defaultHint={offsetTime(newSess.dubbingStart, 2) || '12:00'}
                            label="סיום הקלטה"
                            triggerOpen={autoOpenDubbingEnd}
                            onOpenHandled={() => setAutoOpenDubbingEnd(false)}
                            minTime={newSess.dubbingStart || null}
                          />
                        </Field>
                      </div>
                      <Field label="שעות לחישוב (עשרוני)" hint="השאר ריק כדי לחשב אוטומטית מהזמנים">
                        <Input type="number" step="0.25" value={newSess.dubbingHours} onChange={v => setNewSess(s => ({ ...s, dubbingHours: v }))} placeholder={autoH > 0 ? String(autoH) : '0'} />
                      </Field>
                    </div>

                    <label className="flex items-center gap-2 px-1 cursor-pointer">
                      <input type="checkbox" checked={!!newSess.dubbingHasSong} onChange={e => setNewSess(s => ({ ...s, dubbingHasSong: e.target.checked }))}
                        className="w-4 h-4 rounded border-gray-300 text-pink-600 focus:ring-pink-500" />
                      <span className="text-xs font-medium text-gray-600">🎵 שיר סולו / דואט (+{songB}₪)</span>
                    </label>

                    {h > 0 && (
                      <div className="bg-pink-100 rounded-xl p-3 space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="text-gray-500">שעה ראשונה</span>
                          <span className="font-bold text-pink-700">{formatILS(firstHR)}</span>
                        </div>
                        {h > 1 && (
                          <div className="flex justify-between text-xs">
                            <span className="text-gray-500">{Math.ceil((h - 1) / 0.5)} × חצי שעה ({halfHR}₪)</span>
                            <span className="font-bold text-pink-700">{formatILS(Math.ceil((h - 1) / 0.5) * halfHR)}</span>
                          </div>
                        )}
                        {hasSong && (
                          <div className="flex justify-between text-xs">
                            <span className="text-gray-500">🎵 תוספת שיר</span>
                            <span className="font-bold text-pink-700">{formatILS(songB)}</span>
                          </div>
                        )}
                        <div className="flex justify-between text-sm border-t border-pink-300 pt-1 mt-1">
                          <span className="font-semibold text-gray-700">סה"כ</span>
                          <span className="font-bold text-pink-700">{formatILS(computed)}</span>
                        </div>
                      </div>
                    )}

                    <Field label="הערה">
                      <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} disabled={h <= 0} className="w-full bg-pink-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום' : '+ הוסף רישום'}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                        ביטול עריכה
                      </button>
                    )}
                  </>
                )
              })()}

              {/* ═══ Dubbing: טריילר ═══ */}
              {form.projectType === 'dubbing' && newSess.type === 'טריילר' && (
                <>
                  <Field label="מיקום (סטודיו)">
                    <Input value={newSess.dubbingLocation} onChange={v => setNewSess(s => ({ ...s, dubbingLocation: v }))} placeholder="שם הסטודיו / עיר..." />
                  </Field>
                  <div className="bg-pink-100 rounded-xl p-3">
                    <div className="flex justify-between text-sm">
                      <span className="font-semibold text-gray-700">סה״כ</span>
                      <span className="font-bold text-pink-700">{formatILS(Number(form.dubbingTrailerFee) || 200)}</span>
                    </div>
                  </div>
                  <Field label="הערה">
                    <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                  </Field>
                  <button onClick={addSessToForm} className="w-full bg-pink-600 text-white text-sm font-semibold py-2 rounded-xl">
                    {editingSessId ? 'עדכן רישום' : '+ הוסף רישום'}
                  </button>
                  {editingSessId && (
                    <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                      ביטול עריכה
                    </button>
                  )}
                </>
              )}

              {/* ═══ Dubbing: סרט ═══ */}
              {form.projectType === 'dubbing' && newSess.type === 'סרט' && (() => {
                const autoH = (newSess.dubbingStart && newSess.dubbingEnd)
                  ? roundUpQuarter(timeDiffHours(newSess.dubbingStart, newSess.dubbingEnd))
                  : 0
                const h = newSess.dubbingHours !== '' ? Number(newSess.dubbingHours) : autoH
                const filmRate = Number(form.dubbingFilmHourRate) || 166
                const computed = Math.round(h * filmRate)
                const finalAmt = newSess.manualMode ? (Number(newSess.manualAmount) || 0) : computed
                const canAdd = newSess.manualMode ? finalAmt > 0 : h > 0
                return (
                  <>
                    <Field label="מיקום (סטודיו)">
                      <Input value={newSess.dubbingLocation} onChange={v => setNewSess(s => ({ ...s, dubbingLocation: v }))} placeholder="שם הסטודיו / עיר..." />
                    </Field>
                    <div className="bg-white rounded-lg p-2 space-y-2">
                      <p className="text-xs text-gray-500 font-medium">שעות הקלטה</p>
                      <div className="grid grid-cols-2 gap-2" dir="rtl">
                        <Field label="תחילת הקלטה">
                          <TimePicker
                            value={newSess.dubbingStart}
                            onChange={v => setNewSess(s => ({ ...s, dubbingStart: v, dubbingHours: '' }))}
                            defaultHint="10:00"
                            label="תחילת הקלטה"
                            onPicked={() => setTimeout(() => setAutoOpenDubbingEnd(true), 150)}
                          />
                        </Field>
                        <Field label="סיום הקלטה">
                          <TimePicker
                            value={newSess.dubbingEnd}
                            onChange={v => setNewSess(s => ({ ...s, dubbingEnd: v, dubbingHours: '' }))}
                            defaultHint={offsetTime(newSess.dubbingStart, 2) || '12:00'}
                            label="סיום הקלטה"
                            triggerOpen={autoOpenDubbingEnd}
                            onOpenHandled={() => setAutoOpenDubbingEnd(false)}
                            minTime={newSess.dubbingStart || null}
                          />
                        </Field>
                      </div>
                      <Field label="שעות לחישוב (עשרוני)" hint="השאר ריק כדי לחשב אוטומטית מהזמנים">
                        <Input type="number" step="0.25" value={newSess.dubbingHours} onChange={v => setNewSess(s => ({ ...s, dubbingHours: v }))} placeholder={autoH > 0 ? String(autoH) : '0'} />
                      </Field>
                    </div>
                    {!newSess.manualMode && h > 0 && (
                      <div className="bg-pink-100 rounded-xl p-3 space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="text-gray-500">{h} שעות × ₪{filmRate}</span>
                          <span className="font-bold text-pink-700">{formatILS(computed)}</span>
                        </div>
                        <div className="flex justify-between text-sm border-t border-pink-300 pt-1 mt-1">
                          <span className="font-semibold text-gray-700">סה״כ</span>
                          <span className="font-bold text-pink-700">{formatILS(computed)}</span>
                        </div>
                      </div>
                    )}
                    <label className="flex items-center gap-2 px-1 cursor-pointer">
                      <input type="checkbox" checked={!!newSess.manualMode}
                        onChange={e => setNewSess(s => ({ ...s, manualMode: e.target.checked }))}
                        className="w-4 h-4 rounded border-gray-300 text-pink-600 focus:ring-pink-500" />
                      <span className="text-xs font-medium text-gray-600">סכום ידני (עוקף את החישוב)</span>
                    </label>
                    {newSess.manualMode && (
                      <Field label="סכום ידני (₪)">
                        <Input type="number" value={newSess.manualAmount} onChange={v => setNewSess(s => ({ ...s, manualAmount: v }))} placeholder="0" />
                      </Field>
                    )}
                    <Field label="הערה">
                      <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} disabled={!canAdd} className="w-full bg-pink-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום' : '+ הוסף רישום'}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                        ביטול עריכה
                      </button>
                    )}
                  </>
                )
              })()}

              {/* ═══ Lecture ═══ */}
              {form.projectType === 'lecture' && (() => {
                const amount = Number(newSess.manualAmount) || 0
                const canAdd = !!newSess.date || !!newSess.lectureName || amount > 0
                return (
                  <>
                    <Field label="שם ההרצאה">
                      <Input value={newSess.lectureName} onChange={v => setNewSess(s => ({ ...s, lectureName: v }))} placeholder="נושא / כותרת ההרצאה" />
                    </Field>
                    <Field label="גוף מזמין">
                      <Input value={newSess.lectureClient} onChange={v => setNewSess(s => ({ ...s, lectureClient: v }))} placeholder="חברה / עמותה / בית ספר..." />
                    </Field>
                    <Field label="מיקום">
                      <Input value={newSess.lectureLocation} onChange={v => setNewSess(s => ({ ...s, lectureLocation: v }))} placeholder="עיר / כתובת" />
                    </Field>
                    <div className="grid grid-cols-2 gap-2" dir="rtl">
                      <Field label="שעת התחלה">
                        <TimePicker
                          value={newSess.lectureStart}
                          onChange={v => setNewSess(s => ({ ...s, lectureStart: v }))}
                          defaultHint="09:00"
                          label="שעת התחלה"
                          onPicked={() => setTimeout(() => setAutoOpenLectureEnd(true), 150)}
                        />
                      </Field>
                      <Field label="שעת סיום">
                        <TimePicker
                          value={newSess.lectureEnd}
                          onChange={v => setNewSess(s => ({ ...s, lectureEnd: v }))}
                          defaultHint={offsetTime(newSess.lectureStart, 1) || '10:00'}
                          label="שעת סיום"
                          triggerOpen={autoOpenLectureEnd}
                          onOpenHandled={() => setAutoOpenLectureEnd(false)}
                          minTime={newSess.lectureStart || null}
                        />
                      </Field>
                    </div>
                    <Field label="סכום (₪)">
                      <Input type="number" value={newSess.manualAmount} onChange={v => setNewSess(s => ({ ...s, manualAmount: v }))} placeholder="0" />
                    </Field>
                    <label className="flex items-center gap-2 px-1 cursor-pointer">
                      <input type="checkbox" checked={!!newSess.lectureInvoiceReceived}
                        onChange={e => setNewSess(s => ({ ...s, lectureInvoiceReceived: e.target.checked }))}
                        className="w-4 h-4 rounded border-gray-300 text-teal-600 focus:ring-teal-500" />
                      <span className="text-xs font-medium text-gray-600">✓ התקבלה חשבונית</span>
                    </label>
                    <Field label="הערה">
                      <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} disabled={!canAdd} className="w-full bg-teal-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום' : '+ הוסף רישום'}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                        ביטול עריכה
                      </button>
                    )}
                  </>
                )
              })()}

              {/* ═══ Other ═══ */}
              {newSess.type === 'אחר' && (() => {
                const qty = Number(newSess.quantity) || 0
                const rate = Number(newSess.rate) || 0
                const total = qty * rate
                return (
                  <>
                    <Field label="שם">
                      <Input value={newSess.customName} onChange={v => setNewSess(s => ({ ...s, customName: v }))} placeholder="למשל: ספר טקסט, תרגיל..." />
                    </Field>
                    <Field label="מיקום">
                      <Input value={newSess.theaterLocation} onChange={v => setNewSess(s => ({ ...s, theaterLocation: v }))} placeholder="שם המקום / עיר" />
                    </Field>
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="כמות">
                        <Input type="number" value={newSess.quantity} onChange={v => setNewSess(s => ({ ...s, quantity: v }))} placeholder="1" min="1" />
                      </Field>
                      <Field label="תעריף ליחידה (₪)">
                        <Input type="number" value={newSess.rate} onChange={v => setNewSess(s => ({ ...s, rate: v }))} placeholder="0" />
                      </Field>
                    </div>
                    {total > 0 && (
                      <div className="text-center text-xs text-green-600 font-semibold">סה״כ: {formatILS(total)}</div>
                    )}
                    <Field label="הערה">
                      <Input value={newSess.notes} onChange={v => setNewSess(s => ({ ...s, notes: v }))} placeholder="הערה לרישום זה (אופציונלי)..." />
                    </Field>
                    <button onClick={addSessToForm} disabled={!newSess.rate} className="w-full bg-blue-600 disabled:opacity-40 text-white text-sm font-semibold py-2 rounded-xl">
                      {editingSessId ? 'עדכן רישום' : '+ הוסף רישום'}
                    </button>
                    {editingSessId && (
                      <button onClick={cancelEditSess} className="w-full bg-gray-100 text-gray-600 text-xs font-semibold py-1.5 rounded-xl mt-1">
                        ביטול עריכה
                      </button>
                    )}
                  </>
                )
              })()}
            </div>
          </div>

          <Field label="חשבון לזיכוי" hint="בעת לחיצה על התקבל — יתרה תתעדכן">
            <Select value={form.accountId || ''} onChange={v => set('accountId', v)} options={accountOptions} />
          </Field>
          <Field label="תאריך צפוי" hint="השאר ריק אם לא ידוע">
            <Input type="date" value={form.expectedDate} onChange={v => set('expectedDate', v)} />
          </Field>
          {/* פרטי חוזה קטנים: תאריך חתימה + תנאי תשלום (ממולאים גם בסריקת חוזה) */}
          <div className="grid grid-cols-2 gap-2">
            <Field label="תאריך חתימת חוזה">
              <Input type="date" value={form.contractSignedDate} onChange={v => set('contractSignedDate', v)} />
            </Field>
            <Field label="תנאי תשלום">
              <Input value={form.paymentTerms} onChange={v => set('paymentTerms', v)} placeholder="למשל: שוטף + 30" />
            </Field>
          </div>
          <div className="flex flex-wrap gap-1 -mt-2 mb-3">
            {['שוטף', 'שוטף + 30', 'שוטף + 45', 'שוטף + 60', 'שוטף + 90'].map(t => (
              <button key={t} type="button" onClick={() => set('paymentTerms', form.paymentTerms === t ? '' : t)}
                className={`text-[11px] px-2 py-0.5 rounded-full border ${form.paymentTerms === t ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-500 border-gray-200'}`}>{t}</button>
            ))}
          </div>
          <Field label="הערות">
            <Textarea value={form.notes} onChange={v => set('notes', v)} placeholder="הערות..." rows={8} />
          </Field>

          <SaveButton onClick={save} />
          {modal !== 'add' && (
            <button
              type="button"
              onClick={() => {
                const today = new Date().toISOString().slice(0, 10)
                const liveItem = futureIncome.find(f => f.id === modal.item.id) || modal.item
                setExportCutoff(today)
                setExportFrom(projectStartDate(liveItem))
                setExportChannel('save')
                setExportEmail(liveItem?.productionCompanyEmail || '')
                setExportPhone(liveItem?.productionCompanyPhone || '')
                setShowExport(true)
              }}
              className="w-full bg-indigo-50 text-indigo-700 text-sm font-semibold py-3 rounded-xl mt-2 active:bg-indigo-100"
            >
              📄 מסמך תיעוד / דיווח
            </button>
          )}
          {modal !== 'add' && <DeleteButton onClick={remove} />}
        </Modal>
      )}

      {/* ── חלון "מסמך תיעוד / דיווח" — טווח תאריכים + שמירה/הדפס · מייל · וואטסאפ ── */}
      {showExport && modal?.item && (() => {
        const liveItem = futureIncome.find(f => f.id === modal.item.id) || modal.item
        const cutoff = exportCutoff || new Date().toISOString().slice(0, 10)
        const fromDate = exportFrom || projectStartDate(liveItem)

        // לאסוף את הרישומים הנוכחיים מהטופס + רישום ממתין (טרם נשמר), כך שגם הם יופיעו בדיווח.
        const collectSessions = () => {
          let merged = form.sessions || liveItem.sessions || []
          const pending = newSess.date ? buildSessionFromNewSess(editingSessId) : null
          if (pending) {
            merged = editingSessId
              ? merged.map(w => w.id === editingSessId ? pending : w)
              : [...merged, pending]
          }
          return merged
        }

        // נרמול טלפון ישראלי ל-wa.me: ספרות בלבד, 0→972. ריק אם לא תקין.
        const waNum = (phone) => {
          let d = String(phone || '').replace(/\D/g, '')
          if (!d) return ''
          if (d.startsWith('972')) { /* כבר בינלאומי */ }
          else if (d.startsWith('0')) d = '972' + d.slice(1)
          else if (d.length === 9) d = '972' + d
          if (d.length < 11 || d.length > 13) return ''
          return d
        }

        const doAction = () => {
          const overrideSessions = collectSessions()
          if (exportChannel === 'save') {
            exportIncomeReport(liveItem, cutoff, { fromDate, overrideSessions })
            setShowExport(false)
            return
          }
          const { subject, text } = buildReportSummaryText(liveItem, { fromDate, toDate: cutoff, overrideSessions })
          if (exportChannel === 'email') {
            const to = (exportEmail || '').trim()
            window.location.href = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`
            setShowExport(false)
            return
          }
          // whatsapp
          const num = waNum(exportPhone)
          if (!num) { alert('אין מספר טלפון תקין לוואטסאפ'); return }
          window.open(`https://wa.me/${num}?text=${encodeURIComponent(text)}`, '_blank')
          setShowExport(false)
        }

        const CHANNELS = [
          ['save',     '💾 שמירה/הדפס'],
          ['email',    '✉️ מייל'],
          ['whatsapp', '🟢 וואטסאפ'],
        ]
        const actionLabel = exportChannel === 'save' ? '📄 צור מסמך'
          : exportChannel === 'email' ? '✉️ פתח מייל' : '🟢 פתח וואטסאפ'

        return (
        <Modal
          title="מסמך תיעוד / דיווח"
          onClose={() => setShowExport(false)}
          onSave={doAction}
        >
          <p className="text-xs text-gray-500 mb-3">
            תיעוד ימי העבודה/האירועים בין שני התאריכים. ברירת המחדל — מתחילת הפרויקט ועד היום.
          </p>
          <Field label="מתאריך (תחילת פרויקט)">
            <Input
              type="date"
              value={exportFrom}
              onChange={v => setExportFrom(v)}
              style={{ maxWidth: '100%', boxSizing: 'border-box' }}
            />
          </Field>
          <Field label="עד תאריך">
            <Input
              type="date"
              value={exportCutoff}
              onChange={v => setExportCutoff(v)}
              style={{ maxWidth: '100%', boxSizing: 'border-box' }}
            />
          </Field>

          <Field label="פעולה">
            <div className="flex gap-1.5">
              {CHANNELS.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setExportChannel(id)}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold transition-all ${exportChannel === id ? 'bg-blue-600 text-white shadow' : 'bg-gray-100 text-gray-500'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </Field>

          {exportChannel === 'email' && (
            <Field label="נמען (מייל)">
              <Input type="email" value={exportEmail} onChange={v => setExportEmail(v)} placeholder="כתובת מייל" />
            </Field>
          )}
          {exportChannel === 'whatsapp' && (
            <Field label="נמען (טלפון)">
              <Input type="tel" value={exportPhone} onChange={v => setExportPhone(v)} placeholder="מספר טלפון" />
            </Field>
          )}

          <div className="bg-gray-50 rounded-xl px-3 py-2 text-xs text-gray-500 space-y-0.5">
            {exportChannel === 'save' && <p>• הדיווח יוצג בחלון חדש עם אפשרות הדפסה / שמירה כ-PDF</p>}
            {exportChannel === 'email' && <p>• ייפתח לקוח המייל עם טקסט-סיכום מוכן. למסמך המעוצב המלא — בחר "שמירה/הדפס"</p>}
            {exportChannel === 'whatsapp' && <p>• ייפתח וואטסאפ עם טקסט-סיכום מוכן. למסמך המעוצב המלא — בחר "שמירה/הדפס"</p>}
            <p>• הסכום מוצג גולמי — ללא עמלת סוכן וללא מע״מ</p>
          </div>

          <SaveButton onClick={doAction} label={actionLabel} />
        </Modal>
        )
      })()}

      {/* ── חלון תשלום חלקי — מוצג מעל חלון העריכה ── */}
      {showPartialModal && modal?.item && (
        <PartialPaymentModal
          item={futureIncome.find(f => f.id === modal.item.id) || modal.item}
          onClose={() => setShowPartialModal(false)}
        />
      )}

      {/* ── מסך אישור אחרי סריקת חוזה: כל תנאי שנקרא, מאיפה הוא, והציטוט — לפני שמשהו נכנס לטופס ── */}
      {scanReview && (() => {
        const review = buildScanReview(scanReview.result, scanReview.projectType, form, { hasSessions: (form.sessions || []).length > 0, hasRehearsals: (form.sessions || []).some(s => s.type === 'חזרות' || s.type === 'מדידות'), choices: { firstRehearsalUnpaid: scanChoiceFor('firstRehearsalUnpaid'), fittingsUnpaid: scanChoiceFor('fittingsUnpaid') } })
        const BADGES = {
          agreed:   ['סוכם אחרת', 'bg-indigo-100 text-indigo-700'],
          contract: ['מהחוזה', 'bg-green-100 text-green-700'],
          default:  ['ברירת מחדל שח״ם', 'bg-gray-100 text-gray-500'],
          inferred: ['הוסק', 'bg-amber-100 text-amber-700'],
        }
        return (
          <Backdrop
            className="fixed inset-0 z-[80] flex items-end justify-center bg-black bg-opacity-40"
            style={{ animation: 'modalBackdropIn 0.2s ease-out' }}
            onClose={() => setScanReview(null)}
          >
            <div className="relative bg-white rounded-t-2xl w-full shadow-xl p-5 space-y-3 max-h-[88vh] overflow-y-auto scroll-right" style={{ animation: 'modalSlideUp 0.35s cubic-bezier(.22,1,.36,1)' }}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="font-bold text-gray-800">בדיקת החוזה לפני מילוי</h3>
                  <p className="text-[11px] text-gray-400 truncate">{scanReview.fileName}</p>
                </div>
                <button onClick={() => setScanReview(null)} className="text-gray-400 text-xl shrink-0">×</button>
              </div>
              <p className="text-xs text-gray-500">הטופס עדיין לא השתנה. בדוק כל תנאי מול החוזה — רק אחרי האישור הם נכנסים לטופס. החוזה עצמו כבר מצורף לפרויקט.</p>

              <div className="divide-y divide-gray-100 rounded-xl border border-gray-100 overflow-hidden">
                {review.rows.map(r => {
                  const [badgeText, badgeCls] = BADGES[r.source] || BADGES.contract
                  return (
                    <div key={r.key} className="px-3 py-2 bg-white space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-gray-500">{r.label}</span>
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${badgeCls}`}>{badgeText}</span>
                      </div>
                      <p className="text-sm font-bold text-gray-800 break-words whitespace-pre-line">{r.value}</p>
                      {r.note && <p className="text-[11px] text-amber-600">{r.note}</p>}
                      {r.quote && <p className="text-[11px] text-gray-400 italic leading-snug">״{r.quote}״</p>}
                      {(r.key === 'firstRehearsalUnpaid' || r.key === 'fittingsUnpaid') && (
                        <div className="flex gap-1.5 pt-1">
                          {[['contract', 'לפי החוזה — ללא תשלום'], ['other', 'סוכם אחרת — בתשלום']].map(([val, txt]) => (
                            <button key={val} type="button" onClick={() => setScanChoices(c => ({ ...c, [r.key]: val }))}
                              className={`flex-1 text-[11px] font-semibold rounded-lg py-1.5 border ${scanChoiceFor(r.key) === val ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-gray-600 border-gray-200'}`}>{txt}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              {review.warnings.map((w, i) => (
                <p key={i} className="text-[11px] text-amber-700 bg-amber-50 rounded-lg px-2.5 py-1.5 leading-snug">⚠️ {w}</p>
              ))}

              {review.samples.length > 0 && (
                <div className="bg-indigo-50 rounded-xl px-3 py-2 space-y-1">
                  <p className="text-xs font-semibold text-indigo-700">דוגמאות חישוב לפי התנאים האלה</p>
                  {review.samples.map(sm => (
                    <div key={sm.hours} className="flex justify-between text-xs text-gray-600">
                      <span>יום של {sm.hours} שעות</span>
                      <span className="font-bold text-gray-800">{formatILS(sm.total, { maximumFractionDigits: 2 })}</span>
                    </div>
                  ))}
                  <p className="text-[10px] text-gray-400">אם הסכומים לא תואמים למה שהחוזה קובע — בטל ותקן ידנית.</p>
                </div>
              )}

              <button onClick={confirmScanReview} className="w-full bg-green-600 text-white font-bold py-3 rounded-xl">✓ אשר ומלא את הטופס</button>
              <button onClick={() => setScanReview(null)} className="w-full bg-gray-100 text-gray-600 text-sm font-semibold py-2.5 rounded-xl">ביטול — לא למלא (החוזה נשאר מצורף)</button>
            </div>
          </Backdrop>
        )
      })()}

      {/* ── Receive: account picker ── */}
      {receiveModal && (() => {
        // מה שיזוכה בפועל = יתרת הפרויקט שעוד לא התקבלה (אחרי תשלומים חלקיים/פעימות) × עמלה × מע״מ
        const rItem       = futureIncome.find(f => f.id === receiveModal.item.id) || receiveModal.item
        const rTotal      = rItem.amount || 0
        const rRemaining  = incomeRemainingBase(rItem)
        const rPaid       = Math.max(0, Math.round((rTotal - rRemaining) * 100) / 100)
        const rToBank     = baseToBank(rItem, rRemaining)
        const rNothingToCredit = !(rToBank > 0)
        return (
        <Backdrop
          className="fixed inset-0 z-[60] flex items-end justify-center bg-black bg-opacity-30"
          style={{ animation: 'modalBackdropIn 0.2s ease-out' }}
          onClose={() => setReceiveModal(null)}
        >
          <div className="relative bg-white rounded-t-2xl w-full shadow-xl p-5 space-y-4" style={{ animation: 'modalSlideUp 0.35s cubic-bezier(.22,1,.36,1)' }}>
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-gray-800">התקבל — {receiveModal.item.name}</h3>
              <button onClick={() => setReceiveModal(null)} className="text-gray-400 text-xl">×</button>
            </div>
            <div className="text-center space-y-1">
              <p className="text-2xl font-bold text-green-600">{formatILS(rToBank)}</p>
              <p className="text-[11px] text-gray-400">{rNothingToCredit ? 'אין יתרה לזיכוי' : 'יזוכה בחשבון'}</p>
              {rPaid > 0 && (
                <p className="text-xs text-gray-500">כבר התקבל {formatILS(rPaid)} מתוך {formatILS(rTotal)} — יתרה {formatILS(rRemaining)}</p>
              )}
              {rToBank > 0 && rItem.currency !== 'USD' && (rItem.agentCommission || rItem.addVat) && (
                <p className="text-xs text-orange-500 font-semibold">אחרי {rItem.agentCommission ? 'עמלת סוכן' : ''}{rItem.agentCommission && rItem.addVat ? ' ו' : ''}{rItem.addVat ? 'מע״מ' : ''} — מסכום בסיס {formatILS(rRemaining)}</p>
              )}
            </div>
            <div>
              <p className="text-xs text-gray-500 mb-2">לאיזה חשבון לזכות?</p>
              <div className="space-y-2 max-h-48 overflow-y-auto scroll-right">
                {ilsAccounts.map(a => (
                  <button
                    key={a.id}
                    onClick={() => setReceiveAccId(a.id)}
                    className={`w-full text-right px-4 py-2.5 rounded-xl text-sm font-medium transition-colors
                      ${receiveAccId === a.id ? 'bg-green-500 text-white' : 'bg-gray-100 text-gray-700'}`}
                  >
                    {a.name}
                  </button>
                ))}
              </div>
            </div>
            <button
              onClick={confirmReceive}
              disabled={!receiveAccId && !rNothingToCredit}
              className="w-full bg-green-600 disabled:opacity-40 text-white font-bold py-3 rounded-xl"
            >
              {rNothingToCredit ? '✓ אישור — סמן כהתקבל (בלי זיכוי נוסף)' : '✓ אישור — זכה את החשבון'}
            </button>
          </div>
        </Backdrop>
        )
      })()}

      {/* ── Work log modal ── */}
      {workModal && workItem && (
        <Modal title={`יומן עבודה — ${workItem.name}`} onClose={closeWorkLog}>
          {/* Total */}
          <div className="bg-green-50 rounded-xl px-4 py-3 mb-2 flex items-center justify-between">
            <span className="text-sm text-green-700 font-medium">סה״כ נצבר</span>
            <span className="text-lg font-bold text-green-700">{formatILS(workItem.amount || 0)}</span>
          </div>

          {/* Session list */}
          {(workItem.sessions || []).length > 0 && (
            <div className="divide-y divide-gray-100 mb-3 rounded-xl overflow-hidden border border-gray-100">
              {(workItem.sessions || []).map(ws => (
                <div key={ws.id} className="bg-white">
                  {editingWsId === ws.id ? (
                    <div className="px-3 py-2.5 space-y-2">
                      <Field label="סוג">
                        <Select value={editWsForm.type} onChange={v => setEditWsForm(f => ({ ...f, type: v }))} options={getWorklogSessionTypes(workItem)} />
                      </Field>
                      <div className="grid grid-cols-2 gap-2">
                        <Field label="תאריך">
                          <Input type="date" value={editWsForm.date} onChange={v => setEditWsForm(f => ({ ...f, date: v }))} />
                        </Field>
                        <Field label="סכום (₪)">
                          <Input type="number" value={editWsForm.amount} onChange={v => setEditWsForm(f => ({ ...f, amount: v }))} />
                        </Field>
                      </div>
                      <Field label="מיקום">
                        <Input value={editWsForm.location} onChange={v => setEditWsForm(f => ({ ...f, location: v }))} placeholder="שם מקום / אולם..." />
                      </Field>
                      <Field label="הערות">
                        <Input value={editWsForm.notes} onChange={v => setEditWsForm(f => ({ ...f, notes: v }))} placeholder="פירוט..." />
                      </Field>
                      <div className="flex gap-2">
                        <button onClick={saveEditWs} className="flex-1 bg-green-600 text-white text-sm font-semibold py-2 rounded-xl">שמור</button>
                        <button onClick={cancelEditWs} className="flex-1 bg-gray-100 text-gray-600 text-sm font-semibold py-2 rounded-xl">ביטול</button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between px-3 py-2.5">
                      <div>
                        <p className="text-sm font-medium text-gray-800">{ws.type}</p>
                        <p className="text-xs text-gray-400">
                          {ws.date ? formatDate(ws.date) : 'ללא תאריך'}
                          {ws.location ? ` · 📍 ${ws.location}` : ''}
                          {ws.notes ? ` · ${ws.notes}` : ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-bold text-green-600">{formatILS(ws.amount)}</span>
                        <button
                          onClick={() => startEditWs(ws)}
                          className="text-blue-400 text-xs px-1.5 py-0.5 hover:bg-blue-50 rounded"
                        >✏</button>
                        <button
                          onClick={() => { if (window.confirm('למחוק את הרישום?')) deleteWorkSession(workItem.id, ws.id) }}
                          className="text-red-400 text-xs px-1.5 py-0.5 hover:bg-red-50 rounded"
                        >✕</button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Add session form */}
          <div className="border-t border-gray-100 pt-3">
            <p className="text-xs font-semibold text-gray-500 mb-2">+ הוסף רישום</p>
            <Field label="סוג">
              <Select value={sessForm.type} onChange={v => setS('type', v)} options={getWorklogSessionTypes(workItem)} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="תאריך">
                <Input type="date" value={sessForm.date} onChange={v => setS('date', v)} />
              </Field>
              <Field label="סכום (₪)">
                <Input type="number" value={sessForm.amount} onChange={v => setS('amount', v)} placeholder="0" />
              </Field>
            </div>
            <Field label="מיקום">
              <Input value={sessForm.location} onChange={v => setS('location', v)} placeholder="שם מקום / אולם..." />
            </Field>
            <Field label="הערות">
              <Input value={sessForm.notes} onChange={v => setS('notes', v)} placeholder="פירוט..." />
            </Field>
            <button
              onClick={saveSession}
              className="w-full bg-green-600 text-white font-semibold py-3 rounded-xl mt-1"
            >
              + הוסף רישום
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}

// ── שורת הוספת פעימות (זהה ל-actor-base) ──
// כפתור מקווקו שמתרחב: ללא פעימות → "כמה פעימות?" + צור; עם פעימות → סכום + תאריך + הוסף.
function PulseAddRow({ projectAmount, pulses, onBulkUpdate }) {
  const [amount, setAmount] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [count, setCount] = useState('')
  const [open, setOpen] = useState(false)
  const hasExisting = (pulses || []).length > 0

  const handleAdd = () => {
    if (!hasExisting) {
      const n = parseInt(count) || 0
      if (n < 1 || !projectAmount) return
      const base = Math.floor(projectAmount / n)
      const built = Array.from({ length: n }, (_, i) => ({
        id: 'scp' + (Date.now() + i),
        amount: i === n - 1 ? projectAmount - base * (n - 1) : base,
        dueDate: '',
      }))
      onBulkUpdate(built); setCount('')
    } else {
      if (!amount) return
      const newAmount = Number(amount)
      const newPulse = { id: 'scp' + Date.now(), amount: newAmount, dueDate: dueDate || '' }
      const existing = pulses || []
      const existingPending = existing.filter(p => !p.receivedAt)
      const receivedTotal = existing.filter(p => p.receivedAt).reduce((s, p) => s + (p.amount || 0), 0)
      const remaining = Math.max(0, projectAmount - receivedTotal - newAmount)
      let rebalanced = existing
      if (existingPending.length > 0) {
        const base = Math.floor(remaining / existingPending.length)
        let idx = 0
        rebalanced = existing.map(p => {
          if (p.receivedAt) return p
          const isLast = idx === existingPending.length - 1
          const amt = isLast ? remaining - base * (existingPending.length - 1) : base
          idx++
          return { ...p, amount: amt }
        })
      }
      onBulkUpdate([...rebalanced, newPulse]); setAmount(''); setDueDate('')
    }
    setOpen(false)
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="w-full border-2 border-dashed border-blue-200 text-blue-500 text-xs font-semibold py-2 rounded-xl hover:bg-blue-50 transition-colors">
        {hasExisting ? 'הוסף פעימה לתשלום +' : 'מספר פעימות תשלום +'}
      </button>
    )
  }

  if (!hasExisting) {
    const n = parseInt(count) || 0
    const perPulse = n > 0 && projectAmount ? Math.floor(projectAmount / n) : null
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <input type="number" min="1" value={count} onChange={e => setCount(e.target.value)}
            placeholder="כמה פעימות?" autoFocus
            className="w-32 border-2 border-gray-200 rounded-xl px-2 py-1.5 text-xs bg-gray-50 focus:outline-none focus:border-blue-400 text-center"
            onKeyDown={e => e.key === 'Enter' && handleAdd()}
          />
          <button type="button" onClick={handleAdd} disabled={n < 1 || !projectAmount} className="text-xs font-bold px-3 py-1.5 bg-blue-600 text-white rounded-xl disabled:opacity-40">צור</button>
          <button type="button" onClick={() => { setCount(''); setOpen(false) }} className="text-xs text-gray-400 px-1">ביטול</button>
        </div>
        {perPulse != null && (
          <p className="text-[10px] text-blue-500 text-right pr-1">{n} פעימות × {formatILS(perPulse)} לפעימה</p>
        )}
      </div>
    )
  }

  return (
    <div className="flex items-center gap-2">
      <input type="number" value={amount} onChange={e => setAmount(e.target.value)}
        placeholder="סכום ₪" autoFocus
        className="w-24 border-2 border-gray-200 rounded-xl px-2 py-1.5 text-xs bg-gray-50 focus:outline-none focus:border-blue-400"
        onKeyDown={e => e.key === 'Enter' && handleAdd()}
      />
      <div className="flex-1">
        <input type="date" value={dueDate} onChange={e => setDueDate(e.target.value)}
          className={`w-full border-2 border-gray-200 rounded-xl px-2 py-1.5 text-xs bg-gray-50 ${dueDate ? 'text-gray-800' : 'text-gray-400'}`} />
      </div>
      <button type="button" onClick={handleAdd} disabled={!amount} className="text-xs font-bold px-3 py-1.5 bg-blue-600 text-white rounded-xl disabled:opacity-40">הוסף</button>
      <button type="button" onClick={() => { setAmount(''); setDueDate(''); setOpen(false) }} className="text-xs text-gray-400 px-1">ביטול</button>
    </div>
  )
}

// ── תשלומים מתוכננים / פעימות ──────────────────────────────────────────
// לוח התשלומים הצפויים של פרויקט (פעימות). עובד גם ביצירה (form) וגם בעריכה.
// סימון פעימה כ"התקבלה" (רק בעריכה) מזכה חשבון בנק ויוצר תשלום ב-payments[].
function ScheduledPaymentsSection({ isEdit, itemId, item, pulses, totalAmount, directPaymentsTotal = 0, onSetPulses, onViewFile }) {
  const { accounts, markScheduledPaymentReceived, unmarkScheduledPaymentReceived } = useStore()

  const isUSD = item?.currency === 'USD'
  const pickAccounts = isUSD
    ? accounts.filter(a => a.currency === 'USD' || a.usdBalance > 0)
    : accounts.filter(a => isIlsAccount(a))

  const today = new Date().toISOString().slice(0, 10)
  const toBank = (base) => {
    if (isUSD) return Number(base) || 0
    const c = item?.agentCommission ? 0.85 : 1
    const v = item?.addVat ? 1.18 : 1
    return Math.round((Number(base) || 0) * c * v * 100) / 100
  }

  const [editingId,    setEditingId]    = useState(null)
  const [editAmount,   setEditAmount]   = useState('')
  const [editDue,      setEditDue]      = useState('')
  const [confirmDelId, setConfirmDelId] = useState(null)
  const [receivePulse, setReceivePulse] = useState(null)
  const [receiveAccId, setReceiveAccId] = useState('')
  const [invoicePulseId, setInvoicePulseId] = useState(null)
  const invoiceInputRef = useRef(null)

  const sorted = [...pulses].sort((a, b) => {
    if (!a.dueDate && !b.dueDate) return 0
    if (!a.dueDate) return 1
    if (!b.dueDate) return -1
    return a.dueDate.localeCompare(b.dueDate)
  })

  // ── פעולות (כולן דרך onSetPulses — מנותב ל-form או ל-store לפי מצב) ──
  const saveEdit = (p) => {
    onSetPulses(pulses.map(x => x.id !== p.id ? x : { ...x, amount: Number(editAmount) || 0, dueDate: editDue || '' }))
    setEditingId(null)
  }
  // מחיקה + איזון-מחדש של הפעימות הממתינות לכיסוי הסכום
  const deleteRebalance = (id) => {
    const remaining = pulses.filter(p => p.id !== id)
    const pending = remaining.filter(p => !p.receivedAt)
    if (pending.length === 0) { onSetPulses(remaining); setConfirmDelId(null); return }
    const receivedTotal = remaining.filter(p => p.receivedAt).reduce((s, p) => s + (p.amount || 0), 0)
    const toDistribute = Math.max(0, (Number(totalAmount) || 0) - receivedTotal)
    const base = Math.floor((toDistribute / pending.length) * 100) / 100
    let idx = 0
    onSetPulses(remaining.map(p => {
      if (p.receivedAt) return p
      const isLast = idx === pending.length - 1
      const amt = isLast ? Math.round((toDistribute - base * (pending.length - 1)) * 100) / 100 : base
      idx++
      return { ...p, amount: amt }
    }))
    setConfirmDelId(null)
  }
  const setInvoice = (pulseId, fields) =>
    onSetPulses(pulses.map(p => p.id !== pulseId ? p : { ...p, ...fields }))

  const handleInvoiceFile = (e) => {
    const file = e.target.files?.[0]
    if (!file || !invoicePulseId) return
    const pulseId = invoicePulseId
    const reader = new FileReader()
    reader.onload = async ev => {
      // נשמר בענן ומאומת; אם ההעלאה נכשלת — נשמר בתוך הפעימה כמו בעבר
      const fields = await makePulseInvoice(pulseId, { dataUrl: ev.target.result, fileName: file.name })
      setInvoice(pulseId, fields)
      setInvoicePulseId(null)
    }
    reader.readAsDataURL(file)
    e.target.value = ''
  }
  const onInvoiceClick = (p) => {
    if (pulseHasInvoice(p)) { onViewFile?.(pulseInvoiceEntry(p)); return }
    setInvoicePulseId(p.id)
    setTimeout(() => invoiceInputRef.current?.click(), 0)
  }
  const confirmReceive = () => {
    if (!receivePulse || !receiveAccId || !isEdit) return
    markScheduledPaymentReceived(itemId, receivePulse.id, receiveAccId)
    setReceivePulse(null); setReceiveAccId('')
  }

  // ── חישוב כיסוי (פעימות + תשלומים ישירים מול סכום הפרויקט) ──
  const scheduledTotal = pulses.reduce((s, p) => s + (p.amount || 0), 0)
  const projectTotal   = Number(totalAmount) || 0
  const totalCovered   = scheduledTotal + directPaymentsTotal
  const diff           = projectTotal - totalCovered
  const isMatch        = Math.abs(diff) < 1
  const hasDirect      = directPaymentsTotal > 0
  const receivedCount  = pulses.filter(p => p.receivedAt).length

  return (
    <div className="space-y-2 border-t border-gray-100 pt-3 mt-3">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-gray-500">פעימות תשלום מתוכננות</p>
        {pulses.length > 0 && <span className="text-[11px] text-gray-400">{receivedCount}/{pulses.length} התקבלו</span>}
      </div>

      {pulses.length > 0 && (
        <>
          <div className="space-y-1">
            {sorted.map((sp, idx) => {
              const isReceived = !!sp.receivedAt
              const overdue = !isReceived && sp.dueDate && sp.dueDate < today
              if (editingId === sp.id) {
                return (
                  <div key={sp.id} className="flex items-center gap-2 rounded-xl px-3 py-1.5 bg-amber-50 border border-amber-200">
                    <input type="number" value={editAmount} onChange={e => setEditAmount(e.target.value)} placeholder="סכום"
                      className="w-20 border border-gray-300 rounded-lg px-2 py-1 text-xs bg-white focus:outline-none focus:border-blue-400" />
                    <input type="date" value={editDue} onChange={e => setEditDue(e.target.value)}
                      className="flex-1 border border-gray-300 rounded-lg px-2 py-1 text-xs bg-white" />
                    <button type="button" onClick={() => saveEdit(sp)} className="text-[10px] font-bold px-2 py-1 bg-blue-600 text-white rounded-lg">שמור</button>
                    <button type="button" onClick={() => setEditingId(null)} className="text-[10px] text-gray-400 px-1">ביטול</button>
                  </div>
                )
              }
              return (
                <div key={sp.id} className={`flex items-center gap-1 sm:gap-2 rounded-xl px-2 sm:px-3 py-1.5 text-xs ${isReceived ? 'bg-green-50' : overdue ? 'bg-red-50' : 'bg-blue-50'}`}>
                  <span className={`text-base leading-none ${isReceived ? 'text-green-500' : 'text-gray-300'}`}>{isReceived ? '✓' : '○'}</span>
                  <span className="text-gray-400 shrink-0">פעימה {idx + 1}</span>
                  <span className={`font-semibold ${isReceived ? 'text-green-700' : overdue ? 'text-red-700' : 'text-blue-700'}`}>{formatILS(sp.amount)}</span>
                  <span className="text-gray-400 text-[10px] flex-1 truncate text-left" dir="ltr">
                    {isReceived
                      ? `התקבל ${(sp.receivedAt || '').split('-').reverse().join('/')}`
                      : sp.dueDate ? (sp.dueDate.split('-').reverse().join('/') + (overdue ? ' · באיחור' : '')) : 'ללא תאריך'}
                  </span>
                  {/* חשבונית */}
                  <button type="button" title={pulseHasInvoice(sp) ? 'צפה בחשבונית' : 'העלה חשבונית'} onClick={() => onInvoiceClick(sp)}
                    className={`w-5 h-5 sm:w-6 sm:h-6 flex items-center justify-center rounded-full text-xs sm:text-sm shrink-0 ${pulseHasInvoice(sp) ? 'bg-green-500 text-white active:bg-green-600' : 'bg-gray-100 text-gray-300 active:bg-gray-200'}`}>🧾</button>
                  {!isReceived && (
                    <button type="button" onClick={() => { setEditingId(sp.id); setEditAmount(String(sp.amount ?? '')); setEditDue(sp.dueDate || '') }}
                      className="w-5 h-5 sm:w-6 sm:h-6 flex items-center justify-center text-xs sm:text-sm rounded-full text-gray-400 bg-gray-100 active:bg-gray-200 shrink-0">✏️</button>
                  )}
                  {/* קבלה — רק בעריכה (זיכוי חשבון). ביצירה אין כסף עדיין */}
                  {isReceived ? (
                    isEdit && <button type="button" onClick={() => unmarkScheduledPaymentReceived(itemId, sp.id)}
                      className="text-[10px] font-bold px-2 py-1 bg-gray-100 text-gray-500 rounded-lg active:bg-gray-200 shrink-0">בטל</button>
                  ) : (
                    isEdit && <button type="button" title="סמן כהתקבל" onClick={() => { setReceivePulse(sp); setReceiveAccId('') }}
                      className="text-[10px] font-bold px-2 py-1 bg-green-100 text-green-700 rounded-lg active:bg-green-200 shrink-0">
                      <span className="sm:hidden">✓</span><span className="hidden sm:inline">✓ קבל</span>
                    </button>
                  )}
                  {/* מחיקה */}
                  {!isReceived && (
                    confirmDelId === sp.id
                      ? <div className="flex items-center gap-1 shrink-0">
                          <span className="text-[10px] text-red-500 font-medium">למחוק?</span>
                          <button type="button" onClick={() => deleteRebalance(sp.id)} className="text-[10px] font-bold px-2 py-0.5 bg-red-500 text-white rounded-lg active:bg-red-600">כן</button>
                          <button type="button" onClick={() => setConfirmDelId(null)} className="text-[10px] px-2 py-0.5 bg-gray-100 text-gray-500 rounded-lg active:bg-gray-200">לא</button>
                        </div>
                      : <button type="button" onClick={() => setConfirmDelId(sp.id)} className="w-5 h-5 sm:w-6 sm:h-6 flex items-center justify-center text-xs sm:text-sm font-bold rounded-full text-red-400 bg-red-50 active:bg-red-200 shrink-0">✕</button>
                  )}
                </div>
              )
            })}
          </div>

          {/* כיסוי */}
          <div className={`rounded-xl px-3 py-2 text-xs flex items-center justify-between gap-2 ${isMatch ? 'bg-green-50' : 'bg-orange-50'}`}>
            <span className={`flex-1 leading-tight font-semibold ${isMatch ? 'text-green-700' : 'text-orange-700'}`}>
              {isMatch
                ? (hasDirect ? '✓ פעימות + תשלום ישיר מכסים את הסכום המלא' : '✓ הפעימות מכסות את הסכום המלא')
                : `חסר ${formatILS(Math.abs(diff))} לכיסוי הסכום הכולל`}
            </span>
            <span dir="ltr" className={`shrink-0 whitespace-nowrap text-left font-bold ${isMatch ? 'text-green-700' : 'text-orange-600'}`}>
              {formatILS(totalCovered)} / {formatILS(projectTotal)}
            </span>
          </div>
        </>
      )}

      <PulseAddRow projectAmount={projectTotal} pulses={pulses} onBulkUpdate={onSetPulses} />

      <input ref={invoiceInputRef} type="file" accept="image/*,application/pdf" className="hidden" onChange={handleInvoiceFile} />

      {receivePulse && (
        <Backdrop
          className="fixed inset-0 z-[70] flex items-end justify-center bg-black bg-opacity-30"
          style={{ animation: 'modalBackdropIn 0.2s ease-out' }}
          onClose={() => setReceivePulse(null)}
        >
          <div className="relative bg-white rounded-t-2xl w-full shadow-xl p-5 space-y-4" style={{ animation: 'modalSlideUp 0.35s cubic-bezier(.22,1,.36,1)' }}>
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-gray-800">קבלת פעימה</h3>
              <button onClick={() => setReceivePulse(null)} className="text-gray-400 text-xl">×</button>
            </div>
            <p className="text-2xl font-bold text-green-600 text-center">{formatILS(toBank(receivePulse.amount))}</p>
            {Math.abs(toBank(receivePulse.amount) - (Number(receivePulse.amount) || 0)) > 0.5 && (
              <p className="text-[11px] text-gray-400 text-center -mt-2">בסיס {formatILS(receivePulse.amount)} · אחרי עמלת סוכן/מע״מ</p>
            )}
            <div>
              <p className="text-xs text-gray-500 mb-2">לאיזה חשבון לזכות?</p>
              <div className="space-y-2 max-h-48 overflow-y-auto scroll-right">
                {pickAccounts.map(a => (
                  <button key={a.id} onClick={() => setReceiveAccId(a.id)}
                    className={`w-full text-right px-4 py-2.5 rounded-xl text-sm font-medium transition-colors ${receiveAccId === a.id ? 'bg-green-500 text-white' : 'bg-gray-100 text-gray-700'}`}>
                    {a.name}
                  </button>
                ))}
              </div>
            </div>
            <button onClick={confirmReceive} disabled={!receiveAccId} className="w-full bg-green-600 disabled:opacity-40 text-white font-bold py-3 rounded-xl">
              ✓ אישור — זכה את החשבון
            </button>
          </div>
        </Backdrop>
      )}
    </div>
  )
}

function IncomeCard({ item, onEdit, onReceive, onUndo, onWorkLog, onClose, onReopen }) {
  const days = daysUntil(item.expectedDate)
  const { label, color } = urgencyLabel(days)
  const uc = urgencyClass(days)
  const isReceived = item.status === 'received'
  const isWorkLog  = item.isWorkLog

  const badgeColor =
    color === 'green'  ? 'bg-green-100 text-green-700'  :
    color === 'orange' ? 'bg-orange-100 text-orange-700' :
    color === 'red'    ? 'bg-red-100 text-red-600'       :
    color === 'blue'   ? 'bg-blue-100 text-blue-700'     :
                         'bg-gray-100 text-gray-500'

  const sessionCount = (item.sessions || []).length

  const ownerGradient =
    isReceived ? {} :
    item.owner === 'tomer' ? { background: 'linear-gradient(135deg, #312e81 0%, #4338ca 50%, #6366f1 100%)' } :
    item.owner === 'yael'  ? { background: 'linear-gradient(135deg, #9d174d 0%, #db2777 50%, #f472b6 100%)' } :
                              {}
  const hasGradient = !isReceived && (item.owner === 'tomer' || item.owner === 'yael')

  return (
    <div
      className={`card p-4 ${hasGradient ? 'text-white' : ''} ${days !== null && days <= 3 && !isReceived ? uc : ''} cursor-pointer`}
      style={ownerGradient}
      onClick={onEdit}
    >
      <div className="flex items-start gap-3">
        {/* עמודה ראשית */}
        <div className="flex-1 min-w-0">
          <span className={`text-xs font-medium ${hasGradient ? 'text-white opacity-70' : item.projectType === 'commercial' ? 'text-orange-600' : item.projectType === 'theater' ? 'text-purple-600' : item.projectType === 'dubbing' ? 'text-pink-600' : item.projectType === 'lecture' ? 'text-teal-600' : item.projectType === 'other' ? 'text-violet-600' : 'text-blue-600'}`}>
            {item.isPayment ? 'תשלום' : item.projectType === 'commercial' ? 'מסחרי' : item.projectType === 'theater' ? 'תיאטרון' : item.projectType === 'dubbing' ? 'דיבוב' : item.projectType === 'lecture' ? 'הרצאה' : item.projectType === 'other' ? 'הכנסה חופשית' : 'קולנוע / טלוויזיה'}
          </span>
          <h3 className={`font-bold text-base leading-snug mt-0.5 mb-2 ${isReceived ? 'text-gray-400 line-through' : hasGradient ? 'text-white' : 'text-gray-800'}`}>
            {item.name}
          </h3>
          <div className="flex items-center gap-2 flex-wrap">
            {isReceived ? (
              <span className="text-xs bg-gray-100 text-gray-400 px-2 py-0.5 rounded-full">✓ התקבל</span>
            ) : isWorkLog ? (
              <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${hasGradient ? 'bg-white bg-opacity-20 text-white' : 'bg-green-100 text-green-600'}`}>
                {item.projectType === 'commercial' ? '💼' : item.projectType === 'theater' ? '🎭' : item.projectType === 'dubbing' ? '🎙️' : item.projectType === 'lecture' ? '🎤' : item.projectType === 'other' ? '✨' : '🎬'} פרויקט פתוח{sessionCount > 0 ? ` · ${sessionCount} רישומים` : ''}
              </span>
            ) : (
              <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${hasGradient ? 'bg-white bg-opacity-20 text-white' : badgeColor}`}>
                {label}
              </span>
            )}
            {!isWorkLog && (item.invoiceSent
              ? <span className={`text-xs px-2 py-0.5 rounded-full ${hasGradient ? 'bg-white bg-opacity-20 text-white' : 'bg-green-100 text-green-700'}`}>📄 חשבונית</span>
              : <span className={`text-xs px-2 py-0.5 rounded-full ${hasGradient ? 'bg-white bg-opacity-20 text-white text-opacity-70' : 'bg-red-50 text-red-400'}`}>חשבונית ✕</span>
            )}
            {item.owner === 'tomer' && !hasGradient && (
              <span className="text-xs bg-indigo-50 text-indigo-600 px-2 py-0.5 rounded-full font-semibold">תומר</span>
            )}
            {item.owner === 'yael' && !hasGradient && (
              <span className="text-xs bg-pink-100 text-pink-600 px-2 py-0.5 rounded-full font-semibold">יעל</span>
            )}
            {!isReceived && (item.scheduledPayments || []).length > 0 && (() => {
              const sp = item.scheduledPayments
              const recv = sp.filter(p => p.receivedAt).length
              const todayStr = new Date().toISOString().slice(0, 10)
              const overdue = sp.some(p => !p.receivedAt && p.dueDate && p.dueDate < todayStr)
              return (
                <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${hasGradient ? 'bg-white bg-opacity-20 text-white' : overdue ? 'bg-red-100 text-red-600' : 'bg-blue-100 text-blue-700'}`}>
                  {overdue ? '⚠️ ' : '💳 '}{recv}/{sp.length} תשלומים
                </span>
              )
            })()}
          </div>
          {item.projectType === 'commercial' && (item.commercialClient || item.commercialShootDaysContract) && (() => {
            const shootDays = commercialShootDaysUsed(item.sessions)
            const contract = Number(item.commercialShootDaysContract) || 0
            const extras = commercialExtrasSummary(item.sessions)
            return (
              <p className={`text-xs mt-1 font-medium ${hasGradient ? 'text-white text-opacity-80' : 'text-orange-500'}`}>
                {item.commercialClient && <span>{item.commercialClient}</span>}
                {item.commercialClient && contract > 0 && ' · '}
                {contract > 0 && <span>📷 {shootDays}/{contract} ימי צילום</span>}
                {extras.total > 0 && <span>{(item.commercialClient || contract > 0) ? ' · ' : ''}➕ תוספות {formatILS(extras.total)} + מע״מ</span>}
              </p>
            )
          })()}
          {item.expectedDate && (
            <p className={`text-xs mt-1 ${hasGradient ? 'text-white text-opacity-70' : 'text-gray-400'}`}>
              {isReceived ? 'התקבל' : 'צפוי'}: {formatDate(item.expectedDate)}
            </p>
          )}
          {(item.contractSignedDate || item.paymentTerms) && (
            <p className={`text-[11px] mt-0.5 ${hasGradient ? 'text-white text-opacity-70' : 'text-gray-400'}`}>
              {item.contractSignedDate && `נחתם ${formatDate(item.contractSignedDate)}`}
              {item.contractSignedDate && item.paymentTerms && ' · '}
              {item.paymentTerms}
            </p>
          )}
          {item.notes && (
            <p className={`text-xs mt-1 truncate ${hasGradient ? 'text-white text-opacity-70' : 'text-gray-400'}`}>{item.notes}</p>
          )}
        </div>

        {/* עמודה צדדית */}
        <div className="flex flex-col items-end gap-2 shrink-0" onClick={e => e.stopPropagation()}>
          <div className="text-left">
            {(() => {
              const totalContract = item.amount || 0
              const totalPaid = (item.payments || []).reduce((s, p) => s + (p.amount || 0), 0)
              const remaining = totalContract - totalPaid
              const hasPayments = totalPaid > 0 && !isReceived
              const typeColor = isReceived ? 'text-gray-400' : hasGradient ? 'text-white' : isWorkLog && item.projectType === 'commercial' ? 'text-orange-600' : isWorkLog && item.projectType === 'theater' ? 'text-purple-600' : isWorkLog && item.projectType === 'dubbing' ? 'text-pink-600' : isWorkLog && item.projectType === 'lecture' ? 'text-teal-600' : isWorkLog && item.projectType === 'other' ? 'text-violet-600' : isWorkLog ? 'text-blue-600' : 'text-green-600'
              return (
                <>
                  <span className={`text-base font-bold ${typeColor}`}>
                    {totalContract > 0 ? formatILS(hasPayments ? remaining : totalContract) : '—'}
                  </span>
                  {hasPayments && (
                    <p className={`text-[10px] ${hasGradient ? 'text-white text-opacity-60' : 'text-gray-400'}`}>מתוך {formatILS(totalContract)}</p>
                  )}
                </>
              )
            })()}
            {(item.amount || 0) > 0 && (item.agentCommission || item.addVat) && (isReceived || incomeRemainingBase(item) > 0) && (() => {
              // לפי היתרה שנותרה לקבל (כמו הסכום הראשי בכרטיס) — ולא לפי הסכום הכולל; פריט שהתקבל — הסכום המלא
              const base = isReceived ? (Number(item.amount) || 0) : incomeRemainingBase(item)
              const afterAgent = item.agentCommission ? base * 0.85 : base
              const afterVat = item.addVat ? afterAgent * 1.18 : null
              return (
                <>
                  {item.agentCommission && <p className={`text-xs font-semibold ${hasGradient ? 'text-white text-opacity-80' : 'text-orange-500'}`}>אחרי עמלת סוכן: {formatILS(afterAgent)}</p>}
                  {item.addVat && <p className={`text-xs font-semibold ${hasGradient ? 'text-white text-opacity-80' : 'text-orange-500'}`}>אחרי מע״מ: {formatILS(afterVat)}</p>}
                </>
              )
            })()}
          </div>

          {!isReceived && isWorkLog && (
            <div className="flex flex-col gap-1.5 w-full">
              <button onClick={e => { e.stopPropagation(); onEdit() }} className="w-full text-xs bg-amber-100 text-amber-600 px-3 py-1.5 rounded-lg font-medium">רישום חדש</button>
              <button onClick={onClose} className="w-full text-xs bg-green-100 text-green-600 px-3 py-1.5 rounded-lg font-medium">סגור פרויקט ✓</button>
            </div>
          )}
          {!isReceived && !isWorkLog && (
            <div className="flex flex-col gap-1.5 items-end">
              <button onClick={onReceive} className="text-xs bg-green-600 text-white px-3 py-1.5 rounded-lg font-medium">✓ התקבל</button>
              <button onClick={onReopen} className={`text-xs px-3 py-1.5 rounded-lg font-medium ${hasGradient ? 'border border-white border-opacity-40 text-white text-opacity-80' : 'border border-gray-300 text-gray-500'}`}>פתח מחדש</button>
            </div>
          )}
          {isReceived && (
            <button onClick={onUndo} className="text-xs border border-gray-300 text-gray-500 px-3 py-1.5 rounded-lg font-medium">פתח מחדש</button>
          )}
        </div>
      </div>
    </div>
  )
}
