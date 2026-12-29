// Central configuration: reads environment variables (with sensible defaults)
// and keeps ALL CSS/text selectors in one place so the site can be re-tuned
// without touching the logic. See README "Tuning selectors".
import 'dotenv/config';

const bool = (v, def = false) =>
  v === undefined ? def : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());

const num = (v, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};

const list = (v, def = []) =>
  v === undefined || v === ''
    ? def
    : String(v)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

export const config = {
  // --- credentials & urls ---
  email: process.env.TRAVELON_EMAIL || '',
  password: process.env.TRAVELON_PASSWORD || '',
  baseUrl: (process.env.TRAVELON_BASE_URL || 'https://travelon.to').replace(/\/$/, ''),
  loginUrl: process.env.TRAVELON_LOGIN_URL || 'https://travelon.to/admin/users/sign_in',
  requestsUrl: process.env.TRAVELON_REQUESTS_URL || 'https://travelon.to/book/bundle/index',
  // The orders journal has an old and a new version (a setting of the account). The bot reads the old page while it is
  // there and the journal JSON when it is not; `true` = compare the two on the old one, a log line per filter.
  journalShadow: bool(process.env.JOURNAL_SHADOW, true),

  // --- behaviour ---
  dryRun: bool(process.env.DRY_RUN, true),
  checkCron: process.env.CHECK_CRON || '*/30 * * * *',
  runOnce: bool(process.env.RUN_ONCE, false),
  // A (re)start does NOT run a cycle by default: the next cron tick does. A deploy
  // or a crash-restart can no longer start an extra cycle in the middle of the
  // hour (the manager-bot pattern). RUN_ON_STARTUP=true restores the old behaviour.
  runOnStartup: bool(process.env.RUN_ON_STARTUP, false),
  // Railway Cron (UTC) + RUN_ONCE: run the cycle only when the current hour in
  // CRON_TZ is one of CHECK_CRON's hours, so the Railway schedule can list the UTC
  // hours of both the winter and the summer offset. See src/cronGate.js.
  cronHourGate: bool(process.env.CRON_HOUR_GATE, false),
  // Graceful stop: on SIGTERM the booking in progress is finished, the rest waits
  // for the next cycle; after this many seconds we exit regardless. Keep it below
  // the Railway draining time (RAILWAY_DEPLOYMENT_DRAINING_SECONDS / service setting).
  stopGraceMs: num(process.env.STOP_GRACE_SEC, 100) * 1000,
  // WATCHDOG: hard deadline for ONE cycle. A Playwright call that hangs (no
  // timeout fires) used to wedge the bot forever: `running` stayed true, every
  // later cron tick was skipped, and the service looked healthy while doing
  // nothing. If a cycle exceeds this, we log and EXIT so Railway restarts the
  // container with a clean browser.
  // 90 min (was 45): by 11.2026 a full hourly cycle took 43-45 min and the 45-min
  // watchdog killed it 11 times in 2.5 days, until Railway stopped restarting the
  // bot. index.js skips a tick while a cycle still runs, so a long cycle can never
  // overlap the next one — the watchdog only has to catch a real hang.
  cycleTimeoutMs: num(process.env.CYCLE_TIMEOUT_MIN, 90) * 60 * 1000,
  tz: process.env.CRON_TZ || 'Europe/Kyiv',
  maxSendsPerRun: num(process.env.MAX_SENDS_PER_RUN, 25),
  // Read a booking's chat and comment fields straight from the site's own
  // endpoints (chat-detail JSON, raw edit-page HTML) instead of navigating to the
  // page and opening the chat drawer: ~1 s per booking instead of ~15 s. When a
  // fast read fails, the old browser path is used for that booking.
  // FAST_READS=false restores the old behaviour everywhere.
  fastReads: bool(process.env.FAST_READS, true),
  // Until 11.2026 every chat "send" was a silent no-op (the Send button does not
  // fire under automation), while the stores recorded the messages as sent. With
  // GHOST_RECHECK=true a booking recorded as sent BY US whose chat does not hold
  // the message is treated as not sent and processed again (the usual per-cycle
  // send caps apply). Off by default: turning it on asks/warns every such booking.
  ghostRecheck: bool(process.env.GHOST_RECHECK, false),

  // --- matching ---
  // Іспанію й Албанію прибрано 17.11.2026 (Інна Корнієнко): у кошику цих країн
  // тепер обов'язкове поле «Телефон туриста», тож агентів більше не питаємо.
  targetCountries: list(process.env.TARGET_COUNTRIES, ['Греція', 'Хорватія']),
  targetStatuses: list(process.env.TARGET_STATUSES, ['Confirmed', 'Confirmed Print']),
  onlyToday: bool(process.env.ONLY_TODAY, true),
  // When onlyToday is on, still process bookings created within the last N days
  // (not just today) — catches ones created a day earlier but confirmed later.
  lookbackDays: num(process.env.LOOKBACK_DAYS, 3),

  // The generic 4-country flow used to scan ONLY the first list page (~50 newest
  // bookings). Anything it missed — e.g. everything created while the bot was
  // wedged 13-25.08.2026 — fell off page 1 and was never seen again (booking
  // 67734, Іспанія, created 15.08, was never asked). Now it scans by CHECK-IN
  // date with pagination, exactly like the bus flow, so a miss self-heals.
  generic: {
    statusIds: list(process.env.GENERIC_STATUS_IDS, ['2', '3']), // Confirmed, Confirmed Print
    checkinFromDays: num(process.env.GENERIC_CHECKIN_FROM_DAYS, 1), // заїзд від завтра
    maxListPages: num(process.env.GENERIC_MAX_LIST_PAGES, 20),
    // Do NOT touch the pre-existing backlog: only bookings CREATED on/after this
    // date are eligible. Everything older stays for the managers to close by hand.
    createdFromISO: process.env.GENERIC_CREATED_FROM || '2026-08-30',
    // Iryna Honcharova, 15.11.2026: the bot asked for the tourists' phone in
    // Spanish bookings that hold accommodation only (74655: Hotel + Insurance).
    // The phone is needed for the TRANSFER, so a booking is asked only when it has
    // a Transfer module (the "Transfer:" line of the list's Providers column).
    // Nothing is recorded for a booking without one, so it is asked on the first
    // cycle after a transfer is added.
    //   GENERIC_TRANSFER_ONLY_COUNTRIES  unset or *  -> every country of this flow
    //   GENERIC_TRANSFER_ONLY_COUNTRIES=Іспанія      -> only the listed countries
    //   GENERIC_TRANSFER_ONLY_COUNTRIES=             -> off: ask every booking again
    transferOnlyCountries:
      process.env.GENERIC_TRANSFER_ONLY_COUNTRIES === undefined
        ? ['*']
        : list(process.env.GENERIC_TRANSFER_ONLY_COUNTRIES, []),
  },

  // Insurance + RU/BY-citizen document request. For bookings that HAVE insurance
  // (the list row shows an insurance marker) with any status except Canceled,
  // created within lookbackDays, and where at least ONE passenger's Nationality is
  // RUSSIA or BELARUS -> post a chat message (Department "Бронювання", Subject
  // "Запит документів для громадянина рф/рб" whose TEMPLATE auto-fills the body).
  // Nationality is only on the booking card, so we pre-filter the list to insurance
  // rows and open only those. Has its OWN dry-run flag so it can observe-only while
  // the rest of the bot is LIVE. Dedup: data/insDoc.json.
  insuranceRuby: {
    enabled: bool(process.env.INSDOC_ENABLED, true),
    dryRun: bool(process.env.INSDOC_DRY_RUN, true),
    department: process.env.INSDOC_DEPARTMENT || 'Бронювання',
    subject: process.env.INSDOC_SUBJECT || 'Запит документів для громадянина рф/рб',
    nationalities: list(process.env.INSDOC_NATIONALITIES, ['RUSSIA', 'BELARUS']),
    // ONLY Confirmed(2) + Confirmed Print(3) — Danylo 2026-08-30.
    statusIds: list(process.env.INSDOC_STATUS_IDS, ['2', '3']),
    // Row-level status guard (labels as rendered in the list; case/space tolerant).
    statuses: list(process.env.INSDOC_STATUSES, ['Confirmed', 'Confirmed Print']),
    // Optional single-regex override for "documents already requested in this chat".
    askedRe: process.env.INSDOC_ASKED_RE || '',
    insuranceRe: process.env.INSDOC_INSURANCE_RE || 'insurance:|страхуванн',
    lookbackDays: num(process.env.INSDOC_LOOKBACK_DAYS, 3),
    // Absolute floor: consider ONLY bookings created on/after this date (Danylo
    // 2026-08-30: "постав всі заявки від сьогодні"). Overrides lookbackDays when set —
    // a booking created today is still picked up days later, once it turns Confirmed,
    // while the old backlog stays out of scope forever.
    createdFromISO: process.env.INSDOC_CREATED_FROM || '2026-08-30',
    maxListPages: num(process.env.INSDOC_MAX_LIST_PAGES, 6),
    maxChecksPerRun: num(process.env.INSDOC_MAX_CHECKS_PER_RUN, 40),
    maxSendsPerRun: num(process.env.INSDOC_MAX_SENDS_PER_RUN, 20),
  },

  // --- message ---
  message: {
    department: process.env.MESSAGE_DEPARTMENT || 'Бронювання',
    subject: process.env.MESSAGE_SUBJECT || 'Надання контактів водію автобуса',
    text:
      process.env.MESSAGE_TEXT ||
      "Шановні колеги, просимо надіслати телефон туристів для зв'язку з трансферменами. Дякуємо.",
    audience: (process.env.MESSAGE_AUDIENCE || 'everyone').toLowerCase(), // everyone | administrators
  },

  // --- Bulgaria + Eline supplier workflow ---
  bulgaria: {
    enabled: bool(process.env.BG_ENABLED, true),
    country: process.env.BG_COUNTRY || 'Болгарія',
    // Contact-request flow now covers several countries (same bus suppliers).
    countries: list(process.env.BG_COUNTRIES, ['Болгарія', 'Туреччина']),
    statuses: list(process.env.BG_STATUSES, ['Confirmed', 'Confirmed Print', 'New', 'In Work']),
    elineProviderName: process.env.BG_ELINE_PROVIDER || 'E.Line Tour',
    // `writeToEline`: push the phone into the Eline portal (E.Line only).
    // `messageItravel`: send the phone into the Itravel client cabinet (Itravel only).
    suppliers: [
      {
        name: process.env.BG_ITRAVEL_PROVIDER || 'Itravel',
        partnerId: process.env.BG_ITRAVEL_PARTNER_ID || '6572',
        writeToEline: false,
        messageItravel: true,
      },
      {
        name: process.env.BG_ELINE_PROVIDER || 'E.Line Tour',
        partnerId: process.env.BG_ELINE_PARTNER_ID || '1259',
        writeToEline: true,
      },
      {
        name: process.env.BG_RIKI_PROVIDER || 'RIKI - A (Bus)',
        partnerId: process.env.BG_RIKI_PARTNER_ID || '6892',
        writeToEline: false,
        messageItravel: false,
      },
    ],
    // Confirmed(2), Confirmed Print(3), New(6), In Work(1) — запит контакту тепер
    // охоплює і нові/в-роботі заявки.
    statusIds: list(process.env.BG_STATUS_IDS, ['2', '3', '6', '1']),
    checkinFromDays: num(process.env.BG_CHECKIN_FROM_DAYS, 1),
    createdFromISO: process.env.BG_CREATED_FROM || '2026-01-01',
    maxListPages: num(process.env.BG_MAX_LIST_PAGES, 20),
    // Ask TravelON for check-in >= (cutoff - margin) server-side instead of paging
    // through the supplier's whole history (old bookings were read every hour and
    // thrown away in code). The exact cutoff is still applied per row; the margin
    // only guards against the server counting "entry" slightly differently.
    // BG_SERVER_DATE_FILTER=false restores the old full-history scan.
    serverDateFilter: bool(process.env.BG_SERVER_DATE_FILTER, true),
    serverDateMarginDays: num(process.env.BG_SERVER_DATE_MARGIN_DAYS, 3),
    // Cap on asks + reminders actually posted per cycle (the rest wait for the
    // next cycle), so a backlog can never flood the agents in one go.
    maxSendsPerRun: num(process.env.BG_MAX_SENDS_PER_RUN, 25),
    department: process.env.BG_DEPARTMENT || 'Бронювання',
    subject: process.env.BG_SUBJECT || 'Надання контактів водію автобуса',
    askText:
      process.env.BG_ASK_TEXT ||
      'Шановні колеги, просимо надіслати номер телефону туристів для контакту з перевізниками. Дякуємо.',
    reminderText:
      process.env.BG_REMINDER_TEXT ||
      'Шановні колеги, доброго дня! Нагадуємо, що потрібно надати контакти туристів для водія. Дякуємо.',
    // 17.11.2026: у кошику автобусних турів з'явилось обов'язкове поле «Телефон
    // туриста» (passenger[][telephone]) — агентів більше НЕ питаємо і не нагадуємо.
    // BG_ASK_ENABLED=true повертає старі запит + нагадування для заявок без номера.
    askEnabled: bool(process.env.BG_ASK_ENABLED, false),
    // Номер у полі «Телефон туриста» = телефон агента (картка користувача або поле
    // Telephone заявки) -> одне повідомлення в чат заявки (Інна Корнієнко, 17.11.2026).
    wrongPhoneEnabled: bool(process.env.BG_WRONG_PHONE_ENABLED, true),
    wrongPhoneText:
      process.env.BG_WRONG_PHONE_TEXT ||
      "Шановні колеги, прохання вказати вірний телефон туристів для зв'язку з водієм та супроводжуючою. Заздалегідь дякуємо.",
  },
  // Eline supplier portal (same software as TravelON). SEPARATE login.
  eline: {
    email: process.env.ELINE_EMAIL || '',
    password: process.env.ELINE_PASSWORD || '',
    baseUrl: (process.env.ELINE_BASE_URL || 'https://eline-tour.com.ua').replace(/\/$/, ''),
    loginUrl: process.env.ELINE_LOGIN_URL || 'https://eline-tour.com.ua/admin/users/sign_in',
    // One booking's portal work (open + read [+ write + verify]) normally takes
    // ~15-30 s. Twice (01.10, 08.10) a portal call hung until the 45-min cycle
    // watchdog killed the whole bot. Now the Eline browser is closed after this
    // long (the hung call fails, only that booking is retried next cycle), and
    // after ELINE_MAX_TIMEOUTS_PER_CYCLE such timeouts the portal is skipped for
    // the rest of the cycle.
    opTimeoutMs: num(process.env.ELINE_OP_TIMEOUT_SEC, 180) * 1000,
    maxTimeoutsPerCycle: num(process.env.ELINE_MAX_TIMEOUTS_PER_CYCLE, 2),
  },
  // Itravel supplier CLIENT CABINET (i-travel.com.ua, WordPress). SEPARATE login.
  // Login is standard WordPress (wp-login.php, fields log/pwd). After login we verify
  // by loading the profile page. The bot opens /client-profile/?id=<orderNo>, clicks
  // the order's "Повідомлення" link and sends the tourist phone into the thread.
  itravel: {
    enabled: bool(process.env.BG_ITRAVEL_MESSAGE_ENABLED, true),
    // 03-04.11.2026: the cabinet stopped letting the bot in (from the hosting IP the
    // login page comes back without a form). The login failed once per cycle and then
    // EVERY remaining Bulgarian booking was still opened one by one, ~18 s each, only
    // to end in "cabinet not logged in": seven cycles in a row ran past the 45-min
    // watchdog, and after the last one Railway stopped restarting the bot at all.
    // Now the first login failure marks the cabinet down for the rest of the cycle.
    // ITRAVEL_SKIP_CYCLE_ON_LOGIN_FAIL=false restores the old behaviour.
    skipCycleOnLoginFail: bool(process.env.ITRAVEL_SKIP_CYCLE_ON_LOGIN_FAIL, true),
    email: process.env.ITRAVEL_EMAIL || '',
    password: process.env.ITRAVEL_PASSWORD || '',
    baseUrl: (process.env.ITRAVEL_BASE_URL || 'https://www.i-travel.com.ua').replace(/\/$/, ''),
    // Primary login = the site's popup endpoint (wp-login.php is 403 for the bot's
    // IP since 03.11.2026); the form's own action is used when present on the page.
    modalLoginUrl:
      process.env.ITRAVEL_MODAL_LOGIN_URL ||
      'https://www.i-travel.com.ua/wp-content/themes/travel-time/profile/login_user.php',
    loginUrl: process.env.ITRAVEL_LOGIN_URL || 'https://www.i-travel.com.ua/wp-login.php',
    profilePath: process.env.ITRAVEL_PROFILE_PATH || '/client-profile/',
    messageText:
      process.env.ITRAVEL_MESSAGE_TEXT || 'Контакт туриста для водія трансферу: {phones}',
  },

  // --- browser ---
  headless: bool(process.env.HEADLESS, true),
  slowMo: num(process.env.SLOWMO_MS, 0),
  navTimeout: num(process.env.NAV_TIMEOUT_MS, 45000),

  // --- data / debug ---
  dataDir: process.env.DATA_DIR || './data',
  // Long-outage alert (src/outage.js, 06.12.2026): a problem seen in every cycle for
  // OUTAGE_ALERT_HOURS goes to Telegram once per Kyiv day. ALERT_TG_* are separate from
  // TELEGRAM_* on purpose: TELEGRAM_* would send the whole cycle summary every hour.
  // On Railway they reference the manager bot (Bot-сад, «⚠️ Помилки й технічне» = 196).
  outage: {
    token: process.env.ALERT_TG_TOKEN || '',
    chatId: process.env.ALERT_TG_CHAT_ID || '',
    threadId: process.env.ALERT_TG_THREAD_ID || '',
    afterHours: num(process.env.OUTAGE_ALERT_HOURS, 24),
    mute: list(process.env.OUTAGE_MUTE, []),
  },
  screenshotOnError: bool(process.env.SCREENSHOT_ON_ERROR, true),

  // --- telegram (optional) ---
  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
  },

  // --- google sheets report (optional) ---
  report: {
    enabled: bool(process.env.REPORT_ENABLED, false),
    spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '',
    sheetName: process.env.GOOGLE_SHEETS_TAB || '',
    busWarnTab: process.env.GOOGLE_SHEETS_BUSWARN_TAB || 'Автобусні попередження',
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || '',
    refreshToken: process.env.GOOGLE_OAUTH_REFRESH_TOKEN || '',
  },

  // --- bus-seating warning (Itravel / E.Line Tour / RIKI - A (Bus)) ---
  busWarn: {
    enabled: bool(process.env.BUSWARN_ENABLED, true),
    department: process.env.BUSWARN_DEPARTMENT || 'Бронювання',
    subject: process.env.BUSWARN_SUBJECT || 'Попередження автобусній заявці',
    // Every status EXCEPT Canceled (id 5): New=6, In Work=1, Confirmed=2,
    // Confirmed Print=3, Not Confirmed=4, Not Confirmed From Site=7.
    statusIds: list(process.env.BUSWARN_STATUS_IDS, ['6', '1', '2', '3', '4', '7']),
    maxListPages: num(process.env.BUSWARN_MAX_PAGES, 15),
    // Safety: cap actual sends per cycle so the first LIVE run can't flood agents;
    // the rest are picked up on the next cycles.
    maxSendsPerRun: num(process.env.BUSWARN_MAX_SENDS_PER_RUN, 40),
    suppliers: [
      { name: 'Itravel', partnerId: process.env.BG_ITRAVEL_PARTNER_ID || '6572' },
      { name: 'E.Line Tour', partnerId: process.env.BG_ELINE_PARTNER_ID || '1259' },
      { name: 'RIKI - A (Bus)', partnerId: process.env.BUSWARN_RIKI_PARTNER_ID || '6892' },
    ],
  },

  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
};

