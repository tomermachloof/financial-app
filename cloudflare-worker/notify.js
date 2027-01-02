/**
 * Cloudflare Worker — Daily financial push notification
 * Runs every morning (cron: "0 4 * * *" + "0 5 * * *" — dispatches only at Israel 07:00)
 *
 * Secrets to set via `wrangler secret put`:
 *   VAPID_PRIVATE_KEY, VAPID_PUBLIC_KEY, VAPID_SUBJECT
 *   SUPABASE_URL, SUPABASE_ANON_KEY
 */

import { buildPushPayload } from '@block65/webcrypto-web-push'

const APP_URL = 'https://tomermachloof.github.io/financial-app/'

// ── הגנה על /analyze ──
// מקורות מותרים: האתר עצמו + פיתוח מקומי. אפשר להוסיף עוד דרך משתנה הסביבה ALLOWED_ORIGINS (מופרד בפסיקים).
const ANALYZE_ALLOWED_ORIGINS = ['https://tomermachloof.github.io']
const MAX_ANALYZE_BYTES = 20 * 1024 * 1024   // base64 של קובץ עד ~14MB
function isAllowedOrigin(origin, env) {
  if (!origin) return true   // לא דפדפן (כלי/סקריפט) — אין Origin; ראה הערה ב-/analyze
  if (ANALYZE_ALLOWED_ORIGINS.includes(origin)) return true
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true
  const extra = String((env && env.ALLOWED_ORIGINS) || '').split(',').map(x => x.trim()).filter(Boolean)
  return extra.includes(origin)
}

// Check whether the current UTC time corresponds to 07:00 in Asia/Jerusalem
function isIsraelSevenAM() {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem',
    hour: '2-digit',
    hour12: false,
  }).format(new Date())
  return Number(hour) === 7
}

export default {
  async scheduled(event, env, ctx) {
    if (!isIsraelSevenAM()) {
      console.log('Not 07:00 Israel — skipping')
      return
    }
    ctx.waitUntil(sendDailyNotification(env))
  },

  async fetch(request, env) {
    const url = new URL(request.url)
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    }
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors })

    // ── חישוב מרחק מהבית ──
    if (url.pathname === '/distance') {
      const dest = url.searchParams.get('destination')
      const home = url.searchParams.get('home')
      if (!dest) return new Response(JSON.stringify({ error: 'missing destination' }), { status: 400, headers: { ...cors, 'Content-Type': 'application/json' } })
      if (!home) return new Response(JSON.stringify({ error: 'missing home' }), { status: 400, headers: { ...cors, 'Content-Type': 'application/json' } })
      try {
        const result = await calcDistance(dest, home, env)
        return new Response(JSON.stringify(result), { headers: { ...cors, 'Content-Type': 'application/json' } })
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { ...cors, 'Content-Type': 'application/json' } })
      }
    }

    // ── ניתוח חוזה / מסמך עם Claude ──
    // כל קריאה כאן עולה כסף (Anthropic), והכתובת חשופה בקוד הציבורי של האתר — לכן מגבילים:
    //  1. מקור (Origin): דפדפן מאתר אחר (שאינו האפליקציה / localhost) נחסם. בקשות שאינן מדפדפן (ללא Origin)
    //     אי אפשר לחסום בלי סוד — לכן זו הפחתת סיכון ולא חסימה מלאה; הגנה מלאה = הגבלת קצב ב-Cloudflare + תקרת הוצאה.
    //  2. גודל: קובץ ענק נדחה.
    //  3. הגבלת קצב: אם הוגדר binding בשם ANALYZE_LIMITER (ראה wrangler.toml) — נאכף לפי כתובת IP.
    if (url.pathname === '/analyze' && request.method === 'POST') {
      const origin = request.headers.get('Origin')
      if (!isAllowedOrigin(origin, env)) {
        return new Response(JSON.stringify({ error: 'forbidden origin' }), { status: 403, headers: { ...cors, 'Content-Type': 'application/json' } })
      }
      const analyzeCors = origin ? { ...cors, 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : cors
      const declaredLen = Number(request.headers.get('content-length') || 0)
      if (declaredLen > MAX_ANALYZE_BYTES) {
        return new Response(JSON.stringify({ error: 'הקובץ גדול מדי לניתוח' }), { status: 413, headers: { ...analyzeCors, 'Content-Type': 'application/json' } })
      }
      if (env.ANALYZE_LIMITER) {
        try {
          const { success } = await env.ANALYZE_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' })
          if (!success) return new Response(JSON.stringify({ error: 'יותר מדי בקשות — נסה שוב בעוד דקה' }), { status: 429, headers: { ...analyzeCors, 'Content-Type': 'application/json' } })
        } catch {}
      }
      try {
        const body = await request.json()
        const result = await analyzeDocument(body, env)
        return new Response(JSON.stringify(result), { headers: { ...analyzeCors, 'Content-Type': 'application/json' } })
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { ...analyzeCors, 'Content-Type': 'application/json' } })
      }
    }

    // ── התראה ידנית (מ-GitHub Actions או כל מקור חיצוני) ──
    if (url.pathname === '/alert' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization') || ''
      const token = authHeader.replace(/^Bearer\s+/i, '').trim()
      if (!env.WORKER_SECRET || token !== env.WORKER_SECRET) {
        return new Response('unauthorized', { status: 401, headers: cors })
      }
      try {
        const { title = '⚠️ התראת מערכת', message } = await request.json()
        if (!message) return new Response('missing message', { status: 400, headers: cors })
        await sendAlertNotification(env, title, message)
        return new Response('ok', { status: 200, headers: cors })
      } catch (err) {
        return new Response('error: ' + (err && err.message || String(err)), { status: 500, headers: cors })
      }
    }

    // ── בדיקת מייל בלבד ──
    if (url.pathname === '/test-email') {
      try {
        await sendEmailFallback(env, '🧪 בדיקת מייל', 'אם הגעת לכאן — המייל עובד.')
        return new Response('email sent', { status: 200, headers: cors })
      } catch (err) {
        return new Response('email error: ' + (err && err.message || String(err)), { status: 500, headers: cors })
      }
    }

    // ── התראת מחיקה ──
    if (url.pathname === '/notify-delete' && request.method === 'POST') {
      try {
        const { type, name, id } = await request.json()
        const label = type || 'פריט'
        const itemName = name || id || '?'
        await sendEmailFallback(
          env,
          `⚠️ נמחק: ${label}`,
          `הפריט "${itemName}" (${label}) נמחק מהאפליקציה.\n\nמזהה: ${id || '?'}\nזמן: ${new Date().toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' })}`
        )
        return new Response('ok', { status: 200, headers: cors })
      } catch (err) {
        return new Response('error: ' + (err && err.message || String(err)), { status: 500, headers: cors })
      }
    }

    // ── בדיקת התראות (ידני) ──
    if (url.pathname === '/test') {
      try {
        await sendDailyNotification(env)
        return new Response('sent', { status: 200, headers: cors })
      } catch (err) {
        console.error('notify failed:', err && err.stack || err)
        return new Response('error: ' + (err && err.message || String(err)), { status: 500, headers: cors })
      }
    }

    // ── סטטוס התראות — בדיקה אם ההתראה של היום נשלחה ──
    if (url.pathname === '/status') {
      try {
        const logRes = await fetchSupabase(env, 'app_state?id=eq.notification_log&select=state')
        const log = logRes.ok && logRes.data.length > 0 ? logRes.data[0].state : null
        return new Response(JSON.stringify(log), { headers: { ...cors, 'Content-Type': 'application/json' } })
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { ...cors, 'Content-Type': 'application/json' } })
      }
    }

    return new Response('ok', { status: 200, headers: cors })
  },
}

