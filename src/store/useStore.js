import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import {
  initialAccounts,
  initialInvestments,
  initialLoans,
  initialExpenses,
  initialRentalIncome,
  initialFutureIncome,
  initialDebts,
} from '../data/initialData'
import { baseToBank, bankToBase, incomeRemainingBase } from '../lib/incomeMath'

// ── המרת סכומי בסיס ↔ בנק (עמלת סוכן / מע״מ) ויתרה לקבלה: מקור אמת יחיד ב-lib/incomeMath ──
// (נייבא כאן כדי שהמאגר, עמוד ההכנסות, הדשבורד ולוח השנה יחשבו בדיוק אותו דבר)
// ── פעימות (תשלומים מתוכננים) ──
// איזון-מחדש של הפעימות הממתינות כך שסכום כל הפעימות = סכום הפרויקט.
// פעימות שכבר התקבלו (receivedAt) נשארות קבועות; רק הפעימה הממתינה האחרונה
// סופגת את ההפרש — כדי לא לדרוס סכומים שהמשתמש קבע ידנית בפעימות אחרות.
const syncPulsesToAmount = (scheduledPayments, newAmount) => {
  const pulses = scheduledPayments || []
  if (pulses.length === 0) return pulses
  const receivedTotal = pulses.filter(p => p.receivedAt).reduce((s, p) => s + (p.amount || 0), 0)
  const target = (Number(newAmount) || 0) - receivedTotal
  const pendingIdxs = pulses.map((p, i) => (!p.receivedAt ? i : -1)).filter(i => i >= 0)
  if (pendingIdxs.length === 0) {
    // כל הפעימות התקבלו — אם נוסף סכום, צור פעימה חדשה לדלתא
    return target > 0.5 ? [...pulses, { id: 'scp' + Date.now(), amount: Math.round(target * 100) / 100, dueDate: '' }] : pulses
  }
  const lastIdx = pendingIdxs[pendingIdxs.length - 1]
  const sumOtherPending = pulses
    .filter((p, i) => !p.receivedAt && i !== lastIdx)
    .reduce((s, p) => s + (p.amount || 0), 0)
  const lastAmt = Math.max(0, Math.round((target - sumOtherPending) * 100) / 100)
  return pulses.map((p, i) => (i === lastIdx ? { ...p, amount: lastAmt } : p))
}

// ── תומבסטונים לרשומות מקוננות בפרויקטי הכנסה ──
// sessions/scheduledPayments/plannedShootDates הם מערכים מקוננים בתוך פריט futureIncome
// שמתעדכנים בנפרד מהפריט עצמו. הסנכרון בין מכשירים (main.jsx) ממזג אותם לפי ID במקום
// לדרוס פריט שלם — וכדי שמחיקה מכוונת של רשומה בודדת לא "תחזור לחיים" ממכשיר שעוד
// לא ידע עליה, כל מחיקה נרשמת כאן לפי מפתח `${incomeId}::${subId}`.
export const SUB_ARRAY_FIELDS = ['sessions', 'scheduledPayments', 'plannedShootDates', 'files']
const tombstoneSubIds = (deletedSubIds, field, incomeId, subId) => ({
  ...deletedSubIds,
  [field]: [...(deletedSubIds?.[field] || []), `${incomeId}::${subId}`],
})

// חישוב מספר תשלומים שנעשו עד תאריך נתון
const _paymentsAt = (startDate, chargeDay, durationMonths, asOf) => {
  const today = asOf ? new Date(asOf) : new Date()
  const start = new Date(startDate)
  const day = chargeDay || 1
  let payDate = new Date(start.getFullYear(), start.getMonth() + 1, day)
  if ((payDate - start) / 864e5 < 15) payDate.setMonth(payDate.getMonth() + 1)
  let count = 0
  while (payDate <= today && count < durationMonths) { count++; payDate.setMonth(payDate.getMonth() + 1) }
  return count
}
// חישוב יתרת קרן שפיצר לאחר n תשלומים
const _formulaBalance = (loan, n) => {
  const { totalAmount, durationMonths: N, interestRate } = loan
  if (!totalAmount || !N) return null
  if (n >= N) return 0
  if (!interestRate) return Math.max(0, Math.round(totalAmount * (1 - n / N)))
  const r = (interestRate / 100) / 12
  const f = Math.pow(1 + r, N), fn = Math.pow(1 + r, n)
  return Math.max(0, Math.round(totalAmount * (f - fn) / (f - 1)))
}

// ── אחסון מקומי בטוח ──
// כשהדפדפן מלא (QuotaExceeded) — אסור שהשגיאה תיזרק מתוך set() ותקטע פעולה באמצע (למשל בין כתיבה למאגר
// לסגירת חלון). העותק המקומי הוא רק מטמון: הנתונים נשארים בזיכרון ונשמרים מיד לענן (saveState).
// מודיעים למשתמש פעם אחת בכל טעינה, עם הסיבה. הפורמט הנשמר זהה לחלוטין לברירת המחדל של zustand.
let localWriteWarned = false
const safeLocalStorage = {
  getItem: (name) => localStorage.getItem(name),
  setItem: (name, value) => {
    try {
      localStorage.setItem(name, value)
    } catch (e) {
      console.warn('[persist] local write failed — data stays in memory and in the cloud:', e)
      if (!localWriteWarned) {
        localWriteWarned = true
        const reason = String(e?.message || e)
        setTimeout(() => { try { alert('הזיכרון המקומי של הדפדפן מלא, לכן העותק שבמכשיר לא מתעדכן. הנתונים נשמרים בענן כרגיל.\nסיבה: ' + reason) } catch { /* אין חלון */ } }, 0)
      }
    }
  },
  removeItem: (name) => localStorage.removeItem(name),
}