// Phrases that mean "a transfer / driver phone request was already sent".
// NB: JS \w does not match Cyrillic, so "контакт\w*" never matched "контакти" —
// \S* is used instead (the same bug was fixed in the avia bot on 2026-06-19).
export const ALREADY_SENT_PATTERNS = [
  // \S*: the bus-carrier ask (bulgaria.askText) says "номер телефону туристів" —
  // with \s+ right after "телефон" the generic flow did not see it and could ask
  // the same booking a second time once it turned Confirmed.
  /телефон\S*\s+турист/i,
  /тел\.?\s+турист/i,
  /контакт\S*\s+турист/i,
  /трансфермен/i,
  /контакт\S*\s+воді/i,
  /надіслати\s+телефон/i,
  /телефон.*трансфер/i,
];

// Ukrainian phone formats. PHONE_RE matches a number WITHOUT separators (exact).
export const PHONE_RE = /(?<!\d)(?:380\d{9}|80\d{9}|0\d{9})(?!\d)/g;

// PHONE_CANDIDATE_RE finds phone-shaped tokens WITH human separators (parentheses,
// dashes, spaces, dots) which phone.js normalises via normalizeUaPhone(). The class
// excludes commas/slashes/colons/letters/newlines so it never fuses dates, times,
// seat lists or two numbers on separate lines.
export const PHONE_CANDIDATE_RE = /\+?\d[\d \t.() -]{6,20}\d/g;