// Strip rollover / monthly suffixes — matches src/pages/Dashboard.jsx cleanId
const cleanId = (s) => String(s || '').replace(/_ro$/, '').replace(/_m\d+$/, '')

// The Dashboard creates dates with `new Date(year, month, day)` in the browser's
// local Israel timezone, then calls `toISOString().split('T')[0]`. Midnight Israel
// = 21:00–22:00 UTC of the previous day, so every stored dateStr is **one calendar
// day earlier** than the intended day. All confirmedEvents records use this format,
// so the worker must replicate it exactly in order to match.
function dashDateStr(year, monthZeroIdx, day) {
  const d = new Date(Date.UTC(year, monthZeroIdx, day - 1))
  return d.toISOString().split('T')[0]
}

// Format amount as a display string
function fmtAmount(amount, currency) {
  const abs = Math.round(Math.abs(amount || 0))
  return currency === 'USD' ? `$${abs}` : `₪${abs.toLocaleString('he')}`
}

// Build a readable line for an event
function labelFor(e) {
  const amtStr = fmtAmount(e.amount, e.currency)
  if (e.type === 'loan')    return `💳 ${e.name} — ${amtStr}`
  if (e.type === 'expense') return `💸 ${e.name} — ${amtStr}`
  if (e.type === 'rental')  return `💰 ${e.name} — ${amtStr}`
  if (e.type === 'future') {
    const isPayment = (e.amount || 0) < 0
    return `${isPayment ? '💸' : '💰'} ${e.name} — ${amtStr}`
  }
  return `• ${e.name} — ${amtStr}`
}