const useStore = create(
  persist(
    (set) => ({
      accounts:     initialAccounts,
      investments:  initialInvestments,
      loans:        initialLoans,
      expenses:     initialExpenses,
      rentalIncome: initialRentalIncome,
      futureIncome: initialFutureIncome,
      debts:        initialDebts,
      primeRate:       5.5,
      eurRate:         3.6283,
      usdRate:         3.61,
      rates:           {}, // קוד מטבע → ₪ ליחידה (כל המטבעות)
      ratesLastFetched: null,
      lastSaved:       0,
      deletedIds: { accounts: [], loans: [], expenses: [], futureIncome: [], rentalIncome: [], debts: [], investments: [] },
      deletedSubIds: { sessions: [], scheduledPayments: [], plannedShootDates: [] },
      discountTransferDone: [], // array of 'YYYY-MM' strings
      friendReminders: [],    // array of { loanId, monthKey, reminderSent, moneyReceived, _delta, _accountId }
      confirmDiscountTransfer: (monthKey) =>
        set(s => ({ discountTransferDone: [...(s.discountTransferDone || []), monthKey] })),
      undoDiscountTransfer: (monthKey) =>
        set(s => ({ discountTransferDone: (s.discountTransferDone || []).filter(m => m !== monthKey) })),
      setFriendReminderSent: (loanId, monthKey) =>
        set(s => {
          const existing = (s.friendReminders || []).find(r => r.loanId === loanId && r.monthKey === monthKey)
          if (existing) return { friendReminders: s.friendReminders.map(r => r.loanId === loanId && r.monthKey === monthKey ? { ...r, reminderSent: true } : r) }
          return { friendReminders: [...(s.friendReminders || []), { loanId, monthKey, reminderSent: true, moneyReceived: false }] }
        }),
      undoFriendReminderSent: (loanId, monthKey) =>
        set(s => ({ friendReminders: (s.friendReminders || []).map(r => r.loanId === loanId && r.monthKey === monthKey ? { ...r, reminderSent: false } : r) })),
      setFriendMoneyReceived: (loanId, monthKey, amount, accountId) =>
        set(s => {
          const existing = (s.friendReminders || []).find(r => r.loanId === loanId && r.monthKey === monthKey)
          const newReminders = existing
            ? s.friendReminders.map(r => r.loanId === loanId && r.monthKey === monthKey ? { ...r, moneyReceived: true, _delta: amount, _accountId: accountId } : r)
            : [...(s.friendReminders || []), { loanId, monthKey, reminderSent: true, moneyReceived: true, _delta: amount, _accountId: accountId }]
          // עדכון חשבון
          let accounts = s.accounts
          if (accountId && amount) {
            accounts = s.accounts.map(a => a.id !== accountId ? a : { ...a, balance: (a.balance || 0) + amount })
          }
          // עדכון יתרת הלוואה — רק להלוואות ללא לוח סילוקין
          let loans = s.loans
          const loan = s.loans.find(l => l.id === loanId)
          if (loan && amount && loan.balanceOverride != null) {
            const newBalance = Math.max(0, Math.round(loan.balanceOverride - amount))
            loans = s.loans.map(l => l.id !== loanId ? l : { ...l, paidCount: (l.paidCount || 0) + 1, balanceOverride: newBalance, _updatedAt: Date.now() })
          }
          return { friendReminders: newReminders, accounts, loans }
        }),
      undoFriendMoneyReceived: (loanId, monthKey) =>
        set(s => {
          const rec = (s.friendReminders || []).find(r => r.loanId === loanId && r.monthKey === monthKey)
          const newReminders = (s.friendReminders || []).map(r => r.loanId === loanId && r.monthKey === monthKey ? { ...r, moneyReceived: false, _delta: null, _accountId: null } : r)
          // החזרת יתרת חשבון
          let accounts = s.accounts
          if (rec?._accountId && rec?._delta) {
            accounts = s.accounts.map(a => a.id !== rec._accountId ? a : { ...a, balance: (a.balance || 0) - rec._delta })
          }
          // החזרת יתרת הלוואה — רק להלוואות ללא לוח סילוקין
          let loans = s.loans
          const loan = s.loans.find(l => l.id === loanId)
          if (loan && rec?._delta && loan.balanceOverride != null) {
            const newBalance = loan.balanceOverride + rec._delta
            loans = s.loans.map(l => l.id !== loanId ? l : { ...l, paidCount: Math.max(0, (l.paidCount || 0) - 1), balanceOverride: newBalance, _updatedAt: Date.now() })
          }
          return { friendReminders: newReminders, accounts, loans }
        }),

      // ── Accounts ──────────────────────────────
      updateAccount: (id, updates) =>
        set(s => ({ accounts: s.accounts.map(a => a.id === id ? { ...a, ...updates } : a) })),
      addAccount: (account) =>
        set(s => ({ accounts: [...s.accounts, { ...account, id: 'ba' + Date.now() }] })),
      deleteAccount: (id) =>
        set(s => {
          const item = s.accounts.find(a => a.id === id)
          if (item) {
            fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'חשבון בנק', name: item.name || item.bankName || id, id }),
            }).catch(() => {})
          }
          return { accounts: s.accounts.filter(a => a.id !== id), deletedIds: { ...s.deletedIds, accounts: [...(s.deletedIds?.accounts || []), id] } }
        }),

      // ── Investments ───────────────────────────
      updateInvestment: (id, updates) =>
        set(s => ({ investments: s.investments.map(i => i.id === id ? { ...i, ...updates } : i) })),
      addInvestment: (inv) =>
        set(s => ({ investments: [...s.investments, { ...inv, id: 'inv' + Date.now() }] })),
      deleteInvestment: (id) =>
        set(s => {
          const item = s.investments.find(i => i.id === id)
          if (item) {
            fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'השקעה', name: item.name || id, id }),
            }).catch(() => {})
          }
          return { investments: s.investments.filter(i => i.id !== id), deletedIds: { ...s.deletedIds, investments: [...(s.deletedIds?.investments || []), id] } }
        }),

      // ── Loans ─────────────────────────────────
      updateLoan: (id, updates) =>
        set(s => ({ loans: s.loans.map(l => l.id === id ? { ...l, ...updates, _updatedAt: Date.now() } : l) })),
      updateLoanMonthlyAmount: (id, monthKey, amount) =>
        set(s => ({
          loans: s.loans.map(l => l.id !== id ? l : {
            ...l,
            monthlyAmounts: { ...(l.monthlyAmounts || {}), [monthKey]: amount },
            _updatedAt: Date.now(),
          })
        })),
      updateLoanMonthlyAccount: (id, monthKey, accountId) =>
        set(s => ({
          loans: s.loans.map(l => l.id !== id ? l : {
            ...l,
            monthlyAccounts: { ...(l.monthlyAccounts || {}), [monthKey]: accountId },
            _updatedAt: Date.now(),
          })
        })),
      addLoan: (loan) =>
        set(s => {
          const newState = { loans: [...s.loans, { ...loan, id: 'l' + Date.now() }] }
          if (loan.creditAccountId && loan.totalAmount) {
            const acc = s.accounts.find(a => a.id === loan.creditAccountId)
            const isUSD = acc?.currency === 'USD'
            newState.accounts = s.accounts.map(a =>
              a.id !== loan.creditAccountId ? a : isUSD
                ? { ...a, usdBalance: (a.usdBalance || 0) + loan.totalAmount }
                : { ...a, balance: (a.balance || 0) + loan.totalAmount }
            )
          }
          return newState
        }),
      deleteLoan: (id, opts = {}) =>
        set(s => {
          const loan = s.loans.find(l => l.id === id)
          if (loan) {
            fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'הלוואה', name: loan.name || id, id }),
            }).catch(() => {})
          }
          const newState = { loans: s.loans.filter(l => l.id !== id) }
          // Optional: reverse the original credit applied via addLoan (creditAccountId)
          if (opts.reverseCredit && loan && loan.creditAccountId && loan.totalAmount) {
            const acc = s.accounts.find(a => a.id === loan.creditAccountId)
            const isUSD = acc?.currency === 'USD'
            newState.accounts = s.accounts.map(a =>
              a.id !== loan.creditAccountId ? a : isUSD
                ? { ...a, usdBalance: (a.usdBalance || 0) - loan.totalAmount }
                : { ...a, balance: (a.balance || 0) - loan.totalAmount }
            )
          }
          newState.deletedIds = { ...s.deletedIds, loans: [...(s.deletedIds?.loans || []), id] }
          return newState
        }),

      // ── Expenses ──────────────────────────────
      updateExpense: (id, updates) =>
        set(s => ({ expenses: s.expenses.map(e => e.id === id ? { ...e, ...updates } : e) })),
      updateExpenseMonthlyAmount: (id, monthKey, amount) =>
        set(s => ({
          expenses: s.expenses.map(e => e.id !== id ? e : {
            ...e,
            monthlyAmounts: { ...(e.monthlyAmounts || {}), [monthKey]: amount }
          })
        })),
      updateExpenseMonthlyAccount: (id, monthKey, accountId) =>
        set(s => ({
          expenses: s.expenses.map(e => e.id !== id ? e : {
            ...e,
            monthlyAccounts: { ...(e.monthlyAccounts || {}), [monthKey]: accountId }
          })
        })),
      addExpense: (expense) =>
        set(s => ({ expenses: [...s.expenses, { ...expense, id: 'e' + Date.now() }] })),
      deleteExpense: (id) =>
        set(s => {
          const item = s.expenses.find(e => e.id === id)
          if (item) {
            fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'הוצאה', name: item.name || id, id }),
            }).catch(() => {})
          }
          return {
            expenses: s.expenses.filter(e => e.id !== id),
            confirmedEvents: (s.confirmedEvents || []).filter(e => {
              const bare = String(e.id || '').replace(/_ro$/, '').replace(/_m\d+$/, '')
              return bare !== id
            }),
            deletedIds: { ...s.deletedIds, expenses: [...(s.deletedIds?.expenses || []), id] },
          }
        }),

      // ── Rental Income ─────────────────────────
      updateRentalIncome: (id, updates) =>
        set(s => ({ rentalIncome: s.rentalIncome.map(r => r.id === id ? { ...r, ...updates } : r) })),
      updateRentalMonthlyAmount: (id, monthKey, amount) =>
        set(s => ({
          rentalIncome: s.rentalIncome.map(r => r.id !== id ? r : {
            ...r,
            monthlyAmounts: { ...(r.monthlyAmounts || {}), [monthKey]: amount }
          })
        })),
      updateRentalMonthlyAccount: (id, monthKey, accountId) =>
        set(s => ({
          rentalIncome: s.rentalIncome.map(r => r.id !== id ? r : {
            ...r,
            monthlyAccounts: { ...(r.monthlyAccounts || {}), [monthKey]: accountId }
          })
        })),
      addRentalIncome: (item) =>
        set(s => ({ rentalIncome: [...s.rentalIncome, { ...item, id: 'r' + Date.now() }] })),
      deleteRentalIncome: (id) =>
        set(s => {
          const item = s.rentalIncome.find(r => r.id === id)
          if (item) {
            fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'שכירות', name: item.name || item.tenant || id, id }),
            }).catch(() => {})
          }
          return {
            rentalIncome: s.rentalIncome.filter(r => r.id !== id),
            confirmedEvents: (s.confirmedEvents || []).filter(e => {
              const bare = String(e.id || '').replace(/_ro$/, '').replace(/_m\d+$/, '')
              return bare !== id
            }),
            deletedIds: { ...s.deletedIds, rentalIncome: [...(s.deletedIds?.rentalIncome || []), id] },
          }
        }),

      // ── Future Income ─────────────────────────
      updateFutureIncome: (id, updates) =>
        set(s => {
          // אם העדכון מחליף אחד מהמערכים המקוננים (sessions/scheduledPayments/plannedShootDates)
          // בגרסה קצרה יותר — הרשומות שנעלמו נמחקו בכוונה. רושמים תומבסטון כדי שהסנכרון
          // בין מכשירים לא "יציל" אותן בחזרה מגרסה ישנה יותר שעדיין מכילה אותן.
          const item = s.futureIncome.find(f => f.id === id)
          let deletedSubIds = s.deletedSubIds
          if (item) {
            SUB_ARRAY_FIELDS.forEach(field => {
              if (!Array.isArray(updates[field])) return
              const before = (item[field] || []).map(x => x?.id).filter(Boolean)
              const after  = new Set(updates[field].map(x => x?.id).filter(Boolean))
              const removed = before.filter(bid => !after.has(bid))
              removed.forEach(subId => { deletedSubIds = tombstoneSubIds(deletedSubIds, field, id, subId) })
            })
          }
          return {
            futureIncome: s.futureIncome.map(f => f.id === id ? { ...f, ...updates } : f),
            ...(deletedSubIds !== s.deletedSubIds ? { deletedSubIds } : {}),
          }
        }),
      bubbleIncomeToTop: (id) =>
        set(s => {
          const item = s.futureIncome.find(f => f.id === id)
          if (!item) return s
          return { futureIncome: [item, ...s.futureIncome.filter(f => f.id !== id)] }
        }),
      addFutureIncome: (item) =>
        set(s => ({ futureIncome: [{ ...item, id: 'fi' + Date.now(), status: 'pending' }, ...s.futureIncome] })),
      deleteFutureIncome: (id) =>
        set(s => {
          const item = s.futureIncome.find(f => f.id === id)
          if (item) {
            fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'הכנסה עתידית', name: item.name || item.projectName || id, id }),
            }).catch(() => {})
          }
          return {
            futureIncome: s.futureIncome.filter(f => f.id !== id),
            confirmedEvents: (s.confirmedEvents || []).filter(e => {
              const bare = String(e.id || '').replace(/_ro$/, '').replace(/_m\d+$/, '')
              return bare !== id
            }),
            deletedIds: { ...s.deletedIds, futureIncome: [...(s.deletedIds?.futureIncome || []), id] },
          }
        }),
      markIncomeReceived: (id, accountId) =>
        set(s => {
          const item = s.futureIncome.find(f => f.id === id)
          if (!item) return s
          // מזכים רק את היתרה שעוד לא התקבלה — תשלומים חלקיים/פעימות כבר זוכו בחשבון בעת רישומם
          // (אחרת סימון "התקבל" על פרויקט ששולם בחלקו היה מזכה את הסכום המלא פעם נוספת).
          const base = incomeRemainingBase(item)
          // הסכום שבפועל מגיע לחשבון הבנק: בסיס × (1-עמלה) × (1+מעמ)
          const amt  = baseToBank(item, base)
          const accId = accountId || item.accountId || null
          // Guard: if Dashboard already confirmed this item, skip the account credit
          const alreadyConfirmed = (s.confirmedEvents || []).some(e => {
            const bare = String(e.id || '').replace(/_ro$/, '').replace(/_m\d+$/, '')
            return bare === id
          })
          const newFI = s.futureIncome.map(f =>
            f.id === id ? { ...f, status: 'received', receivedDate: new Date().toISOString(), _receivedAmt: alreadyConfirmed ? 0 : amt, _receivedAccId: accId } : f
          )
          if (alreadyConfirmed || !accId || !amt) return { futureIncome: newFI }
          const accounts = s.accounts.map(a =>
            a.id !== accId ? a : { ...a, balance: (a.balance || 0) + amt }
          )
          return { futureIncome: newFI, accounts }
        }),
      markIncomePending: (id) =>
        set(s => {
          const item = s.futureIncome.find(f => f.id === id)
          if (!item) return s
          const newFI = s.futureIncome.map(f =>
            f.id === id ? { ...f, status: 'pending', receivedDate: null, _receivedAmt: null, _receivedAccId: null } : f
          )
          if (!item._receivedAccId || !item._receivedAmt) return { futureIncome: newFI }
          const accounts = s.accounts.map(a =>
            a.id !== item._receivedAccId ? a : { ...a, balance: (a.balance || 0) - item._receivedAmt }
          )
          return { futureIncome: newFI, accounts }
        }),
      // תשלום חלקי על פרויקט הכנסה —
      // הסכום שמועבר ל-addIncomePayment הוא הסכום שבאמת הגיע לחשבון הבנק
      // (ברוטו, עם מע״מ ואחרי עמלת סוכן). המערכת גוזרת ממנו את חלק ה"בסיס"
      // שיקוזז מיתרת הפרויקט. הפרויקט עצמו מתנהל בבסיס.
      addIncomePayment: (incomeId, bankAmount, accountId) =>
        set(s => {
          const item = s.futureIncome.find(f => f.id === incomeId)
          if (!item || !bankAmount) return s
          const isUSD = item.currency === 'USD'
          // עבור דולרים או פרויקטים בלי מתגים — הבסיס שווה לסכום שנכנס
          const baseAmount = isUSD ? bankAmount : bankToBase(item, bankAmount)
          const payment = {
            id: 'pay' + Date.now(),
            amount: baseAmount,   // זה מה שמקזז את יתרת הפרויקט
            bankAmount,           // זה מה שבאמת נכנס לחשבון
            accountId,
            date: new Date().toISOString(),
          }
          const newFI = s.futureIncome.map(f => f.id === incomeId ? { ...f, payments: [...(f.payments || []), payment] } : f)
          if (!accountId) return { futureIncome: newFI }
          const accounts = s.accounts.map(a => {
            if (a.id !== accountId) return a
            if (isUSD) return { ...a, usdBalance: (a.usdBalance || 0) + bankAmount }
            return { ...a, balance: (a.balance || 0) + bankAmount }
          })
          return { futureIncome: newFI, accounts }
        }),
      removeIncomePayment: (incomeId, paymentId) =>
        set(s => {
          const item = s.futureIncome.find(f => f.id === incomeId)
          if (!item) return s
          const payment = (item.payments || []).find(p => p.id === paymentId)
          if (!payment) return s
          // לביטול הזיכוי — להשתמש בסכום שבאמת נכנס לחשבון. תשלומים ישנים
          // שאין להם bankAmount נזקפים לפי amount (שהיה גם הסכום שזוכה אז).
          const creditReversal = payment.bankAmount != null ? payment.bankAmount : payment.amount
          const newFI = s.futureIncome.map(f => f.id === incomeId ? { ...f, payments: (f.payments || []).filter(p => p.id !== paymentId) } : f)
          if (!payment.accountId) return { futureIncome: newFI }
          const isUSD = item.currency === 'USD'
          const accounts = s.accounts.map(a => {
            if (a.id !== payment.accountId) return a
            if (isUSD) return { ...a, usdBalance: (a.usdBalance || 0) - creditReversal }
            return { ...a, balance: (a.balance || 0) - creditReversal }
          })
          return { futureIncome: newFI, accounts }
        }),

      // ── פעימות / תשלומים מתוכננים (scheduledPayments) ──
      // לוח התשלומים הצפויים של הפרויקט. כל פעימה: { id, amount(בסיס), dueDate, receivedAt?, paymentId?, invoiceFile? }
      addScheduledPayment: (incomeId, { amount, dueDate }) =>
        set(s => ({ futureIncome: s.futureIncome.map(f => f.id !== incomeId ? f : {
          ...f,
          scheduledPayments: [...(f.scheduledPayments || []), { id: 'scp' + Date.now(), amount: Number(amount) || 0, dueDate: dueDate || '' }],
        })})),
      updateScheduledPayment: (incomeId, pulseId, updates) =>
        set(s => ({ futureIncome: s.futureIncome.map(f => f.id !== incomeId ? f : {
          ...f,
          scheduledPayments: (f.scheduledPayments || []).map(p => p.id !== pulseId ? p : {
            ...p,
            ...(updates.amount  !== undefined ? { amount: Number(updates.amount) || 0 } : {}),
            ...(updates.dueDate !== undefined ? { dueDate: updates.dueDate } : {}),
          }),
        })})),
      setScheduledPaymentInvoice: (incomeId, pulseId, { invoiceFile, invoiceFileName }) =>
        set(s => ({ futureIncome: s.futureIncome.map(f => f.id !== incomeId ? f : {
          ...f,
          scheduledPayments: (f.scheduledPayments || []).map(p => p.id !== pulseId ? p : { ...p, invoiceFile, invoiceFileName }),
        })})),
      removeScheduledPayment: (incomeId, pulseId) =>
        set(s => ({
          futureIncome: s.futureIncome.map(f => f.id !== incomeId ? f : {
            ...f,
            scheduledPayments: (f.scheduledPayments || []).filter(p => p.id !== pulseId),
          }),
          deletedSubIds: tombstoneSubIds(s.deletedSubIds, 'scheduledPayments', incomeId, pulseId),
        })),
      // יצירת N פעימות בחלוקה שווה מתוך סכום הפרויקט (total — אופציונלי, אחרת f.amount)
      createScheduledPaymentsFromCount: (incomeId, count, total) =>
        set(s => ({ futureIncome: s.futureIncome.map(f => {
          if (f.id !== incomeId) return f
          const n = Math.max(1, Math.min(24, Math.floor(Number(count) || 1)))
          const tot = Number(total != null ? total : f.amount) || 0
          const base = Math.floor((tot / n) * 100) / 100
          const pulses = Array.from({ length: n }, (_, i) => ({
            id: 'scp' + (Date.now() + i),
            amount: i === n - 1 ? Math.round((tot - base * (n - 1)) * 100) / 100 : base,
            dueDate: '',
          }))
          return { ...f, scheduledPayments: pulses }
        })})),
      // סימון פעימה כהתקבלה — מזכה חשבון בנק כמו תשלום חלקי (יוצר רישום ב-payments[] ומקשר אליו)
      markScheduledPaymentReceived: (incomeId, pulseId, accountId) =>
        set(s => {
          const item = s.futureIncome.find(f => f.id === incomeId)
          if (!item) return s
          const pulse = (item.scheduledPayments || []).find(p => p.id === pulseId)
          if (!pulse) return s
          const isUSD = item.currency === 'USD'
          const base = Number(pulse.amount) || 0
          const bankAmount = isUSD ? base : baseToBank(item, base)
          const payId = 'pay' + Date.now()
          const today = new Date().toISOString().slice(0, 10)
          const payment = { id: payId, amount: base, bankAmount, accountId: accountId || null, date: new Date().toISOString(), _pulseId: pulseId }
          const newFI = s.futureIncome.map(f => f.id !== incomeId ? f : {
            ...f,
            scheduledPayments: (f.scheduledPayments || []).map(p => p.id !== pulseId ? p : { ...p, receivedAt: today, paymentId: payId }),
            payments: [...(f.payments || []), payment],
          })
          if (!accountId || !bankAmount) return { futureIncome: newFI }
          const accounts = s.accounts.map(a => {
            if (a.id !== accountId) return a
            if (isUSD) return { ...a, usdBalance: (a.usdBalance || 0) + bankAmount }
            return { ...a, balance: (a.balance || 0) + bankAmount }
          })
          return { futureIncome: newFI, accounts }
        }),
      // ביטול סימון — מסיר את התשלום המקושר ומבטל את הזיכוי בחשבון
      unmarkScheduledPaymentReceived: (incomeId, pulseId) =>
        set(s => {
          const item = s.futureIncome.find(f => f.id === incomeId)
          if (!item) return s
          const pulse = (item.scheduledPayments || []).find(p => p.id === pulseId)
          if (!pulse) return s
          const payId = pulse.paymentId
          const payment = (item.payments || []).find(p => p.id === payId)
          const newFI = s.futureIncome.map(f => f.id !== incomeId ? f : {
            ...f,
            scheduledPayments: (f.scheduledPayments || []).map(p => {
              if (p.id !== pulseId) return p
              const { receivedAt, paymentId, ...rest } = p
              return rest
            }),
            payments: payId ? (f.payments || []).filter(p => p.id !== payId) : (f.payments || []),
          })
          if (!payment || !payment.accountId) return { futureIncome: newFI }
          const isUSD = item.currency === 'USD'
          const reversal = payment.bankAmount != null ? payment.bankAmount : payment.amount
          const accounts = s.accounts.map(a => {
            if (a.id !== payment.accountId) return a
            if (isUSD) return { ...a, usdBalance: (a.usdBalance || 0) - reversal }
            return { ...a, balance: (a.balance || 0) - reversal }
          })
          return { futureIncome: newFI, accounts }
        }),
      // Partial payments on rentalIncome — same logic but on rentalIncome[]
      addRentalPayment: (rentalId, amount, accountId, mKey) =>
        set(s => {
          const item = s.rentalIncome.find(r => r.id === rentalId)
          if (!item || !amount) return s
          const payment = { id: 'pay' + Date.now(), amount, accountId, date: new Date().toISOString(), mKey: mKey || null }
          const isUSD = item.currency === 'USD'
          const newRental = s.rentalIncome.map(r => r.id !== rentalId ? r : {
            ...r, payments: [...(r.payments || []), payment]
          })
          if (!accountId) return { rentalIncome: newRental }
          const accounts = s.accounts.map(a => {
            if (a.id !== accountId) return a
            if (isUSD) return { ...a, usdBalance: (a.usdBalance || 0) + amount }
            return { ...a, balance: (a.balance || 0) + amount }
          })
          return { rentalIncome: newRental, accounts }
        }),
      removeRentalPayment: (rentalId, paymentId) =>
        set(s => {
          const item = s.rentalIncome.find(r => r.id === rentalId)
          if (!item) return s
          const payment = (item.payments || []).find(p => p.id === paymentId)
          if (!payment) return s
          const newRental = s.rentalIncome.map(r => r.id === rentalId
            ? { ...r, payments: (r.payments || []).filter(p => p.id !== paymentId) }
            : r)
          if (!payment.accountId) return { rentalIncome: newRental }
          const isUSD = item.currency === 'USD'
          const accounts = s.accounts.map(a => {
            if (a.id !== payment.accountId) return a
            if (isUSD) return { ...a, usdBalance: (a.usdBalance || 0) - payment.amount }
            return { ...a, balance: (a.balance || 0) - payment.amount }
          })
          return { rentalIncome: newRental, accounts }
        }),

      addWorkSession: (incomeId, session) =>
        set(s => ({ futureIncome: s.futureIncome.map(f => {
          if (f.id !== incomeId) return f
          const sessions = [...(f.sessions || []), { ...session, id: 'ws' + Date.now() }]
          const amount = sessions.reduce((sum, ws) => sum + (ws.amount || 0), 0)
          const scheduledPayments = f.scheduledPayments?.length ? syncPulsesToAmount(f.scheduledPayments, amount) : f.scheduledPayments
          return { ...f, sessions, amount, ...(scheduledPayments ? { scheduledPayments } : {}) }
        })})),
      deleteWorkSession: (incomeId, sessionId) =>
        set(s => {
          const income = s.futureIncome.find(f => f.id === incomeId)
          const session = income?.sessions?.find(ws => ws.id === sessionId)
          fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'סשן עבודה', name: `${income?.name || incomeId} / ${session?.date || sessionId}`, id: sessionId }),
          }).catch(() => {})
          return {
            futureIncome: s.futureIncome.map(f => {
              if (f.id !== incomeId) return f
              const sessions = (f.sessions || []).filter(ws => ws.id !== sessionId)
              const amount = sessions.reduce((sum, ws) => sum + (ws.amount || 0), 0)
              const scheduledPayments = f.scheduledPayments?.length ? syncPulsesToAmount(f.scheduledPayments, amount) : f.scheduledPayments
              return { ...f, sessions, amount, ...(scheduledPayments ? { scheduledPayments } : {}) }
            }),
            deletedSubIds: tombstoneSubIds(s.deletedSubIds, 'sessions', incomeId, sessionId),
          }
        }),
      updateWorkSession: (incomeId, sessionId, updates) =>
        set(s => ({ futureIncome: s.futureIncome.map(f => {
          if (f.id !== incomeId) return f
          const sessions = (f.sessions || []).map(ws => ws.id === sessionId ? { ...ws, ...updates } : ws)
          const amount = sessions.reduce((sum, ws) => sum + (ws.amount || 0), 0)
          const scheduledPayments = f.scheduledPayments?.length ? syncPulsesToAmount(f.scheduledPayments, amount) : f.scheduledPayments
          return { ...f, sessions, amount, ...(scheduledPayments ? { scheduledPayments } : {}) }
        })})),

      // ── Debts ─────────────────────────────────
      updateDebt: (id, updates) =>
        set(s => ({ debts: s.debts.map(d => d.id === id ? { ...d, ...updates } : d) })),
      addDebt: (debt) =>
        set(s => ({ debts: [...s.debts, { ...debt, id: 'd' + Date.now() }] })),
      deleteDebt: (id) =>
        set(s => {
          const item = s.debts.find(d => d.id === id)
          if (item) {
            fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'חוב', name: item.name || id, id }),
            }).catch(() => {})
          }
          return { debts: s.debts.filter(d => d.id !== id), deletedIds: { ...s.deletedIds, debts: [...(s.deletedIds?.debts || []), id] } }
        }),

      // ── Dismissed Events (hidden from today without deleting) ────────────
      dismissedEvents: [], // [{ id, date }]
      dismissEvent: (id, date) =>
        set(s => ({ dismissedEvents: [...(s.dismissedEvents || []), { id, date }] })),
      undismissEvent: (id, date) =>
        set(s => ({ dismissedEvents: (s.dismissedEvents || []).filter(d => !(d.id === id && d.date === date)) })),

      // ── Reminders ─────────────────────────────
      reminders: [],
      addReminder: (reminder) =>
        set(s => ({ reminders: [...(s.reminders || []), { ...reminder, id: 'rem' + Date.now(), done: false }] })),
      updateReminder: (id, updates) =>
        set(s => ({ reminders: (s.reminders || []).map(r => r.id === id ? { ...r, ...updates } : r) })),
      deleteReminder: (id) =>
        set(s => {
          const item = s.reminders?.find(r => r.id === id)
          if (item) {
            fetch('https://financial-notify.tomer-finance.workers.dev/notify-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'תזכורת', name: item.title || item.text || item.name || id, id }),
            }).catch(() => {})
          }
          return { reminders: (s.reminders || []).filter(r => r.id !== id) }
        }),
      doneReminder: (id) =>
        set(s => ({ reminders: (s.reminders || []).map(r => r.id === id ? { ...r, done: true } : r) })),
      undoneReminder: (id) =>
        set(s => ({ reminders: (s.reminders || []).map(r => r.id === id ? { ...r, done: false } : r) })),
      // monthly reminder: dismiss for current month only
      doneReminderMonth: (id, monthKey) =>
        set(s => ({ reminders: (s.reminders || []).map(r => r.id === id ? { ...r, doneMonths: [...(r.doneMonths || []), monthKey] } : r) })),
      undoneReminderMonth: (id, monthKey) =>
        set(s => ({ reminders: (s.reminders || []).map(r => r.id === id ? { ...r, doneMonths: (r.doneMonths || []).filter(m => m !== monthKey) } : r) })),

      // ── Confirmed Events ──────────────────────
      confirmedEvents: [],
      confirmEvent: (id, date, accountId, delta, isUSD, ro, destAccountId) =>
        set(s => {
          const _now = new Date(); _now.setHours(0, 0, 0, 0)
          const confirmedOn = _now.toISOString().split('T')[0]
          const newConfirmed = [...s.confirmedEvents, { id, date, accountId, delta, isUSD, confirmedOn, ...(ro ? { _ro: true } : {}), ...(destAccountId ? { destAccountId } : {}) }]
          let accounts = s.accounts
          let investments = s.investments
          // עדכון יתרות חשבונות (רק אם יש חשבון ו-delta)
          if (accountId && delta) {
            accounts = s.accounts.map(a => {
              if (a.id !== accountId) return a
              if (isUSD) return { ...a, usdBalance: (a.usdBalance || 0) + delta }
              return { ...a, balance: (a.balance || 0) + delta }
            })
            if (destAccountId) {
              const credit = Math.abs(delta)
              if (destAccountId.startsWith('inv:')) {
                const invId = destAccountId.slice(4)
                investments = s.investments.map(i => i.id !== invId ? i : { ...i, value: (i.value || 0) + credit })
              } else {
                accounts = accounts.map(a => a.id !== destAccountId ? a : { ...a, balance: (a.balance || 0) + credit })
              }
            }
          }
          // עדכון הלוואה — רק להלוואות ללא לוח סילוקין (לוח סילוקין מחושב אוטומטית)
          let loans = s.loans
          const loanId = String(id || '').replace(/_ro$/, '').replace(/_m\d+$/, '')
          if (loanId) {
            const loan = s.loans.find(l => l.id === loanId)
            if (loan) {
              let newBal = null
              if (loan.balanceOverride != null) {
                // override ידני — מוריד סכום תשלום
                const paymentAmt = Math.abs(delta) || loan.monthlyPayment || 0
                newBal = Math.max(0, Math.round(loan.balanceOverride - paymentAmt))
              } else if (loan.paymentSchedule?.length) {
                // לוח סילוקין — מתקדם שורה אחת מעבר לשורה האחרונה שכבר עברה
                const todayStr2 = new Date().toISOString().split('T')[0]
                const sorted = [...loan.paymentSchedule].sort((a, b) => (a.date || '').localeCompare(b.date || ''))
                const lastPastIdx = sorted.reduce((idx, p, i) => p.date && p.date <= todayStr2 ? i : idx, -1)
                const nextEntry = sorted[lastPastIdx + 1]
                if (nextEntry?.remainingBalance != null) newBal = Math.round(nextEntry.remainingBalance)
              } else if (loan.startDate && loan.durationMonths) {
                // נוסחת שפיצר — סוף החודש כדי לכלול את תאריך החיוב גם אם עוד לא הגיע
                const endOfMonth = (date || '').slice(0, 7) + '-31'
                const n = _paymentsAt(loan.startDate, loan.chargeDay, loan.durationMonths, endOfMonth)
                newBal = _formulaBalance(loan, n)
              }
              loans = s.loans.map(l => l.id !== loanId ? l : {
                ...l,
                paidCount: (l.paidCount || 0) + 1,
                ...(newBal != null ? { balanceOverride: newBal, _prevBalanceOverride: l.balanceOverride ?? null } : {}),
                _updatedAt: Date.now(),
              })
            }
          }
          return { confirmedEvents: newConfirmed, accounts, investments, loans }
        }),
      unconfirmEvent: (id, date) =>
        set(s => {
          const ev = s.confirmedEvents.find(e => e.id === id && e.date === date)
          const newConfirmed = s.confirmedEvents.filter(e => !(e.id === id && e.date === date))
          if (!ev) return { confirmedEvents: newConfirmed }
          let accounts = s.accounts
          let investments = s.investments
          // החזרת יתרות חשבונות (רק אם יש חשבון ו-delta)
          if (ev.accountId && ev.delta) {
            accounts = s.accounts.map(a => {
              if (a.id !== ev.accountId) return a
              if (ev.isUSD) return { ...a, usdBalance: (a.usdBalance || 0) - ev.delta }
              return { ...a, balance: (a.balance || 0) - ev.delta }
            })
            if (ev.destAccountId) {
              const credit = Math.abs(ev.delta)
              if (ev.destAccountId.startsWith('inv:')) {
                const invId = ev.destAccountId.slice(4)
                investments = s.investments.map(i => i.id !== invId ? i : { ...i, value: (i.value || 0) - credit })
              } else {
                accounts = accounts.map(a => a.id !== ev.destAccountId ? a : { ...a, balance: (a.balance || 0) - credit })
              }
            }
          }
          // החזרת יתרת הלוואה כשמבטלים אישור תשלום
          // החזרת יתרת הלוואה — רק להלוואות ללא לוח סילוקין
          let loans = s.loans
          const unconfLoanId = String(ev.id || '').replace(/_ro$/, '').replace(/_m\d+$/, '')
          if (unconfLoanId) {
            const loan = s.loans.find(l => l.id === unconfLoanId)
            if (loan) {
              loans = s.loans.map(l => l.id !== unconfLoanId ? l : {
                ...l,
                paidCount: Math.max(0, (l.paidCount || 0) - 1),
                balanceOverride: '_prevBalanceOverride' in l ? l._prevBalanceOverride : (
                  l.balanceOverride != null
                    ? l.balanceOverride + (Math.abs(ev.delta) || l.monthlyPayment || 0)
                    : undefined
                ),
                _prevBalanceOverride: undefined,
                _updatedAt: Date.now(),
              })
            }
          }
          return { confirmedEvents: newConfirmed, accounts, investments, loans }
        }),

      // ── Settings ──────────────────────────────
      setPrimeRate: (rate) => set({ primeRate: rate }),
      setEurRate:   (rate) => set({ eurRate: rate }),
      setUsdRate:   (rate) => set({ usdRate: rate }),
      setRatesLastFetched: (ts) => set({ ratesLastFetched: ts }),
      setRates:     (rates) => set({ rates }),
      clearShlioConfirmed: () =>
        set(s => {
          const shlioEntries = (s.confirmedEvents || []).filter(e => e.id === 'r5')
          if (shlioEntries.length === 0) return s
          const totalUSD = shlioEntries.reduce((sum, e) => sum + (e.delta || 1050), 0)
          const newConfirmed = s.confirmedEvents.filter(e => e.id !== 'r5')
          const accounts = s.accounts.map(a =>
            a.id !== 'ba12' ? a : { ...a, usdBalance: (a.usdBalance || 0) - totalUSD }
          )
          return { confirmedEvents: newConfirmed, accounts }
        }),
    }),
    {
      name: 'financial-app-v14',
      storage: createJSONStorage(() => safeLocalStorage),
      version: 48,
      migrate: (state) => {
        // ── v19: accountId fields + e1→e1a/e1b split ──────────────────────
        const loanUpdates = {
          'l1':  { accountId: 'ba8', effectiveAmount: 4400 },
          'l2':  { accountId: 'ba6' }, 'l3':  { accountId: 'ba6' },
          'l4':  { accountId: 'ba1' }, 'l5':  { accountId: 'ba2' },
          'l6':  { accountId: 'ba6' }, 'l7':  { accountId: 'ba6' },
          'l8':  { accountId: 'ba6' }, 'l9':  { accountId: 'ba2' },
          'l1':  { balanceOverride: 640000 },
          'l12': { accountId: 'ba1' }, 'l15': { accountId: 'ba12' },
          'l16': { accountId: 'ba12' },
          'l17': { paidByFriend: true, friendName: 'אליעזר', reminderDaysBefore: 2, extras: [{ name: 'שעון', amount: 3700, remainingPayments: 7 }] },
          'l18': { paidByFriend: true, friendName: 'אליעזר', reminderDaysBefore: 2 },
        }
        const expenseUpdates = {
          'e2':    { paidViaCredit: true },
          'e4':    { accountId: 'ba5' }, 'e5':  { accountId: 'ba2' },
          'e9':    { accountId: 'ba4', note: 'יעל בינלאומי' }, 'e7':  { accountId: 'ba12' },
          'e8':    { accountId: 'ba12' }, 'e10': { accountId: 'ba5' },
          'e_cc1': { chargeDay: 10 },
          'e_cc2': { chargeDay: 10 },
          'e_cc3': { chargeDay: 10 },
        }
        const rentalUpdates = {
          'r1': { noBalanceEffect: true },
          'r2': { accountId: 'ba6' }, 'r3': { accountId: 'ba12' },
          'r4': { accountId: 'ba12' }, 'r5': { accountId: 'ba12' },
          'r6': { accountId: 'ba4' },
        }
        // הסר d1 ו-d3 מחובות, הסר inv7 ו-inv8 מהשקעות
        const cleanedDebts = (state.debts || [])
          .filter(d => d.id !== 'd1' && d.id !== 'd3' && d.id !== 'd6')
          .map(d => {
            if (d.id === 'd3') return null // שליו הועבר
            return d
          })
          .filter(Boolean)

        // הוסף פקדון משתלה לחובות אם לא קיים
        const hasNursery = cleanedDebts.some(d => d.id === 'd3_nursery')
        const debtsWithNursery = hasNursery
          ? cleanedDebts
          : [...cleanedDebts, { id: 'd3_nursery', name: 'פקדון משתלה', amount: 21000, type: 'owed_to_us', expectedDate: null, notes: '' }]

        // הסר inv7 ו-inv8 מהשקעות
        const cleanedInvestments = (state.investments || [])
          .filter(i => i.id !== 'inv7' && i.id !== 'inv8')
          .map(i => {
            if (i.id === 'inv2') return { ...i, name: 'חיסכון טהור פניקס יעל', value: 301269 }
            if (i.id === 'inv4') return { ...i, name: 'קרן השתלמות מור יעל',   value: 182269 }
            return i
          })

        // הוסף גיא, שליו וקופת גמל אביגיל להשקעות אם לא קיימים
        const hasGuy    = cleanedInvestments.some(i => i.id === 'inv10')
        const hasShlio  = cleanedInvestments.some(i => i.id === 'inv11')
        const hasAvigail = cleanedInvestments.some(i => i.id === 'inv12')
        const investmentsWithFx = [
          ...cleanedInvestments,
          ...(!hasGuy     ? [{ id: 'inv10', name: 'גיא משה',        value: 0, type: 'cash',    owner: 'משותף', currency: 'EUR', originalAmount: 123600 }] : []),
          ...(!hasShlio   ? [{ id: 'inv11', name: 'שליו',            value: 0, type: 'cash',    owner: 'משותף', currency: 'USD', originalAmount: 42000  }] : []),
          ...(!hasAvigail ? [{ id: 'inv12', name: 'קופת גמל אביגיל', value: 0, type: 'savings', owner: 'יעל' }] : []),
        ]

        return {
          ...state,
          eurRate:         (state.eurRate && state.eurRate >= 1.5) ? state.eurRate : 3.6283,
          usdRate:         (state.usdRate && state.usdRate >= 1.5) ? state.usdRate : 3.61,
          ratesLastFetched: null,
          debts: debtsWithNursery,
          deletedIds: {
            ...(state.deletedIds || {}),
            debts: [...new Set([...(state.deletedIds?.debts || []), 'd6'])],
          },
          investments: investmentsWithFx,
          accounts: (() => {
            const existing = state.accounts || []
            const ids = existing.map(a => a.id)
            const toAdd = [
              ...(!ids.includes('ba11') ? [{ id: 'ba11', name: 'Chase Personal (...3398)', bank: 'Chase', balance: 0, currency: 'USD', usdBalance: 991.44,  owner: 'יעל', type: 'checking' }] : []),
              ...(!ids.includes('ba12') ? [{ id: 'ba12', name: 'Chase Business (...1528)', bank: 'Chase', balance: 0, currency: 'USD', usdBalance: 3522.39, owner: 'יעל', type: 'business' }] : []),
            ]
            const withNew = [...existing, ...toAdd]
            // v26: fix ba12 balance
            const afterV26 = withNew.map(a => a.id === 'ba12' ? { ...a, usdBalance: 3522.39 } : a)
            // v33: restore balances for any CC confirmations that were recorded during testing
            const CC_IDS = ['e_cc1', 'e_cc2', 'e_cc3']
            const ccConfirmed = (state.confirmedEvents || []).filter(e => CC_IDS.includes(e.id) && e.delta && e.accountId)
            if (ccConfirmed.length === 0) return afterV26
            return afterV26.map(a => {
              const restore = ccConfirmed.filter(e => e.accountId === a.id).reduce((s, e) => s - e.delta, 0)
              return restore !== 0 ? { ...a, balance: (a.balance || 0) + restore } : a
            })
          })(),
          futureIncome: (() => {
            const existing = (state.futureIncome || []).map(f =>
              f.id === 'fi1' ? { ...f, expectedDate: '2026-05-01' } : f
            )
            const ids = existing.map(f => f.id)
            const toAdd = [
              { id: 'fi13', name: 'טיפול זוגי',  amount: 0, expectedDate: null, status: 'pending', notes: '', isWorkLog: true, sessions: [] },
              { id: 'fi14', name: 'הקלטות ניצן', amount: 0, expectedDate: null, status: 'pending', notes: '', isWorkLog: true, sessions: [] },
              { id: 'fi15', name: 'הטבח',         amount: 0, expectedDate: null, status: 'pending', notes: '', isWorkLog: true, sessions: [] },
              { id: 'fi16', name: 'תשלום לאמא — הלוואה + משכנתא', amount: -14325, expectedDate: '2026-05-01', status: 'pending', notes: 'ד6: 6,000 הלוואה + 7,500 משכנתא מרץ', isPayment: true },
            ].filter(f => !ids.includes(f.id))
            return [...existing, ...toAdd]
          })(),
          expenses: (() => {
            // v29: remove e1, e1a, e1b → replace with 3 separate credit card expenses
            let existing = (state.expenses || []).filter(e => e.id !== 'e1' && e.id !== 'e1a' && e.id !== 'e1b')
            const ids = existing.map(e => e.id)
            const toAdd = [
              ...(!ids.includes('e_cc1') ? [{ id: 'e_cc1', name: 'תומר פליי קארד',      amount: 10000, chargeDay: 10, category: 'credit', accountId: 'ba2', note: 'תומר בינלאומי', monthlyAmounts: {} }] : []),
              ...(!ids.includes('e_cc2') ? [{ id: 'e_cc2', name: 'אמריקן אקספרס תומר', amount: 10000, chargeDay: 10, category: 'credit', accountId: 'ba2', note: 'תומר בינלאומי', monthlyAmounts: {} }] : []),
              ...(!ids.includes('e_cc3') ? [{ id: 'e_cc3', name: 'יעל פליי קארד',       amount: 5000,  chargeDay: 10, category: 'credit', accountId: 'ba4', note: 'יעל בינלאומי',  monthlyAmounts: {} }] : []),
              ...(!ids.includes('e9')  ? [{ id: 'e9',  name: 'קופת גמל אביגיל', amount: 1500, chargeDay: 15, category: 'savings', accountId: 'ba2', note: 'תומר בינלאומי' }] : []),
              ...(!ids.includes('e7')  ? [{ id: 'e7',  name: 'שכירות West Knoll', amount: 0, usdAmount: 3300, currency: 'USD', chargeDay: 1, category: 'rent', accountId: 'ba12', note: 'Chase Business' }] : []),
              ...(!ids.includes('e10') ? [{ id: 'e10', name: 'רונן רואה חשבון', amount: 531, chargeDay: 6, category: 'business', accountId: 'ba5', note: 'בינלאומי עסקי יעל' }] : []),
              ...(!ids.includes('e8')  ? [{ id: 'e8',  name: 'יוסף — טסלה וחשבונות', amount: 0, usdAmount: 1250, usdDeductions: '-$425 -$67', currency: 'USD', chargeDay: 1, category: 'transport', accountId: 'ba12', note: 'Chase Business' }] : []),
            ]
            return existing
              .map(e => {
                if (e.id === 'e7') return { ...e, usdAmount: 3300 }
                if (e.id === 'e8') return { ...e, usdAmount: 1250, usdGross: undefined, usdDeductions: '-$425 -$67' }
                // v37: force CC expenses back to chargeDay 10 and clear test monthlyAmounts
                if (e.id === 'e_cc1') return { ...e, chargeDay: 10, amount: 20000, monthlyAmounts: {} }
                if (e.id === 'e_cc2') return { ...e, chargeDay: 10, amount: 1000,  monthlyAmounts: {} }
                if (e.id === 'e_cc3') return { ...e, chargeDay: 10, amount: 4000,  monthlyAmounts: {} }
                return e
              })
              .map(e => expenseUpdates[e.id] ? { ...e, ...expenseUpdates[e.id] } : e)
              .concat(toAdd.filter(t => !ids.includes(t.id)))
          })(),
          rentalIncome: (() => {
            const existing = state.rentalIncome || []
            const ids = existing.map(r => r.id)
            const toAdd = [
              ...(!ids.includes('r3') ? [{ id: 'r3', name: 'אופיר שוכרת West Knoll', amount: 0, usdAmount: 3500, currency: 'USD', chargeDay: 30, notes: '', accountId: 'ba12', note: 'Chase Business' }] : []),
              ...(!ids.includes('r4') ? [{ id: 'r4', name: 'Omri Tesla',             amount: 0, usdAmount: 980,  currency: 'USD', chargeDay: 1,  notes: '', accountId: 'ba12', note: 'Chase Business' }] : []),
              ...(!ids.includes('r5') ? [{ id: 'r5', name: 'שליו ריבית',    amount: 0, usdAmount: 1050, currency: 'USD', chargeDay: 24, notes: '', accountId: 'ba12', note: 'Chase Business' }] : []),
              ...(!ids.includes('r6') ? [{ id: 'r6', name: 'קצבת ילדים',   amount: 173, chargeDay: 17, notes: '', accountId: 'ba4', note: 'יעל בינלאומי' }] : []),
              ...(!ids.includes('r7') ? [{ id: 'r7', name: 'ליאת — החזר חוב', amount: 1000, chargeDay: 10, debtId: 'd2', note: 'מקזז מחוב ליאת' }] : []),
            ]
            return [...existing, ...toAdd]
              .map(r => rentalUpdates[r.id] ? { ...r, ...rentalUpdates[r.id] } : r)
          })(),
          friendReminders: state.friendReminders || [],
          loans: (() => {
            const base = (state.loans || []).filter(l => l.id !== 'l13' && l.id !== 'l10' && l.id !== 'l11' && l.name !== 'דיסקונט תומר' && l.name !== 'דיסקונט יעל').map(l => {
              if (l.id === 'l4')  return { ...l, totalAmount: 75000, monthlyPayment: 809, startDate: '2021-11-07' }
              if (l.id === 'l12') return { ...l, totalAmount: 40000, monthlyPayment: 666, chargeDay: 10, durationMonths: 60, interestRate: 0, startDate: '2024-02-28' }
              if (l.id === 'l3')  return { ...l, totalAmount: 100000, monthlyPayment: 1920, interestRate: 6.0, interestType: 'fixed', startDate: '2021-11-18' }
              if (l.id === 'l2')  return { ...l, totalAmount: null, monthlyPayment: 5793, durationMonths: null, startDate: null, balanceOverride: 530361 }
              if (l.id === 'l19' || l.id === 'l20') return { ...l, startDate: '2026-04-20', chargeDay: 20, durationMonths: 36, totalAmount: 30000, monthlyPayment: 833, balanceOverride: 29167, interestRate: 0, interestType: 'fixed' }
              return l
            })
            const ids = base.map(l => l.id)
            const toAdd = [
              ...(!ids.includes('l17') ? [{ id: 'l17', name: 'אליעזר — פועלים', totalAmount: 250000, monthlyPayment: 11082, chargeDay: 20, durationMonths: 24, interestRate: 6.0, interestType: 'prime+0.5', startDate: '2026-01-07', owner: 'תומר', type: 'loan', accountId: 'ba1', note: 'תומר פועלים', paidByFriend: true, friendName: 'אליעזר', reminderDaysBefore: 2, balanceOverride: 230526, extras: [{ name: 'שעון', amount: 3700, remainingPayments: 7 }] }] : []),
              ...(!ids.includes('l18') ? [{ id: 'l18', name: 'אליעזר — בינלאומי', totalAmount: 200400, monthlyPayment: 13901, chargeDay: 1, durationMonths: 16, interestRate: 6.0, interestType: 'prime+0.5', startDate: '2026-01-16', owner: 'תומר', type: 'loan', accountId: 'ba2', note: 'תומר בינלאומי', paidByFriend: true, friendName: 'אליעזר', reminderDaysBefore: 2, balanceOverride: 188251 }] : []),
              ...(!ids.includes('l15') ? [{ id: 'l15', name: 'יוסף — טלפון', totalAmount: 1498.8, monthlyPayment: 62.45, chargeDay: 15, durationMonths: 24, interestRate: 0, interestType: 'fixed', startDate: '2025-08-15', owner: 'תומר', type: 'loan', currency: 'USD', accountId: 'ba12', note: 'Chase Business' }] : []),
              ...(!ids.includes('l16') ? [{ id: 'l16', name: 'יוסף — קייס',  totalAmount: 48.96,  monthlyPayment: 4.08,  chargeDay: 15, durationMonths: 12, interestRate: 0, interestType: 'fixed', startDate: '2025-08-15', owner: 'תומר', type: 'loan', currency: 'USD', accountId: 'ba12', note: 'Chase Business' }] : []),
            ]
            return [...base, ...toAdd]
              .map(l => loanUpdates[l.id] ? { ...l, ...loanUpdates[l.id] } : l)
          })(),
          confirmedEvents: (() => {
            const cleaned = (state.confirmedEvents || []).map(e =>
              e.delta !== undefined ? e : { ...e, accountId: null, delta: 0, isUSD: false }
            )
            // v25: remove ALL r5 (שליו ריבית) confirmations
            // v33: remove any CC confirmations (test artifacts from chargeDay=26)
            const CC_IDS = ['e_cc1', 'e_cc2', 'e_cc3']
            return cleaned.filter(e => e.id !== 'r5' && !CC_IDS.includes(e.id))
          })(),
        }
      },
    }
  )
)