// Phrases that mean the documents of a rf/rb citizen were ALREADY requested in this
// chat (ІПН, посвідка про постійне проживання тощо) — used by insuranceRuby.js so we
// never ask an agent twice.
export const INSDOC_ASKED_PATTERNS = [
  /(?:^|[^\p{L}])іпн(?:[^\p{L}]|$)/iu,
  /ідентифікаційн/i,
  /посвідк/i,
  /дозв[іi]л[^.]{0,30}проживанн/i,
  /вид\s+на\s+жительство/i,
  /громадянин[\p{L}]*\s*(?:рф|рб)/iu,
  /запит\s+документ/i,
  /документ[\p{L}]*\s+(?:для|від)\s+громадян/iu,
];

// The bot's own ask (mentions "перевізник") AND the managers' manual asks seen in
// the chats ("Просимо надати контакти туристів для водія", "прохання надіслати
// контакти туристів", "прошу прописати тел туристів для трансферу", "прохання
// вказати тел туристки…") — a booking a manager already asked is not asked again.
export const BG_ASK_PATTERNS = [
  /перевізник/i,
  /контакт.*турист.*перевізник/i,
  /контакт\S*\s+турист\S*\s+для\s+вод/i,
  /(?:надати|надіслати|вказати|прописати|скинути)\s+(?:\S+\s+){0,2}?(?:контакт|тел)\S*\s+турист/i,
];
export const BG_REMINDER_PATTERNS = [/нагадуємо.*контакт/i, /нагадуємо.*воді/i];
// The "agent's number instead of the tourist's" message is already in the chat.
export const BG_WRONG_PHONE_PATTERNS = [/в[іi]рний\s+телефон/i];