// Mirror of src/utils/calculations.js → getUpcomingEvents (lookback only, today inclusive).
// Walks month by month from (today - daysBack) up to today, generating one event per
// recurring item per month (respecting loan startDate/durationMonths), plus one-time
// pending futureIncome items. Reminders are NOT included here — they are handled separately.
function getEvents(loans, expenses, rentalIncome, futureIncome, todayStr, daysBack, realTodayStr) {
  const today     = new Date((realTodayStr || todayStr) + 'T00:00:00')
  const startFrom = new Date(today);      startFrom.setDate(startFrom.getDate() - daysBack)
  const limit     = new Date(today)       // today-inclusive, no forward lookup

  const events       = []
  const currentYear  = startFrom.getFullYear()
  const currentMonth = startFrom.getMonth() + 1  // 1-based

  const addRecurring = (items, isIncome) => {
    for (const item of items) {
      const chargeDay = item.chargeDay
      if (!chargeDay) continue
      const isLoan = item.monthlyPayment !== undefined
      const isUSD  = item.currency === 'USD'

      // Loan activity window — first payment + last payment
      let loanStartDate = null
      let loanEndDate   = null
      if (!isIncome && isLoan && item.startDate) {
        const start    = new Date(item.startDate)
        const firstPay = new Date(start.getFullYear(), start.getMonth() + 1, chargeDay)
        if ((firstPay - start) / 86400000 < 15) firstPay.setMonth(firstPay.getMonth() + 1)
        loanStartDate = firstPay
        if (item.durationMonths) {
          loanEndDate = new Date(firstPay.getFullYear(), firstPay.getMonth() + item.durationMonths - 1, chargeDay)
        }
      }

      let year  = currentYear
      let month = currentMonth - 1  // 0-based for Date constructor
      let iteration = 0
      while (iteration < 24) {
        const d = new Date(year, month, chargeDay)
        if (d > limit) break
        if (loanEndDate && d > loanEndDate) break
        if (loanStartDate && d < loanStartDate) {
          month++; if (month > 11) { month = 0; year++ }
          iteration++; continue
        }
        if (d >= startFrom) {
          const suffix = iteration === 0 ? '' : `_m${iteration}`
          const mKey   = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`

          // Base amount
          let amount = isLoan ? (item.monthlyPayment || 0) : (item.amount || 0)

          // paymentSchedule overrides everything (loan amortization table)
          const scheduled = (item.paymentSchedule || []).find(p => p.date && p.date.startsWith(mKey))
          if (scheduled) {
            amount = scheduled.amount
          } else if (item.monthlyAmounts && item.monthlyAmounts[mKey] != null) {
            amount = item.monthlyAmounts[mKey]
          }

          events.push({
            id:       item.id + suffix,
            name:     item.name,
            amount,
            currency: isUSD ? 'USD' : 'ILS',
            dateStr:  dashDateStr(d.getFullYear(), d.getMonth(), d.getDate()),
            type:     isIncome ? 'rental' : (isLoan ? 'loan' : 'expense'),
          })
        }
        month++
        if (month > 11) { month = 0; year++ }
        iteration++
      }
    }
  }

  addRecurring(loans,        false)
  addRecurring(expenses,     false)
  addRecurring(rentalIncome, true)

  // One-time future income / payments.
  // expectedDate is a "YYYY-MM-DD" string the user picked. The Dashboard reparses
  // it through `new Date(...); setHours(0,0,0,0); toISOString().split('T')[0]`,
  // which shifts it back by one day (same Israel TZ bug). Replicate that here.
  for (const f of futureIncome) {
    if (!f.expectedDate) continue
    if (f.status && f.status !== 'pending') continue
    const [fy, fm, fd] = f.expectedDate.split('-').map(Number)
    if (!fy || !fm || !fd) continue
    const realDate = new Date(fy, fm - 1, fd)
    if (realDate < startFrom || realDate > limit) continue
    events.push({
      id:       f.id,
      name:     f.name,
      amount:   f.amount || 0,
      currency: f.currency || 'ILS',
      dateStr:  dashDateStr(fy, fm - 1, fd),
      type:     'future',
    })
  }

  return events
}

async function sendDailyNotification(env) {
  // ── 1. Read push subscriptions (multi-device, with legacy fallback) ──
  let subscriptions = []

  // New storage — an array under id='push_subscriptions'
  const multiRes = await fetchSupabase(env, 'app_state?id=eq.push_subscriptions&select=state')
  if (multiRes.ok && multiRes.data.length > 0 && Array.isArray(multiRes.data[0].state)) {
    const all = multiRes.data[0].state.filter(Boolean)
    // מגבלת Cloudflare: מקסימום 50 subrequests. אם יש יותר subscriptions — כולן ישנות/פגות, דלג ישר למייל.
    subscriptions = all.length <= 10 ? all : []
    if (all.length > 10) {
      console.log(`Skipping ${all.length} stale subscriptions — using email`)
      // נקה את הרשימה הישנה מהבסיס
      await upsertSupabase(env, 'push_subscriptions', [])
    }
  }

  // Legacy storage — a single subscription under id='push_subscription'
  if (subscriptions.length === 0) {
    const legacyRes = await fetchSupabase(env, 'app_state?id=eq.push_subscription&select=state')
    if (legacyRes.ok && legacyRes.data.length > 0 && legacyRes.data[0].state) {
      subscriptions = [legacyRes.data[0].state]
    }
  }

  // ── 2. Read app state ────────────────────────────────────────
  const stateRes = await fetchSupabase(env, 'app_state?id=eq.main&select=state_v2')
  if (!stateRes.ok || stateRes.data.length === 0) {
    console.log('No app state found — skipping')
    return
  }
  const state = stateRes.data[0].state_v2

  // ── 3. Set up Israel-local "today" ───────────────────────────
  const now = new Date()
  const ilParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).reduce((acc, p) => { acc[p.type] = p.value; return acc }, {})
  // Real Israel calendar date (used for Hebrew title and reminder matching).
  const realTodayStr = `${ilParts.year}-${ilParts.month}-${ilParts.day}`
  // Dashboard-format date (used to match confirmedEvents and rolled-over logic).
  const todayStr = dashDateStr(Number(ilParts.year), Number(ilParts.month) - 1, Number(ilParts.day))

  // ── 4. Pull everything we need ───────────────────────────────
  const {
    reminders       = [],
    loans           = [],
    expenses        = [],
    rentalIncome    = [],
    futureIncome    = [],
    confirmedEvents = [],
    dismissedEvents = [],
  } = state

  const isConfirmed = (id, dateStr) =>
    confirmedEvents.some(e => cleanId(e.id) === cleanId(id) && e.date === dateStr)
  const isDismissed = (id, dateStr) =>
    dismissedEvents.some(e => cleanId(e.id) === cleanId(id) && e.date === dateStr)

  // ── 5. Mirror the Dashboard logic exactly ───────────────────
  // Generate every event in the 31-day lookback window using the same
  // month-by-month walk calculations.js uses, then split into:
  //   - today's events (detailed list)
  //   - past events still waiting for confirmation (just a count)
  const allEvents = getEvents(loans, expenses, rentalIncome, futureIncome, todayStr, 31, realTodayStr)

  const todayItems   = []
  let   overdueCount = 0

  for (const e of allEvents) {
    if (isConfirmed(e.id, e.dateStr) || isDismissed(e.id, e.dateStr)) continue
    if (e.dateStr === todayStr) {
      todayItems.push({ label: labelFor(e) })
    } else if (e.dateStr < todayStr) {
      overdueCount++
    }
  }

  // Reminders appear on the Dashboard only on their exact day — they do not
  // roll over, so we only add them to today's list. Reminders are matched
  // against the REAL Israel calendar date (user picked these days directly).
  const realThisMonthKey = realTodayStr.slice(0, 7)
  const realTodayDayOfMo = Number(ilParts.day)

  for (const r of reminders) {
    if (r.type === 'monthly') {
      if (Number(r.day) !== realTodayDayOfMo) continue
      if ((r.doneMonths || []).includes(realThisMonthKey)) continue
    } else {
      if (r.date !== realTodayStr) continue
      if (r.done) continue
    }
    todayItems.push({ label: `🔔 ${r.text}` })
  }

  // ── 6. Build notification text ───────────────────────────────
  // Always send, even when there is nothing. Top = today, bottom = overdue count.

  const hebDate = new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem',
    day: 'numeric',
    month: 'long',
  }).format(now)

  let title
  if (todayItems.length === 0) {
    title = `📅 ${hebDate} — אין אירועים היום`
  } else {
    title = `📅 ${hebDate} — ${todayItems.length} אירוע${todayItems.length > 1 ? 'ים' : ''} היום`
  }

  const maxTodayLines = 6
  const todayLines = todayItems.length === 0
    ? ['אין אירועים להיום']
    : todayItems.slice(0, maxTodayLines).map(i => `• ${i.label}`)
  if (todayItems.length > maxTodayLines) {
    todayLines.push(`• ועוד ${todayItems.length - maxTodayLines}...`)
  }

  const overdueLine = overdueCount === 0
    ? '✓ אין אירועים מהעבר שממתינים לאישור'
    : `⚠️ ${overdueCount} אירוע${overdueCount > 1 ? 'ים' : ''} מימים קודמים ממתינ${overdueCount > 1 ? 'ים' : ''} לאישור`

  const body = todayLines.join('\n') + '\n\n' + overdueLine

  // ── 7. Send push to every registered device (with retry) ────
  if (subscriptions.length === 0) {
    console.log('No push subscriptions — sending email directly')
    await sendEmailFallback(env, title, body)
    await upsertSupabase(env, 'notification_log', {
      date: realTodayStr, sent: 0, dead: 0, errors: 0, errorDetails: 'no subscriptions — email sent',
      todayEvents: todayItems.length, overdueEvents: overdueCount,
    })
    return
  }

  const vapid = {
    subject:    env.VAPID_SUBJECT,
    publicKey:  env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  }

  const message = {
    data: JSON.stringify({ title, body, url: APP_URL + 'calendar' }),
    options: { ttl: 60 * 60 * 4 }, // 4h TTL
  }

  const MAX_RETRIES = 3
  const keep = []
  let sent = 0
  let dead = 0
  const errors = []

  for (const sub of subscriptions) {
    if (!sub || !sub.endpoint) continue
    let success = false
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const payload = await buildPushPayload(message, sub, vapid)
        const res = await fetch(sub.endpoint, payload)
        if (res.ok) {
          keep.push(sub)
          sent++
          success = true
          break
        } else if (res.status === 404 || res.status === 410) {
          // Subscription gone — drop it permanently
          dead++
          success = true // not an error, just expired
          break
        } else {
          const text = await res.text().catch(() => '')
          if (attempt === MAX_RETRIES) {
            keep.push(sub)
            errors.push(`${res.status}: ${text.slice(0, 120)}`)
          }
          // Wait before retry
          await new Promise(r => setTimeout(r, 1000 * attempt))
        }
      } catch (err) {
        if (attempt === MAX_RETRIES) {
          keep.push(sub)
          errors.push(err && err.message || String(err))
        }
        await new Promise(r => setTimeout(r, 1000 * attempt))
      }
    }
  }

  // Prune dead subscriptions from storage
  if (dead > 0) {
    await upsertSupabase(env, 'push_subscriptions', keep)
  }

  console.log(`Push dispatch: sent=${sent} dead=${dead} kept=${keep.length} errors=${errors.length}`)
  if (errors.length > 0) console.log('errors:', errors.join(' | '))

  // ── 8. Log result to Supabase ──────────────────────────────
  const logEntry = {
    date: realTodayStr,
    sent,
    dead,
    errors: errors.length,
    errorDetails: errors.length > 0 ? errors.join(' | ').slice(0, 500) : null,
    todayEvents: todayItems.length,
    overdueEvents: overdueCount,
  }
  await upsertSupabase(env, 'notification_log', logEntry)

  // ── 9. Fallback: send email if no push succeeded ──────────
  if (sent === 0 && env.RESEND_API_KEY) {
    console.log('No push succeeded — sending email fallback')
    await sendEmailFallback(env, title, body)
  }
}

// ── שליחת התראה ידנית לכל המכשירים ────────────────────────────
async function sendAlertNotification(env, title, body) {
  let subscriptions = []

  const multiRes = await fetchSupabase(env, 'app_state?id=eq.push_subscriptions&select=state')
  if (multiRes.ok && multiRes.data.length > 0 && Array.isArray(multiRes.data[0].state)) {
    const all = multiRes.data[0].state.filter(Boolean)
    subscriptions = all.length <= 10 ? all : []
  }

  if (subscriptions.length === 0) {
    await sendEmailFallback(env, title, body)
    return
  }

  const vapid = {
    subject:    env.VAPID_SUBJECT,
    publicKey:  env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  }
  const message = {
    data: JSON.stringify({ title, body, url: APP_URL }),
    options: { ttl: 60 * 60 * 24 },
  }

  for (const sub of subscriptions) {
    if (!sub?.endpoint) continue
    try {
      const payload = await buildPushPayload(message, sub, vapid)
      await fetch(sub.endpoint, payload)
    } catch (e) {
      console.warn('Alert push failed:', e.message)
    }
  }
}

// ── email fallback via Resend ─────────────────────────────────

async function sendEmailFallback(env, title, body) {
  const htmlBody = (body || '').split('\n').map(line => line ? `<p style="margin:4px 0">${line}</p>` : '<br>').join('')
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'onboarding@resend.dev',
      to: 'tomermachluf@gmail.com',
      subject: title || '(no title)',
      html: `<div dir="rtl" style="font-family:sans-serif;font-size:16px">${htmlBody}</div>`,
    }),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Resend ${res.status}: ${text}`)
  }
  console.log('Email sent successfully')
}

// ── helpers ───────────────────────────────────────────────────

async function fetchSupabase(env, path) {
  const url = `${env.SUPABASE_URL}/rest/v1/${path}`
  const res = await fetch(url, {
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
    },
  })
  const data = await res.json()
  return { ok: res.ok, data }
}

async function upsertSupabase(env, id, state) {
  const url = `${env.SUPABASE_URL}/rest/v1/app_state?on_conflict=id`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({ id, state, updated_at: new Date().toISOString() }),
  })
  return res.ok
}