// Patch a cloud-loaded state to add any items introduced in migrations.
// Called in main.jsx after loadState(), because useStore.setState() bypasses migrate().
export function patchCloudState(state) {
  if (!state) return state
  let s = { ...state }

  // r7: ליאת — החזר חוב (v40)
  const rental = s.rentalIncome || []
  if (!rental.some(r => r.id === 'r7')) {
    s.rentalIncome = [...rental, { id: 'r7', name: 'ליאת — החזר חוב', amount: 1000, chargeDay: 10, debtId: 'd2', note: 'מקזז מחוב ליאת' }]
  }

  // inv12: קופת גמל אביגיל (v41)
  const invs = s.investments || []
  if (!invs.some(i => i.id === 'inv12')) {
    s.investments = [...invs, { id: 'inv12', name: 'קופת גמל אביגיל', value: 0, type: 'savings', owner: 'יעל' }]
  }

  // הסרת הלוואות דיסקונט — ושמירת ה-IDs ב-deletedIds כדי שלא יחזרו דרך rescue
  {
    const BLOCKED_LOAN_IDS = ['l10', 'l11', 'l13', 'l1775055941589']
    const BLOCKED_LOAN_NAMES = ['דיסקונט תומר', 'דיסקונט יעל']
    const isBlocked = l => BLOCKED_LOAN_IDS.includes(l.id) || BLOCKED_LOAN_NAMES.includes((l.name || '').trim())
    if (s.loans) {
      const dynIds = s.loans.filter(isBlocked).map(l => l.id).filter(Boolean)
      s.loans = s.loans.filter(l => !isBlocked(l))
      const prev = s.deletedIds?.loans || []
      s.deletedIds = { ...(s.deletedIds || {}), loans: [...new Set([...prev, ...BLOCKED_LOAN_IDS, ...dynIds])] }
    } else {
      const prev = s.deletedIds?.loans || []
      s.deletedIds = { ...(s.deletedIds || {}), loans: [...new Set([...prev, ...BLOCKED_LOAN_IDS])] }
    }
  }

  // הסרת d6 — "אמא הלוואה + משכנתא מרץ" — שנמחק לצמיתות
  {
    const BLOCKED_DEBT_IDS = ['d6']
    const isBlockedDebt = d => BLOCKED_DEBT_IDS.includes(d.id)
    if (s.debts) {
      s.debts = s.debts.filter(d => !isBlockedDebt(d))
    }
    const prevDebts = s.deletedIds?.debts || []
    s.deletedIds = { ...(s.deletedIds || {}), debts: [...new Set([...prevDebts, ...BLOCKED_DEBT_IDS])] }
  }

  // force usdAmount for USD expenses that may have 0 in cloud
  if (s.expenses) {
    s.expenses = s.expenses.map(e => {
      if (e.id === 'e7') return { ...e, usdAmount: 3300 }
      if (e.id === 'e8') return { ...e, usdAmount: 1250, usdGross: undefined, usdDeductions: '-$425 -$67' }
      return e
    })
  }

  if (!s.reminders) s.reminders = []
  if (!s.dismissedEvents) s.dismissedEvents = []

  // תמיד מאפסים ratesLastFetched כדי לאלץ שליפת שערים חיים בטעינה
  s.ratesLastFetched = null

  return s
}

export default useStore