// Bus-seating warning: fallback text (used only if the subject's auto-filled
// template comes up empty) + patterns that mean the warning is ALREADY in a chat.
export const BUSWARN_TEXT =
  'Шановні колеги! Звертаємо вашу увагу, що під час бронювання автобусних перевезень туроператор не може гарантувати збереження конкретно обраних місць у салоні автобуса, якщо такі місця були попередньо обрані пасажирами. Це пов\'язано з тим, що перевізник може змінити транспортний засіб перед рейсом або безпосередньо в день виїзду. Така заміна можлива з технічних причин, у зв\'язку зі зміною моделі автобуса на маршруті або через інші обставини, що не залежать від туроператора. У разі заміни автобуса схема салону може відрізнятися від початкової, зокрема: * може бути інша кількість рядів; * може змінюватися розташування проходів, дверей або місць; * нумерація сидінь може не відповідати попередній схемі; * кількість або тип сидінь може відрізнятися залежно від моделі автобуса; * наявність додаткових зручностей, таких як розетки, столики або регульовані крісла, також може відрізнятися. У зв\'язку з цим заброньоване місце розглядається як побажання пасажира, але не як гарантована умова перевезення. Маршрутний лист надається за добу до виїзду після 18:00 та буде доступний у прикріплених документах до заявки. Дякуємо за розуміння.';