// ── חישוב מרחק מהבית ──────────────────────────────────────────
const DISTANCE_THRESHOLD_KM = 20

async function calcDistance(destination, homeAddress, env) {
  const key = env.GOOGLE_MAPS_KEY
  if (!key) throw new Error('GOOGLE_MAPS_KEY not configured')

  const params = new URLSearchParams({
    origins: homeAddress,
    destinations: destination + ', ישראל',
    key,
    language: 'he',
  })
  const res = await fetch(
    `https://maps.googleapis.com/maps/api/distancematrix/json?${params}`
  )
  const data = await res.json()

  if (data.status !== 'OK') throw new Error('Google API error: ' + data.status)
  const el = data.rows?.[0]?.elements?.[0]
  if (!el || el.status !== 'OK') throw new Error('No route found: ' + (el?.status || 'unknown'))

  const distanceKm = Math.round(el.distance.value / 1000)
  return {
    distanceKm,
    distanceText: el.distance.text,
    isAboveThreshold: distanceKm > DISTANCE_THRESHOLD_KM,
  }
}

// ── ניתוח מסמך עם Claude API ──────────────────────────────────

const PROMPTS = {
  loan: `אתה מנתח לוח סילוקין / חוזה הלוואה. החזר JSON בלבד (ללא טקסט נוסף) עם השדות הבאים:
{
  "name": "שם ההלוואה או הבנק",
  "totalAmount": 0,
  "monthlyPayment": 0,
  "chargeDay": 0,
  "durationMonths": 0,
  "interestRate": 0,
  "interestType": "fixed או prime",
  "startDate": "YYYY-MM-DD",
  "balanceOverride": null,
  "paymentSchedule": [{ "date": "YYYY-MM-DD", "amount": 0 }]
}
אם שדה לא נמצא — החזר null. paymentSchedule הוא מערך של כל התשלומים מהלוח.`,

  film: `אתה מנתח חוזה עבודה של שחקן/ית בתחום הקולנוע / הטלוויזיה בישראל. החזר JSON בלבד (ללא טקסט נוסף, ללא הסברים).

חוק ברזל: החזר ערך לשדה רק אם הוא כתוב במפורש בחוזה. אם לא כתוב — החזר null. לעולם אל תנחש, אל תשלים מידע מהידע הכללי שלך ואל תעתיק ערכי דוגמה. null עדיף על ערך לא בטוח.

כללי ברירת המחדל (שח"ם) — המערכת כבר מכירה אותם, ולכן אל תחזיר אותם אלא אם החוזה קובע אחרת במפורש:
• יום צילום = 10 שעות עבודה. שעות נוספות: שעות 11–12 ב-125%, שעות 13–14 ב-150%, מהשעה ה-15 ב-200%.
• ערך שעה נוספת = תעריף יום הצילום ÷ מספר שעות היום.
• חזרה/מדידה: 15% מתעריף היום לכל בלוק של עד שעתיים; חזרה בודדת בפרויקט: 30%.

מבנה התשובה (כל השדות חובה; null כשלא כתוב בחוזה):
{
  "name": null,
  "amount": null,
  "photoDayRate": null,
  "baseShootHours": null,
  "overtimeHourlyRate": null,
  "overtimeTiers": null,
  "rehearsalPct12": null,
  "rehearsalPct3plus": null,
  "scheduledPayments": [],
  "plannedShootDates": [],
  "agentCommission": null,
  "addVat": null,
  "expectedDate": null,
  "notes": null,
  "citations": {}
}

הסבר השדות:
- name = שם הפרויקט / הסדרה / הסרט.
- amount = הסכום הכולל של החוזה בשקלים, רק אם החוזה קובע סכום כולל. אם החוזה קובע רק תעריף ליום — null.
- photoDayRate = תעריף ליום צילום אחד בשקלים (לפני מע"מ).
- baseShootHours = כמה שעות עבודה כלול בתעריף יום צילום אחד לפי החוזה (למשל "יום צילום של עד 12 שעות" → 12). מספר בלבד. אם החוזה לא מציין כמה שעות בתעריף היום — null (ואז חל ברירת המחדל: 10).
- overtimeHourlyRate = ערך שעה נוספת בשקלים, רק אם החוזה קובע סכום קבוע לשעה נוספת. אחרת null.
- overtimeTiers = מדרגות שעות נוספות — רק אם החוזה קובע מדרגות שונות מברירת המחדל של שח"ם (ביחס לשעות היום של החוזה). מערך של { "fromHour": מספר, "pct": מספר }. fromHour = מספר השעה ביום העבודה שממנה חל האחוז (השעה ה-13 = 13), pct = האחוז מערך שעה (125 = 125%). אם החוזה מנסח יחסית ("שעתיים ראשונות מעבר ל-12 שעות — 125%") המר למספרי שעות מוחלטים לפי baseShootHours. אם המדרגות זהות לשח"ם או לא מצוינות — null.
- rehearsalPct12 / rehearsalPct3plus = אחוזי חזרה/מדידה (15 / 30 בשח"ם) — רק אם החוזה קובע אחרת. אחרת null.
- scheduledPayments = לוח תשלומים (פעימות) אם מצוין בחוזה: [{ "amount": מספר, "dueDate": "YYYY-MM-DD או null" }]. אם לא מצוין — [].
- plannedShootDates = ימי צילום/עבודה מתוכננים אם מצוינים בחוזה: [{ "date": "YYYY-MM-DD", "startTime": "HH:MM או null", "endTime": "HH:MM או null", "location": "מיקום או null" }]. אם לא מצוינים — [].
- agentCommission = true רק אם החוזה מזכיר עמלת סוכן; addVat = true רק אם מוזכר שהתשלום בתוספת מע"מ. אחרת null.
- expectedDate = תאריך התשלום הצפוי (YYYY-MM-DD) אם מצוין. אחרת null.
- notes = תנאים מיוחדים חשובים שאינם נכללים בשדות האחרים (בקצרה). אחרת null.
- citations = אובייקט שבו לכל שדה שמילאת (שאינו null/ריק) יש מפתח בשם השדה וערך = ציטוט קצר מילה במילה מהחוזה (עד 25 מילים), ובמידת האפשר מספר הסעיף/העמוד. לשדה שלא מילאת — אל תכלול מפתח.`,

  theater: `אתה מנתח חוזה עבודה של שחקן/ית בתחום התיאטרון בישראל. החזר JSON בלבד (ללא טקסט נוסף, ללא הסברים).

חוק ברזל: החזר ערך לשדה רק אם הוא כתוב במפורש בחוזה. אם לא כתוב — החזר null. לעולם אל תנחש ואל תעתיק ערכי דוגמה.

{
  "name": null,
  "amount": null,
  "theaterShowPrice": null,
  "theaterMonthlyRehearsal": null,
  "theaterRehearsalTotal": null,
  "theaterPostRehearsal": null,
  "scheduledPayments": [],
  "plannedShootDates": [],
  "agentCommission": null,
  "addVat": null,
  "expectedDate": null,
  "notes": null,
  "citations": {}
}

הסבר השדות:
- name = שם ההפקה / ההצגה. amount = הסכום הכולל של החוזה אם מצוין.
- theaterShowPrice = מחיר להצגה בודדת.
- theaterMonthlyRehearsal = סכום חודשי לתקופת חזרות (לפני עלייה).
- theaterRehearsalTotal = סכום כולל לכל תקופת החזרות (אם מוזכר).
- theaterPostRehearsal = מחיר חזרה בודדת (אחרי עלייה).
- scheduledPayments = לוח תשלומים אם מצוין: [{ "amount": מספר, "dueDate": "YYYY-MM-DD או null" }]. אם לא — [].
- plannedShootDates = ימי עבודה/חזרות מתוכננים אם מצוינים: [{ "date": "YYYY-MM-DD", "startTime": "HH:MM או null", "endTime": "HH:MM או null", "location": "מיקום או null" }]. אם לא — [].
- agentCommission = true רק אם מוזכרת עמלת סוכן; addVat = true רק אם מוזכר מע"מ. אחרת null.
- expectedDate = תאריך תשלום צפוי (YYYY-MM-DD) אם מצוין. notes = תנאים מיוחדים חשובים (בקצרה).
- citations = לכל שדה שמילאת — ציטוט קצר מילה במילה מהחוזה (עד 25 מילים) + סעיף/עמוד אם ידוע; מפתח = שם השדה. לשדה שלא מילאת — אל תכלול מפתח.`,

  commercial: `אתה מנתח חוזה עבודה מסחרי / קמפיין של שחקן/ית בישראל. החזר JSON בלבד (ללא טקסט נוסף, ללא הסברים).

חוק ברזל: החזר ערך לשדה רק אם הוא כתוב במפורש בחוזה. אם לא כתוב — החזר null. לעולם אל תנחש ואל תעתיק ערכי דוגמה.

{
  "name": null,
  "amount": null,
  "commercialClient": null,
  "commercialPlatformList": [],
  "commercialShootDaysContract": null,
  "scheduledPayments": [],
  "plannedShootDates": [],
  "agentCommission": null,
  "addVat": null,
  "expectedDate": null,
  "notes": null,
  "citations": {}
}

הסבר השדות:
- name = שם הפרויקט / הקמפיין. amount = הסכום הכולל של החוזה בשקלים אם מצוין.
- commercialClient = שם החברה או המותג.
- commercialPlatformList = הפלטפורמות שבהן יפורסם התוכן. השתמש אך ורק בתוויות הבאות בדיוק: "אינסטגרם", "טיקטוק", "יוטיוב", "פייסבוק", "טלוויזיה", "רדיו", "שילוט חוצות", "אתר אינטרנט", "הגעה לאירוע", "אחר". אם לא מצוין — [].
- commercialShootDaysContract = כמות ימי צילום שנקבעו בחוזה (מספר).
- scheduledPayments = לוח תשלומים אם מצוין: [{ "amount": מספר, "dueDate": "YYYY-MM-DD או null" }]. אם לא — [].
- plannedShootDates = ימי צילום/עבודה מתוכננים אם מצוינים: [{ "date": "YYYY-MM-DD", "startTime": "HH:MM או null", "endTime": "HH:MM או null", "location": "מיקום או null" }]. אם לא — [].
- agentCommission = true רק אם מוזכרת עמלת סוכן; addVat = true רק אם מוזכר מע"מ. אחרת null.
- expectedDate = תאריך תשלום צפוי (YYYY-MM-DD) אם מצוין. notes = תנאים מיוחדים חשובים (למשל תקופת שימוש, בלעדיות) בקצרה.
- citations = לכל שדה שמילאת — ציטוט קצר מילה במילה מהחוזה (עד 25 מילים) + סעיף/עמוד אם ידוע; מפתח = שם השדה. לשדה שלא מילאת — אל תכלול מפתח.`,

  dubbing: `אתה מנתח חוזה עבודה של שחקן/ית בתחום הדיבוב בישראל. החזר JSON בלבד (ללא טקסט נוסף, ללא הסברים).

חוק ברזל: החזר ערך לשדה רק אם הוא כתוב במפורש בחוזה. אם לא כתוב — החזר null. לעולם אל תנחש ואל תעתיק ערכי דוגמה.

ברירות המחדל של המערכת (שח"ם) — אל תחזיר אותן אלא אם החוזה קובע אחרת במפורש: מייג'ור 300 לשעה ראשונה ו-150 לכל חצי שעה נוספת; עצמאי 200 ו-100; טלוויזיה 150 ו-75; תוספת שיר סולו/דואט 150; טריילר 200 (סכום קבוע); סרט 166 לשעה.

{
  "name": null,
  "amount": null,
  "dubbingProductionType": null,
  "dubbingFirstHourRate": null,
  "dubbingHalfHourRate": null,
  "dubbingSongBonus": null,
  "dubbingTrailerFee": null,
  "dubbingFilmHourRate": null,
  "scheduledPayments": [],
  "expectedDate": null,
  "notes": null,
  "citations": {}
}

הסבר השדות:
- name = שם הפרויקט / הסרט / הסדרה. amount = הסכום הכולל של החוזה אם מצוין.
- dubbingProductionType = "major" (הפקת מייג'ור), "independent" (הפקה עצמאית) או "tv" (טלוויזיה) — רק אם החוזה מציין את סוג ההפקה או תעריפים שמתאימים בבירור לאחד מהם. אחרת null.
- dubbingFirstHourRate = תעריף השעה הראשונה בשקלים. dubbingHalfHourRate = תעריף לכל חצי שעה נוספת. dubbingSongBonus = תוספת לשיר סולו/דואט. dubbingTrailerFee = סכום קבוע לטריילר. dubbingFilmHourRate = תעריף לשעה להקלטת סרט. כולם רק אם כתובים בחוזה.
- scheduledPayments = לוח תשלומים אם מצוין: [{ "amount": מספר, "dueDate": "YYYY-MM-DD או null" }]. אם לא — [].
- expectedDate = תאריך תשלום צפוי (YYYY-MM-DD) אם מצוין. notes = תנאים מיוחדים חשובים בקצרה.
- citations = לכל שדה שמילאת — ציטוט קצר מילה במילה מהחוזה (עד 25 מילים) + סעיף/עמוד אם ידוע; מפתח = שם השדה. לשדה שלא מילאת — אל תכלול מפתח.`,

  lecture: `אתה מנתח חוזה / הסכם להרצאות, הדרכות או הופעות של שחקן/ית או מרצה בישראל. החזר JSON בלבד (ללא טקסט נוסף, ללא הסברים).

חוק ברזל: החזר ערך לשדה רק אם הוא כתוב במפורש בחוזה. אם לא כתוב — החזר null. לעולם אל תנחש ואל תעתיק ערכי דוגמה.

{
  "name": null,
  "amount": null,
  "lectureClient": null,
  "lectureEventType": null,
  "lectureCountContract": null,
  "lectureEventDates": [],
  "lectureEventTimes": [],
  "lectureEventLocations": [],
  "lectureFeePerEvent": null,
  "scheduledPayments": [],
  "expectedDate": null,
  "notes": null,
  "citations": {}
}

הסבר השדות:
- name = שם ההתקשרות / הפעילות. amount = הסכום הכולל של כל ההתקשרות אם מצוין.
- lectureClient = הגוף המזמין (חברה / עמותה / בית ספר).
- lectureEventType = אחד מהערכים בדיוק: "הרצאה", "הרצאת בית ספר", "הדרכה", "הרצאת ערב", "סטאנד אפ", "כנס", "סדנה", "אחר". אם לא ברור — null.
- lectureCountContract = מספר האירועים שנקבעו בחוזה (מספר).
- lectureEventDates = תאריכי האירועים (YYYY-MM-DD) אם מצוינים; lectureEventTimes = שעות (HH:MM) לפי אותו סדר; lectureEventLocations = מקומות לפי אותו סדר. אם לא מצוינים — [].
- lectureFeePerEvent = תשלום לאירוע בודד בשקלים אם מצוין.
- scheduledPayments = לוח תשלומים אם מצוין: [{ "amount": מספר, "dueDate": "YYYY-MM-DD או null" }]. אם לא — [].
- expectedDate = תאריך תשלום צפוי (YYYY-MM-DD) אם מצוין. notes = תנאים מיוחדים חשובים בקצרה.
- citations = לכל שדה שמילאת — ציטוט קצר מילה במילה מהחוזה (עד 25 מילים) + סעיף/עמוד אם ידוע; מפתח = שם השדה. לשדה שלא מילאת — אל תכלול מפתח.`,

  other: `אתה מנתח חוזה / הסכם / הצעת מחיר כללי להכנסה. החזר JSON בלבד (ללא טקסט נוסף, ללא הסברים).

חוק ברזל: החזר ערך לשדה רק אם הוא כתוב במפורש במסמך. אם לא כתוב — החזר null. לעולם אל תנחש ואל תעתיק ערכי דוגמה.

{
  "name": null,
  "amount": null,
  "scheduledPayments": [],
  "expectedDate": null,
  "notes": null,
  "citations": {}
}

הסבר השדות:
- name = שם ההתקשרות / העבודה. amount = הסכום הכולל בשקלים אם מצוין.
- scheduledPayments = לוח תשלומים אם מצוין: [{ "amount": מספר, "dueDate": "YYYY-MM-DD או null" }]. אם לא — [].
- expectedDate = תאריך תשלום צפוי (YYYY-MM-DD) אם מצוין. notes = תנאים מיוחדים חשובים בקצרה.
- citations = לכל שדה שמילאת — ציטוט קצר מילה במילה מהמסמך (עד 25 מילים) + סעיף/עמוד אם ידוע; מפתח = שם השדה. לשדה שלא מילאת — אל תכלול מפתח.`,

  workdays: `אתה מנתח מסמך לוח צילומים / לוז הפקה / רשימת ימי עבודה. החזר JSON בלבד (ללא טקסט נוסף) עם השדה הבא:
{
  "workDays": [{ "date": "YYYY-MM-DD", "startTime": "HH:MM או null", "endTime": "HH:MM או null", "location": "מיקום או null", "type": "סוג היום (צילום/חזרה/הצגה/הקלטה) או null" }]
}
הסבר:
- workDays = מערך כל ימי העבודה/הצילום שמופיעים במסמך. לכל יום: תאריך (date), שעת התחלה (startTime), שעת סיום (endTime), מיקום (location) וסוג (type).
- החזר את כל הימים שמצאת. אם לא נמצאו ימים — החזר מערך ריק [].`,
}

// שני שדות משותפים לכל סוגי החוזים (מתווספים לפרומפט של כל סוג): תאריך חתימת החוזה ותנאי התשלום.
const CONTRACT_EXTRA_TYPES = ['film', 'theater', 'commercial', 'dubbing', 'lecture', 'other']
const CONTRACT_EXTRA_PROMPT = `

שדות נוספים — הוסף אותם לאותו אובייקט JSON שאתה מחזיר, לצד כל השדות שלעיל. אם אינם כתובים במפורש בחוזה — null (אל תנחש):
- contractSignedDate = תאריך החוזה (לא תאריך תחילת העבודה/הצילומים/התשלום), בפורמט YYYY-MM-DD. תאריך כתיבה/עריכה/חתימה שכתוב בגוף ההסכם נחשב — למשל "שנערך ביום 01 בחודש ספטמבר לשנת 2026" → 2026-09-01, "נחתם ב-15 בדצמבר 2026" → 2026-12-15, או תאריך ליד החתימות. המר שמות חודשים בעברית למספר. אל תשתמש בחותמות או בכותרות של אישור תבנית/נוסח (למשל "נבדק על ידי שח"ם ואושר ביום 9.3.2025" בראש העמודים) — אלה אינן תאריך החוזה. אם אין תאריך מפורש של עריכה/חתימה, או שכתוב רק חודש/שנה בלי יום — null.
- notes (הנחיה זו עדיפה על כל הנחיה קודמת בנוגע ל-notes): רשימה קצרה בעברית, מופרדת בנקודה-פסיק, של כל תנאי בחוזה שנוגע לכסף או לשעות עבודה ואינו כלול בשדות האחרים. בדוק ידנית אחד-אחד והכלל כל אחד שכתוב בחוזה: (1) חזרות ומדידות — האם בתשלום או ללא תשלום (למשל "חזרה ראשונה ומדידות ללא תשלום"), ומה התעריף לחזרות נוספות; (2) שעות נסיעה — האם נחשבות כחלק מיום העבודה; (3) ימים שבהם אורך יום העבודה שונה (למשל יום שישי 10 שעות) או מוגבל; (4) הפניה להסכם קיבוצי (כגון שח"ם) לשעות נוספות או לפרטים שלא נקבעו; (5) מינימום ימי צילום/עבודה מובטחים ותשלום גם בביטול; תקופת הצילומים/העבודה; (6) תשלומים נוספים (סטילס, פוסט-פרודקשן, קידום, תוספות) עם סכומים; (7) עמלת סוכנות — אם נזכרת, האם נקבע אחוז, ואם השדה ריק בחוזה כתוב "אחוז עמלת סוכנות לא מולא בחוזה"; (8) תקופת שימוש, בלעדיות, סודיות, בינה מלאכותית, תנאי ביטול. כלול רק מה שכתוב בפועל, בלי להמציא, ובלי לחזור על ערכים שכבר נמצאים בשדות אחרים.
- paymentTerms = תנאי התשלום כפי שהוגדרו בחוזה, בקצרה. אם נכתב "שוטף + N" (למשל "שוטף + 30 יום", "שוטף פלוס 45") — החזר בדיוק בצורה "שוטף + N" (למשל "שוטף + 30"). "שוטף" בלבד → "שוטף". תנאים אחרים ("תשלום מיידי", "30 יום מקבלת חשבונית") — ניסוח קצר וקרוב למקור, עד 8 מילים. בלי תנאי תשלום מפורש — null.
- citations: עבור contractSignedDate ו-paymentTerms (אם מילאת) הוסף גם ציטוט קצר מילה במילה מהחוזה, באותו אובייקט citations.`