export const BUSWARN_PATTERNS = [
  /Попередження автобусн/i,
  /гарантувати збереження конкретно обраних місць/i,
  /Маршрутний лист надається за добу до виїзду/i,
];

// ----------------------------------------------------------------------------
// SELECTORS — verify/fix against the live DOM with: npm run codegen.
// ----------------------------------------------------------------------------
export const sel = {
  login: {
    email: [
      'input[type="email"]',
      'input[name*="email" i]',
      'input[name*="login" i]',
      'input[name*="user" i]',
      '#loginform-username',
    ],
    password: ['input[type="password"]', 'input[name*="pass" i]', '#loginform-password'],
    submit: [
      'button[type="submit"]',
      'input[type="submit"]',
      'button:has-text("Login")',
      'button:has-text("Увійти")',
      'button:has-text("Вход")',
    ],
    loggedInMarker: ['text=REQUESTS', 'text=Partners and users', 'text=Транспортал'],
  },

  requests: {
    filterApplyButton: 'button:has-text("Filter"), a:has-text("Filter")',
    statusField:
      '#bundle-status, [data-filter="status"], .filter-status, label:has-text("Status") ~ * .multiselect, text=/^(In Work|Confirmed)/',
    statusOptionByLabel: (label) =>
      `:is(.dropdown, .multiselect, .filter) :is(label,li,div):has-text("${label}")`,
    checkInInputs:
      'label:has-text("Interval of check in") ~ * input, [name*="checkin" i], [name*="check_in" i]',
    resultRows: 'table tbody tr, .grid-view tbody tr, .items tbody tr',
    statusSelect: 'select[name="filter[status_ids][]"]',
    chatIconInRow: 'a[onclick*="chatbox:open"]',
  },

  chat: {
    panel: [
      'div.fixed.top-0.right-0:has(textarea)',
      '.tailwind-scope:has(textarea[placeholder*="Compose" i])',
      '.fixed.right-0.shadow-2xl',
    ],
    messages: '.message, .chat-message, [class*="message" i]',
    departmentSelect: [
      'div.flex.flex-col:has(> label:has-text("Department")) select',
      'div.fixed.top-0.right-0 select >> nth=0',
    ],
    subjectSelect: [
      'div.flex.flex-col:has(> label:has-text("Message subject")) select',
      'div.fixed.top-0.right-0 select >> nth=1',
    ],
    textArea: ['textarea[placeholder*="Compose" i]', 'div.fixed.top-0.right-0 textarea'],
    toEveryoneButton: ['button:has-text("To everyone")', ':is(button,label):has-text("To everyone")'],
    toAdministratorsButton: ['button:has-text("Send to administrators")'],
    // The site changed its captions at least once (the requests list stopped
    // rendering "Room status" — see the InsDoc scan diag of 2026-08-31), and the send
    // button has been "not found" on every cycle since ~29.08 while the composer still
    // works through its positional fallbacks. So match the likely captions in every
    // language instead of English only.
    sendButton: [
      'button:text-is("Send")',
      'button:has-text("Send")',
      'button:text-is("Надіслати")',
      'button:has-text("Надіслати")',
      'button:text-is("Відправити")',
      'button:has-text("Відправити")',
      'button:has-text("Отправить")',
      'button:has-text("Надіслать")',
    ],
    closeButton: [
      'div.fixed.top-0.right-0 button[aria-label*="close" i]',
      'button[aria-label*="close" i]',
    ],
  },

  edit: {
    commentUser: 'textarea[name="bundle[comment]"]',
    commentAdmin: 'textarea[name="bundle[comment_admin]"]',
    saveButton: 'button[name="commit"]',
  },

  eline: {
    loginEmail: ['input[type="email"]', 'input[name*="email" i]', 'input[name="user[email]"]'],
    loginPassword: ['input[type="password"]', 'input[name="user[password]"]'],
    loginSubmit: ['button[type="submit"]', 'input[type="submit"]'],
    loggedInMarker: ['text=ЗАЯВКИ', 'text=Панель управління', 'text=Транспортал'],
    passengerPhone: 'input[name="passenger[][telephone]"]',
    saveButton: 'button[name="commit"]',
  },

  // Itravel CLIENT cabinet (i-travel.com.ua). Login is standard WordPress
  // (wp-login.php: name="log" / name="pwd" / #wp-submit). loggedInMarker is the
  // order-search input, present only in the authenticated cabinet. Order search is
  // via URL ?id=<orderNo>; per-order "Повідомлення" link calls openChat(order, token).
  itravel: {
    loginEmail: [
      'input[name="log"]',
      '#user_login',
      'input[type="email"]',
      'input[name*="email" i]',
      'input[name*="login" i]',
    ],
    loginPassword: ['input[name="pwd"]', '#user_pass', 'input[type="password"]'],
    loginSubmit: ['#wp-submit', 'input[name="wp-submit"]', 'button[type="submit"]', 'input[type="submit"]'],
    loggedInMarker: ['#search_booking_number', 'a:has-text("Вихід")'],
    messageButton: 'a[onclick^="openChat("]',
    chatPopup: '#chatPopup',
    chatMessages: '#chatMessages',
    chatInput: '#chatInput',
    sendButton: '#chatPopup button[onclick="sendMessage()"]',
    closeButton: '#chatPopup a.close, a.cmsmasters_button.close',
  },
};

export function validateConfig() {
  const problems = [];
  if (!config.email) problems.push('TRAVELON_EMAIL is not set');
  if (!config.password) problems.push('TRAVELON_PASSWORD is not set');
  if (!config.targetCountries.length) problems.push('TARGET_COUNTRIES is empty');
  if (!config.message.text) problems.push('MESSAGE_TEXT is empty');
  return problems;
}