// תיקון JSON של מודל: מרכאות לא מוברחות בתוך ערכי טקסט (למשל ש"ח, מע"מ או ציטוט מהחוזה שכולל מרכאות).
// המודל כותב כל מפתח בשורה נפרדת, ולכן מתקנים שורה-שורה: בתוך הערך שבין המרכאה הראשונה לאחרונה בשורה — מבריחים כל מרכאה.
function repairModelJson(src) {
  return String(src).split('\n').map(line => {
    const m = line.match(/^(\s*"[^"\n]+"\s*:\s*)"(.*)"(\s*,?\s*)$/)
    if (!m) return line
    const inner = m[2].replace(/\\"/g, '\u0000').replace(/"/g, '\\"').replace(/\u0000/g, '\\"')
    return m[1] + '"' + inner + '"' + m[3]
  }).join('\n')
}
function parseModelJson(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/)
  if (!m) return null
  for (const candidate of [m[0], repairModelJson(m[0])]) {
    try { return JSON.parse(candidate) } catch { /* ננסה את הבא */ }
  }
  return null
}

// קולנוע/טלוויזיה בלבד: תנאים שמשנים את החישוב. true רק כשהחוזה כותב זאת במפורש (אחרת null — לעולם לא false).
const FILM_EXTRA_PROMPT = `

שדות נוספים לקולנוע/טלוויזיה — הוסף גם אותם לאותו אובייקט JSON (null אם אינם כתובים במפורש בחוזה; אל תנחש):
- fridayBaseHours = אם החוזה קובע שאורך יום צילומים ביום שישי שונה מהיום הרגיל (למשל "ביום ו' 10 שעות") — מספר השעות בלבד (10). אחרת null.
- firstRehearsalUnpaid = true רק אם החוזה קובע במפורש שהחזרה הראשונה ללא תשלום (למשל "חזרה ראשונה … ללא תשלום"). אחרת null.
- fittingsUnpaid = true רק אם החוזה קובע במפורש שהמדידות (מדידת תלבושות/פרופסים וכד') ללא תשלום. אחרת null.
- citations: עבור כל אחד מהשדות האלה שמילאת הוסף ציטוט קצר מילה במילה מהחוזה.`

async function analyzeDocument({ base64, mediaType, type }, env) {
  const apiKey = env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not configured')
  if (!base64) throw new Error('missing base64 file data')
  if (String(base64).length > MAX_ANALYZE_BYTES) throw new Error('הקובץ גדול מדי לניתוח')

  const prompt = (PROMPTS[type] || PROMPTS.loan) + (CONTRACT_EXTRA_TYPES.includes(type) ? CONTRACT_EXTRA_PROMPT : '') + (type === 'film' ? FILM_EXTRA_PROMPT : '')

  // PDF → document type, images → image type
  const isPdf = mediaType === 'application/pdf'
  const fileBlock = isPdf
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } }
    : { type: 'image', source: { type: 'base64', media_type: mediaType || 'image/jpeg', data: base64 } }

  const askClaude = async (extraInstruction) => {
    const content = [fileBlock, { type: 'text', text: extraInstruction ? prompt + '\n\n' + extraInstruction : prompt }]
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 4096,
        temperature: 0,   // קריאת חוזה חייבת להיות יציבה ועקבית
        messages: [{ role: 'user', content }],
      }),
    })
    if (!res.ok) {
      const errText = await res.text()
      throw new Error(`Claude API ${res.status}: ${errText}`)
    }
    const data = await res.json()
    return data.content?.[0]?.text || ''
  }

  // JSON מהמודל: ניסיון ישיר → תיקון מרכאות בתוך טקסט (ש"ח, מע"מ, ציטוט עם מרכאות) → ניסיון חוזר אחד מול המודל
  let parsed = parseModelJson(await askClaude())
  if (!parsed) {
    parsed = parseModelJson(await askClaude('התשובה הקודמת לא הייתה JSON תקין. החזר שוב את אותו ניתוח בדיוק כ-JSON תקין בלבד: כל מרכאה (") שנמצאת בתוך טקסט של ערך או ציטוט חייבת להיות מוברחת כך: \\" (למשל ש\\"ח, מע\\"מ), ואסור מעבר שורה בתוך ערך טקסט.'))
  }
  if (!parsed) throw new Error('לא הצלחתי לקרוא את תשובת הניתוח. נסה שוב.')
  // סימון גרסת הסכמה החדשה (ערכים רק אם כתובים בחוזה + ציטוטים) — הלקוח משתמש בזה כדי לזהות שרת ישן
  if (['film', 'theater', 'commercial', 'dubbing', 'lecture', 'other'].includes(type)) parsed.scanVersion = 2
  return parsed
}
