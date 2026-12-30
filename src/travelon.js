// TravelonClient — wraps a Playwright browser to reproduce the manual workflow:
//   login -> open requests -> clear check-in dates -> set status filter ->
//   apply -> list today's confirmed bookings in target countries ->
//   per booking: open chat, check for an existing transfer-phone request,
//   send the message (unless dry-run / already requested).
//
// NOTE: selectors live in config.js (`sel`). The site UI is complex; expect to
// fine-tune a few selectors against the live DOM (see README "Tuning").
import path from 'node:path';
import { chromium } from 'playwright';
import { config, sel, ALREADY_SENT_PATTERNS } from './config.js';
import { log } from './logger.js';
import { readJournal, compareRows, BundleIds, LIST_PAGE, range } from './journal.js';

const COUNTRY_RE = config.targetCountries.map((c) => ({ name: c, re: new RegExp(c, 'i') }));

function todayISOInTz(tz) {
  // Returns YYYY-MM-DD for "now" in the given timezone.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  return parts; // en-CA gives YYYY-MM-DD
}

// YYYY-MM-DD for (today - days) in the given timezone. days=0 => today.
function dateMinusDaysISO(tz, days) {
  const d = new Date(todayISOInTz(tz) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - (Number(days) || 0));
  return d.toISOString().slice(0, 10);
}

// "17.06.2026 15:20:23" or "17.06.2026" -> "2026-06-17"
function ddmmyyyyToISO(d) {
  const m = d.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

// Does a scanned list row have a Transfer module?  true / false / null (cannot tell).
// The Providers column renders one line per module — <div class="provider_info_line
// transfer">Transfer: Itravel</div> — and leaves the line EMPTY when the booking has
// no such module (74655, Hotel + Insurance: the transfer line is "").
// scanRows() returns that line as `transfer`; null means the page no longer renders
// these lines at all. Then the "Transfer:" label in the row text still says yes;
// without either we do not guess.
// Which bus carrier of the bus flow (Itravel / E.Line Tour / RIKI) a list row
// mentions — '' when none. Such bookings belong to the bus flow (bulgaria.js),
// which reads «Телефон туриста»; the transfer flow must not ask them a second time
// (74742, Греція + Itravel, 18.11.2026: the tourist's number was in the booking).
export function rowBusCarrier(row) {
  const text = row?.text || '';
  for (const s of config.bulgaria.suppliers || []) {
    const esc = String(s.name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (esc && new RegExp(`(?:^|[^\\p{L}])${esc}(?![\\p{L}])`, 'iu').test(text)) return s.name;
  }
  return '';
}

export function rowHasTransfer(row) {
  if (typeof row?.transfer === 'string') return row.transfer.trim() !== '';
  if (/(?:^|[\s(])(?:transfer|трансфер)\s*:/i.test(row?.text || '')) return true;
  return null;
}

export class TravelonClient {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.listRows = null; // rows of the journal JSON; null = read the page
    this.listPage = 1;
    this.bundleIds = new BundleIds();
  }

  async init() {
    this.browser = await chromium.launch({
      headless: config.headless,
      slowMo: config.slowMo || undefined,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    this.context = await this.browser.newContext({
      locale: 'uk-UA',
      timezoneId: config.tz,
      viewport: { width: 1400, height: 1000 },
    });
    this.context.setDefaultTimeout(config.navTimeout);
    this.page = await this.context.newPage();
  }

  async close() {
    await this.browser?.close().catch(() => {});
  }

  // --- helpers --------------------------------------------------------------

  async firstExisting(selectors, { scope = this.page, timeout = 2500 } = {}) {
    const arr = Array.isArray(selectors) ? selectors : [selectors];
    const deadline = Date.now() + timeout;
    do {
      for (const s of arr) {
        const loc = scope.locator(s).first();
        if ((await loc.count().catch(() => 0)) > 0) return loc;
      }
      await this.page.waitForTimeout(150);
    } while (Date.now() < deadline);
    return null;
  }

  async screenshot(name) {
    if (!config.screenshotOnError) return;
    try {
      const file = path.join(config.dataDir, `${name}-${Date.now()}.png`);
      await this.page.screenshot({ path: file, fullPage: true });
      log.info('Saved screenshot:', file);
    } catch {
      /* ignore */
    }
  }

  // --- login ----------------------------------------------------------------

  async isLoggedIn() {
    const marker = await this.firstExisting(sel.login.loggedInMarker, { timeout: 1500 });
    return Boolean(marker);
  }

  async login() {
    log.info('Logging in…');
    await this.page.goto(config.loginUrl, { waitUntil: 'domcontentloaded' });

    // Already logged in (session cookie still valid / redirected to dashboard)?
    if (await this.isLoggedIn()) {
      log.info('Already authenticated.');
      return;
    }

    const emailLoc = await this.firstExisting(sel.login.email);
    const passLoc = await this.firstExisting(sel.login.password);
    if (!emailLoc || !passLoc) {
      await this.screenshot('login-form-not-found');
      throw new Error(
        'Login form not found. Set TRAVELON_LOGIN_URL and fix sel.login.* (see README "Tuning").'
      );
    }
    await emailLoc.fill(config.email);
    await passLoc.fill(config.password);

    const submit = await this.firstExisting(sel.login.submit);
    if (submit) await submit.click();
    else await passLoc.press('Enter');

    await this.page.waitForLoadState('domcontentloaded').catch(() => {});
    await this.page.waitForTimeout(2000);

    if (!(await this.isLoggedIn())) {
      await this.screenshot('login-failed');
      throw new Error('Login appears to have failed (logged-in marker not found).');
    }
    log.info('Login OK.');
  }

  // --- requests page + filters ---------------------------------------------

  async openRequests() {
    log.info('Opening requests page…');
    await this.page.goto(config.requestsUrl, { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(2500); // grid loads via AJAX
  }

  async clearCheckInDates() {
    // The "Interval of check in" inputs default to a near date and WOULD filter
    // results. Clear both so they don't restrict by check-in.
    try {
      const inputs = this.page.locator(sel.requests.checkInInputs);
      const n = await inputs.count();
      for (let i = 0; i < n; i++) {
        const inp = inputs.nth(i);
        await inp.click({ timeout: 2000 }).catch(() => {});
        await inp.fill('').catch(() => {});
        await this.page.keyboard.press('Escape').catch(() => {});
      }
      log.debug(`Cleared ${n} check-in input(s).`);
    } catch (err) {
      log.warn('Could not clear check-in dates (continuing):', err.message);
    }
  }

  async setStatusFilter() {
    // Open the Status dropdown, ensure only the target statuses are checked.
    // We explicitly uncheck "In Work" (the default extra) and ensure each
    // target status is checked. This mirrors the manual workflow.
    try {
      const field = await this.firstExisting(sel.requests.statusField);
      if (field) await field.click({ timeout: 3000 }).catch(() => {});
      await this.page.waitForTimeout(500);

      await this.setOptionChecked('In Work', false);
      for (const status of config.targetStatuses) {
        await this.setOptionChecked(status, true);
      }
      await this.page.keyboard.press('Escape').catch(() => {});
    } catch (err) {
      log.warn('setStatusFilter had trouble (continuing, verify selectors):', err.message);
    }
  }

  // Toggle a checkbox option (located by EXACT label text) to the desired state.
  async setOptionChecked(label, desired) {
    const option = this.page.getByText(label, { exact: true }).first();
    if ((await option.count().catch(() => 0)) === 0) return; // option not present
    // Find an associated checkbox to read state; fall back to clicking the label.
    const box = option.locator('xpath=ancestor-or-self::*[1]//input[@type="checkbox"]').first();
    let current = null;
    try {
      if ((await box.count()) > 0) current = await box.isChecked();
    } catch {
      current = null;
    }
    if (current === desired) return;
    await option.click({ timeout: 2000 }).catch(() => {});
    log.debug(`Status option "${label}" -> ${desired ? 'checked' : 'unchecked'}`);
  }

  async applyFilter() {
    const apply = await this.firstExisting(sel.requests.filterApplyButton);
    if (!apply) {
      log.warn('Filter apply button not found — relying on default view.');
      return;
    }
    await apply.click();
    await this.page.waitForTimeout(2500);
  }

  // --- listing --------------------------------------------------------------

  async listMatchingBookings() {
    const today = todayISOInTz(config.tz);
    // Earliest creation date in scope = today minus LOOKBACK_DAYS.
    const cutoff = dateMinusDaysISO(config.tz, config.lookbackDays);

    // Pull each row's flat text + its STATUS label in one pass. The status is the
    // text just before "Room status" in the row's status cell (e.g. the cell reads
    // "Confirmed Room status : New" -> status = "Confirmed"). Reading it straight
    // from the row makes status filtering reliable and independent of the fragile
    // Status filter dropdown.
    const rowsData = await this.page
      .locator(sel.requests.resultRows)
      .evaluateAll((trs) =>
        trs.map((tr) => {
          const text = (tr.innerText || '').replace(/\s+/g, ' ').trim();
          const statusCell = Array.from(tr.querySelectorAll('td')).find((td) =>
            /Room status/i.test(td.innerText)
          );
          const status = statusCell
            ? statusCell.innerText.split(/Room status/i)[0].replace(/\s+/g, ' ').trim()
            : null;
          return { text, status };
        })
      )
      .catch(() => []);

    log.info(`Scanning ${rowsData.length} result row(s)…`);
    const out = [];

    for (const row of rowsData) {
      const flat = row.text;
      if (!flat) continue;

      const idMatch = flat.match(/\b(\d{5})\b/); // booking id badge (5 digits)
      const dateMatch = flat.match(/(\d{2}\.\d{2}\.\d{4})/); // first = creation (request) date
      if (!idMatch || !dateMatch) continue;

      // Country (from the "State" column text).
      const country = COUNTRY_RE.find((c) => c.re.test(flat));
      if (!country) continue;

      // Creation date must be within the last LOOKBACK_DAYS days (ONLY_TODAY=true).
      const iso = ddmmyyyyToISO(dateMatch[1]);
      if (config.onlyToday && (!iso || iso < cutoff)) continue;

      // Status must EXACTLY match one of the target statuses (e.g. "Confirmed",
      // "Confirmed Print"). This excludes "In Work", "Not Confirmed", etc.
      if (!row.status || !config.targetStatuses.includes(row.status)) continue;

      out.push({
        id: idMatch[1],
        country: country.name,
        status: row.status,
        dateISO: iso,
        dateRaw: dateMatch[1],
      });
    }

    log.info(
      `Matched ${out.length} booking(s): ${
        out.map((b) => `${b.id}[${b.status}]`).join(', ') || '—'
      }`
    );
    return out;
  }

  // Generic 4-country scan by CHECK-IN date, with pagination.
  // Replaces the old first-page-only, creation-date scan: that could only ever
  // see the ~50 newest bookings, so anything missed (e.g. during downtime) was
  // invisible forever. Filtering by check-in means an unasked upcoming trip
  // keeps showing up until it is handled. `createdFromISO` keeps the historical
  // backlog out of scope.
  async listUpcomingMatching({ statusIds, checkinFromDays, maxPages, createdFromISO }) {
    const fromISO = dateMinusDaysISO(config.tz, -Math.abs(Number(checkinFromDays) || 1));
    const [y, m, d] = fromISO.split('-');
    const checkinFrom = `${d}.${m}.${y}`;
    log.info(
      `Generic scan: check-in >= ${checkinFrom}, statuses [${statusIds.join(',')}], created >= ${createdFromISO || '—'}`
    );
    await this.applyBusFilter('', statusIds, checkinFrom);

    const out = [];
    const seen = new Set();
    let prevFirst = null;
    for (let page = 1; page <= maxPages; page++) {
      if (page > 1) await this.goToListPage(page);
      const rows = await this.scanRows();
      if (!rows.length) break;
      const firstId = (rows[0].text.match(/\b(\d{5})\b/) || [])[1] || null;
      if (firstId && firstId === prevFirst) break; // same page again -> no more pages
      prevFirst = firstId;
      for (const r of rows) {
        const idM = (r.text || '').match(/\b(\d{5})\b/);
        if (!idM) continue;
        const id = idM[1];
        if (seen.has(id)) continue;
        const country = COUNTRY_RE.find((c) => c.re.test(r.text || ''));
        if (!country) continue;
        // Same trap as the BG flow: the list no longer renders the status label,
        // so requiring it dropped every row. Check it only when present — the
        // server-side filter already restricts the list to statusIds 2,3.
        if (r.status && !config.targetStatuses.includes(r.status)) continue;
        const createdISO = ddmmyyyyToISO(r.bookingDate);
        if (createdFromISO && createdISO && createdISO < createdFromISO) continue;
        seen.add(id);
        out.push({
          id,
          country: country.name,
          status: r.status,
          dateISO: createdISO || '',
          dateRaw: r.bookingDate || '',
          transfer: rowHasTransfer(r), // true / false / null = cannot tell
          busCarrier: rowBusCarrier(r), // '' or 'Itravel' / 'E.Line Tour' / 'RIKI - A (Bus)'
        });
      }
    }
    log.info(
      `Matched ${out.length} booking(s): ${out.map((b) => `${b.id}[${b.status}]`).join(', ') || '—'}`
    );
    return out;
  }

  // --- chat -----------------------------------------------------------------

  // --- the orders journal: page or JSON (src/journal.js) ---------------------

  // Cookies of the browser session, no page involved.
  async journalJson(url) {
    const r = await this.context.request.get(url, { headers: { Accept: 'application/json' }, timeout: 90000 });
    return { status: r.status(), json: await r.json().catch(() => null) };
  }

  // Is the old list (its filter form) on the current page? Without it the account has the new journal.
  async hasListForm() {
    return (await this.page.locator(sel.requests.statusSelect).count().catch(() => 0)) > 0;
  }

  // The new journal is on: rows of the filter come from the JSON, scanRows() / goTo…Page() serve them page by page.
  async useJournal(filters, label, max = 1000) {
    if (!this.journalNoted) log.warn('[journal] no filter form on the list page (new journal version) — reading the journal JSON.');
    this.journalNoted = true;
    this.listRows = await readJournal((u) => this.journalJson(u), config.baseUrl, filters, { max });
    this.listPage = 1;
    log.info(`[journal] ${label}: ${this.listRows.length} row(s) from the JSON`);
  }

  // The old page is on: check its first page against the JSON, log one line. Never breaks the scan.
  async shadowJournal(filters, label, { keep, rows } = {}) {
    if (!config.journalShadow) return;
    try {
      const page = rows || (await this.scanRows());
      const json = await readJournal((u) => this.journalJson(u), config.baseUrl, filters, { max: LIST_PAGE + 15 });
      const r = compareRows(page, json, { keep });
      log[r.same ? 'info' : 'warn'](`[journal] ${label}: ${r.text}`);
    } catch (e) {
      log.warn(`[journal] ${label}: JSON not compared — ${e.message}`);
    }
  }

  // A page with the chat drawer. It is part of the site's layout; the list page is the usual one, the booking's own page
  // the reserve (in case the new journal comes without it).
  async openChatPage(id) {
    const ready = () =>
      this.page.evaluate(() => !!(window.EventBus && typeof window.EventBus.emit === 'function')).catch(() => false);
    if (/\/book\/bundle\/index/.test(this.page.url()) && (await ready())) return;
    await this.page.goto(config.requestsUrl, { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(1200);
    if (await ready()) return;
    log.warn(`${id}: no chat on the list page — opening it from the booking page.`);
    await this.page.goto(this.editUrl(id), { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(1500);
  }

  rowLocatorById(id) {
    return this.page.locator(sel.requests.resultRows).filter({ hasText: id }).first();
  }

  async chatPanelVisible() {
    const panel = await this.firstExisting(sel.chat.panel, { timeout: 800 });
    return panel ? panel.isVisible().catch(() => false) : false;
  }

  async openChat(id) {
    // The chat is a JS modal opened by emitting 'modal:chatbox:open' (the row's
    // a[onclick*="chatbox:open"] link does exactly this). It only renders on a page
    // where the chat bundle + window.EventBus are loaded — the requests LIST. The
    // Bulgaria flow visits the booking EDIT page first (openEdit -> page.goto), so
    // we must return to the list before opening; otherwise the composer never
    // renders and sendChatMessage throws "composer fields not found". (This — not
    // the CSS selectors — was the real cause of the Bulgaria failures.)
    await this.openChatPage(id);

    // Close any previous chat drawer first (it would shadow this booking's id).
    if (await this.chatPanelVisible()) {
      await this.page.keyboard.press('Escape').catch(() => {});
      await this.page.waitForTimeout(400);
    }

    // Preferred: open by emitting the event with the bundle id. Works regardless
    // of which list page the row is on (no pagination dependency).
    let opened = await this.page
      .evaluate((bundleId) => {
        if (window.EventBus && typeof window.EventBus.emit === 'function') {
          window.EventBus.emit('modal:chatbox:open', {
            locale: (window.I18n && window.I18n.locale) || 'uk',
            bundleId,
          });
          return true;
        }
        return false;
      }, Number(this.bundleIds.of(id)))
      .catch(() => false);

    // Fallback: click the row's chat link if the event bus was unavailable.
    if (!opened) {
      const row = this.rowLocatorById(id);
      const icon = row.locator(sel.requests.chatIconInRow).first();
      if ((await icon.count().catch(() => 0)) > 0) {
        await icon.click({ timeout: 4000 }).catch(() => {});
      }
    }

    // Wait for the drawer that mentions this booking id, then for the composer
    // textarea so the caller can compose immediately. (The drawer header is
    // "Оповіщення по заявці <id>" since the UI went Ukrainian; "request <id>" kept.)
    await this.page
      .getByText(new RegExp(`(?:request|заявці|заявке)\\s*(?:${id}|${this.bundleIds.of(id)})`, 'i'))
      .first()
      .waitFor({ timeout: 8000 })
      .catch(() => {});
    await this.firstExisting(sel.chat.textArea, { timeout: 4000 });
    await this.page.waitForTimeout(500);
    this.chatBundleId = String(id); // sendChatMessage posts to this booking
  }

  // ---- Fast reads (no navigation) -------------------------------------------
  // The chat drawer renders GET /book/bundle_notifies/chat-detail/<id> (JSON).
  // Reading it directly takes ~0.3 s instead of ~10 s (back to the list, open the
  // drawer, wait for it). Returns the messages as plain text (one per line block,
  // newest last), or null when the feed can't be read — the caller then opens
  // the drawer as before.
  async fetchChatNotifies(id) {
    const res = await this.page
      .evaluate(async (bundleId) => {
        try {
          const r = await fetch(`/book/bundle_notifies/chat-detail/${bundleId}`, {
            headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
            credentials: 'include',
          });
          if (!r.ok) return { error: `http ${r.status}` };
          const j = await r.json().catch(() => null);
          if (!j || !Array.isArray(j.notifies)) return { error: 'no notifies[] in response' };
          const toText = (html) => {
            if (!html) return '';
            const doc = new DOMParser().parseFromString(
              String(html).replace(/<br\s*\/?>/gi, '\n'),
              'text/html'
            );
            return (doc.body && doc.body.textContent) || '';
          };
          return {
            items: j.notifies.map((n) => ({
              text: [toText(n.title), toText(n.message)].filter(Boolean).join('\n'),
              createdAt: n.created_at || '',
              theme: n.message_theme == null ? '' : String(n.message_theme),
            })),
          };
        } catch (e) {
          return { error: String(e) };
        }
      }, Number(this.bundleIds.of(id)))
      .catch((e) => ({ error: String(e) }));
    if (!res || res.error) {
      log.warn(`[chat] ${id}: chat feed unreadable (${res && res.error}) — falling back to the drawer.`);
      return null;
    }
    return res.items;
  }

  async readChatTextFast(id) {
    if (!config.fastReads) return null;
    const items = await this.fetchChatNotifies(id);
    return items ? items.map((n) => n.text).join('\n') : null;
  }

  // Comment fields + the agent's Telephone straight from the edit page's HTML
  // (server-rendered; ~1 s fetch, no rendering). null when the fields are not in
  // the HTML (redirect to sign-in, layout change) — the caller uses openEdit().
  async readEditFieldsFast(id) {
    if (!config.fastReads) return null;
    const res = await this.page
      .evaluate(
        async ({ url, cu, ca }) => {
          try {
            const r = await fetch(url, { credentials: 'include' });
            if (!r.ok) return { error: `http ${r.status}` };
            const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
            const user = doc.querySelector(cu);
            const admin = doc.querySelector(ca);
            if (!user || !admin) return { error: 'comment fields not in the page HTML' };
            const tel = doc.querySelector('input[name="bundle[telephone]"]');
            // «Телефон туриста» of every passenger (one input per passenger row).
            const tourists = [...doc.querySelectorAll('input[name="passenger[][telephone]"]')].map(
              (e) => e.value || ''
            );
            // The agent's user card in the booking header: name, company, branch,
            // then the phone(s) printed right after the hidden #bundle_user_id.
            const u = doc.getElementById('bundle_user_id');
            let card = '';
            for (let n = u ? u.nextSibling : null; n; n = n.nextSibling) card += ` ${n.textContent || ''}`;
            return {
              user: user.value || '',
              admin: admin.value || '',
              telephone: tel ? tel.value || '' : '',
              tourists,
              card: card.replace(/\s+/g, ' ').trim(),
            };
          } catch (e) {
            return { error: String(e) };
          }
        },
        { url: this.editUrl(id), cu: sel.edit.commentUser, ca: sel.edit.commentAdmin }
      )
      .catch((e) => ({ error: String(e) }));
    if (!res || res.error) {
      log.warn(`[edit] ${id}: fast read failed (${res && res.error}) — opening the page.`);
      return null;
    }
    return res;
  }

  // Did a message that starts like `message` land in the booking's chat? true /
  // false, or null when the feed can't be read. Compared on letters and digits
  // only: the site prefixes "Повідомлення по заявці N", turns newlines into <br>
  // and may entity-encode quotes.
  async chatHasMessage(id, message) {
    const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const want = norm(message).slice(0, 60);
    if (!want) return null;
    const items = await this.fetchChatNotifies(id);
    if (!items) return null;
    return items.some((n) => norm(n.text).includes(want));
  }

  // The chat Send button does NOT fire under browser automation: every click is a
  // silent no-op (proved on the avia bot 2026-06-19; this bot logged "sent" for
  // weeks while nothing reached the chats). So post exactly what the working UI
  // posts: POST /book/bundle_notifies/create, multipart, CSRF token in a header.
  async postChatMessage({ bundleId, message, forAdmin, deptId, typeId }) {
    return this.page
      .evaluate(
        async ({ bundleId, message, forAdmin, deptId, typeId }) => {
          try {
            const fd = new FormData();
            fd.append('bundle_id', String(bundleId));
            fd.append('message', message);
            fd.append('for_admin', forAdmin ? 'true' : 'false');
            fd.append('type', String(typeId));
            fd.append('departament_id', String(deptId));
            fd.append('provider_id', '0');
            fd.append('remote_order', 'undefined');
            fd.append('reply_to_id', 'undefined');
            const tok = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
            const r = await fetch('/book/bundle_notifies/create', {
              method: 'POST',
              body: fd,
              credentials: 'include',
              headers: tok ? { 'X-CSRF-Token': tok } : {},
            });
            let txt = '';
            try {
              txt = (await r.text()).slice(0, 120);
            } catch (_) {}
            return { ok: r.ok, status: r.status, txt };
          } catch (e) {
            return { ok: false, status: 0, error: String(e) };
          }
        },
        { bundleId: this.bundleIds.of(bundleId), message, forAdmin, deptId, typeId }
      )
      .catch((e) => ({ ok: false, status: 0, error: String(e) }));
  }

  async closeChat(/* id */) {
    this.chatBundleId = null; // never post into a drawer we have closed
    // The chat is a modal — close via its close button or Escape. Do NOT click the
    // row icon again: that re-emits 'chatbox:open' and would just re-open the modal.
    const close = await this.firstExisting(sel.chat.closeButton, { timeout: 1000 });
    if (close) {
      await close.click({ timeout: 2000 }).catch(() => {});
    } else {
      await this.page.keyboard.press('Escape').catch(() => {});
    }
    await this.page.waitForTimeout(400);
  }

  async readChatText() {
    const panel = await this.firstExisting(sel.chat.panel, { timeout: 1500 });
    if (panel) return (await panel.innerText().catch(() => '')) || '';
    // Fallback: whole document (the request grid does not contain the Ukrainian
    // transfer phrases, so pattern-matching the body is acceptable here).
    return (await this.page.locator('body').innerText().catch(() => '')) || '';
  }

  // Panel-only chat text (NEVER the whole page) — used for phone extraction so we
  // don't grab numbers from the request grid / page chrome.
  async readChatPanelText() {
    const panel = await this.firstExisting(sel.chat.panel, { timeout: 1500 });
    return panel ? (await panel.innerText().catch(() => '')) || '' : '';
  }

  async chatAlreadyRequested() {
    const text = await this.readChatText();
    return ALREADY_SENT_PATTERNS.some((re) => re.test(text));
  }

  // Compose and send a message in the currently-open chat modal. Returns true on success.
  // The composer is a JS modal: the department <select> is present first; the SUBJECT
  // <select> renders only AFTER a department is chosen; Send enables once department +
  // subject + text are all set. "To everyone" is the default recipient.
  async sendChatMessage({ department, subject, text, audience = 'everyone', fallbackText, bundleId }) {
    const targetId = String(bundleId || this.chatBundleId || '');
    if (!targetId) throw new Error('sendChatMessage: no booking id (open the chat first).');
    const dept = await this.firstExisting(sel.chat.departmentSelect, { timeout: 6000 });
    const area = await this.firstExisting(sel.chat.textArea, { timeout: 3000 });
    if (!dept || !area) {
      await this.screenshot('composer-not-found');
      throw new Error('Chat composer fields not found — verify sel.chat.* selectors.');
    }

    // 1) Choose the department — this causes the subject <select> to render.
    await dept.selectOption({ label: department }).catch(async () => {
      await dept.selectOption({ label: new RegExp(department, 'i') });
    });

    // 2) Wait for the subject <select> to appear, then choose the subject.
    const subj = await this.firstExisting(sel.chat.subjectSelect, { timeout: 6000 });
    if (!subj) {
      await this.screenshot('composer-subject-not-found');
      throw new Error(
        'Subject select did not appear after choosing department — verify sel.chat.subjectSelect.'
      );
    }
    await subj.selectOption({ label: subject }).catch(async () => {
      await subj.selectOption({ label: new RegExp(subject, 'i') });
    });
    // Some subjects' onChange auto-fills OR CLEARS the textarea asynchronously
    // (e.g. subject "Попередження автобусній заявці" clears it). Let that settle
    // BEFORE we fill, then fill with retries so a late clear can't clobber us.
    await this.page.waitForTimeout(1500);

    // 3) Set the message text.
    const desired = (text || fallbackText || '').toString();
    await area.click().catch(() => {});
    if (desired) {
      for (let i = 0; i < 3; i++) {
        await area.fill('');
        await area.fill(desired);
        await this.page.waitForTimeout(350);
        if (((await area.inputValue().catch(() => '')) || '').trim() === desired.trim()) break;
      }
    } else {
      const cur = (await area.inputValue().catch(() => '')) || '';
      if (!cur.trim() && fallbackText) await area.fill(fallbackText);
    }
    // Never send (and never mark "sent") with an empty composer.
    const beforeSend = (await area.inputValue().catch(() => '')) || '';
    if (!beforeSend.trim()) {
      await this.screenshot('composer-empty-before-send');
      throw new Error('Composer text empty before send — aborting (not marking sent).');
    }

    // 4) Transmit. The UI Send button never fires under automation (see
    //    postChatMessage), so read the ids the composer resolved for the chosen
    //    department/subject and post the composed text directly. The recipient
    //    toggle is not clicked any more: for_admin carries it.
    const deptId = (await dept.evaluate((el) => el.value).catch(() => '')) || '';
    const typeId = (await subj.evaluate((el) => el.value).catch(() => '')) || '';
    if (!deptId || !typeId) {
      await this.screenshot('composer-missing-ids');
      throw new Error(
        `Chat send: department/subject id not resolved (dept=${deptId || '-'} type=${typeId || '-'}) — not sent.`
      );
    }
    const res = await this.postChatMessage({
      bundleId: targetId,
      message: beforeSend,
      forAdmin: audience === 'administrators',
      deptId,
      typeId,
    });
    log.info(
      `[chat] POST create -> status=${res.status} ok=${res.ok}${res.error ? ` err=${res.error}` : ''} ` +
        `(bundle=${targetId} dept=${deptId} type=${typeId})`
    );
    if (!res.ok) {
      await this.screenshot('chat-post-failed');
      throw new Error(`Chat send failed: POST /book/bundle_notifies/create -> ${res.status} ${res.error || res.txt || ''}`.trim());
    }
    // 5) Confirm it is really in the chat — "sent" must never again mean "clicked".
    let landed = await this.chatHasMessage(targetId, beforeSend);
    if (landed === false) {
      await this.page.waitForTimeout(2000);
      landed = await this.chatHasMessage(targetId, beforeSend);
    }
    if (landed === false) {
      throw new Error('Chat send: POST returned OK but the message is not in the chat feed — not marking sent.');
    }
    if (landed === null) log.warn(`[chat] ${targetId}: sent (POST ${res.status}), but the chat feed could not be re-read to confirm.`);
    return true;
  }

  // Generic transfer-phone message (existing 4-country workflow).
  async sendMessage() {
    return this.sendChatMessage({
      department: config.message.department,
      subject: config.message.subject,
      text: config.message.text,
      audience: config.message.audience,
    });
  }

  // ---- Booking edit page: comment fields ----

  editUrl(id) {
    return `${config.baseUrl}/book/bundle/edit/${id}`;
  }

  async openEdit(id) {
    await this.page.goto(this.editUrl(id), { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(2500);
  }

  async readComments() {
    const get = async (s) => {
      const loc = this.page.locator(s).first();
      if ((await loc.count().catch(() => 0)) === 0) return '';
      return (await loc.inputValue().catch(() => '')) || '';
    };
    return { user: await get(sel.edit.commentUser), admin: await get(sel.edit.commentAdmin) };
  }

  // The booking "Telephone" field holds the TRAVEL AGENT's number, never the
  // tourist's — callers EXCLUDE it from any phone they use.
  async readAgentPhone() {
    const loc = this.page.locator('input[name="bundle[telephone]"]').first();
    if ((await loc.count().catch(() => 0)) === 0) return '';
    return (await loc.inputValue().catch(() => '')) || '';
  }

  // «Телефон туриста» of every passenger, from the opened edit page (slow path).
  async readTouristPhones() {
    const loc = this.page.locator('input[name="passenger[][telephone]"]');
    const n = await loc.count().catch(() => 0);
    const out = [];
    for (let i = 0; i < n; i++) out.push((await loc.nth(i).inputValue().catch(() => '')) || '');
    return out;
  }

  // Phone(s) on the agent's user card in the booking header (slow path).
  async readAgentCardText() {
    return this.page
      .evaluate(() => {
        const u = document.getElementById('bundle_user_id');
        let card = '';
        for (let n = u ? u.nextSibling : null; n; n = n.nextSibling) card += ` ${n.textContent || ''}`;
        return card.replace(/\s+/g, ' ').trim();
      })
      .catch(() => '');
  }

  // Read every passenger's Nationality (select[name="passenger[][nationality]"]).
  // Values are country names, value === label ("UKRAINE" / "RUSSIA" / "BELARUS").
  // The Passengers section can load collapsed — if no select is present yet, click
  // "All sections" to render it, then read.
  async readNationalities() {
    const q = 'select[name="passenger[][nationality]"]';
    let n = await this.page.locator(q).count().catch(() => 0);
    if (n === 0) {
      const all = this.page.getByText('All sections', { exact: true }).first();
      if ((await all.count().catch(() => 0)) > 0) {
        await all.click().catch(() => {});
        await this.page.waitForTimeout(1200);
      }
      n = await this.page.locator(q).count().catch(() => 0);
    }
    const out = [];
    for (let i = 0; i < n; i++) {
      out.push(((await this.page.locator(q).nth(i).inputValue().catch(() => '')) || '').trim());
    }
    return out;
  }

  // Append the phone string to BOTH comment fields (if absent), then save.
  async appendPhonesToComments(phones, { dryRun }) {
    const phoneStr = phones.join(' ');
    const cur = await this.readComments();
    const merge = (e) => (e && e.includes(phoneStr) ? e : e ? `${e} ${phoneStr}` : phoneStr);
    const next = { user: merge(cur.user), admin: merge(cur.admin) };
    if (dryRun) return { ...next, saved: false };
    const fill = async (s, v) => {
      const loc = this.page.locator(s).first();
      if ((await loc.count().catch(() => 0)) > 0) await loc.fill(v).catch(() => {});
    };
    await fill(sel.edit.commentUser, next.user);
    await fill(sel.edit.commentAdmin, next.admin);
    const save = this.page
      .locator(sel.edit.saveButton)
      .filter({ hasText: /Save|Зберегти/i })
      .first();
    if ((await save.count().catch(() => 0)) > 0) await save.click().catch(() => {});
    await this.page.waitForTimeout(1500);
    return { ...next, saved: true };
  }

  // ---- List scanning / pagination (Bulgaria workflow) ----

  // Apply the TravelON list filter for ONE Bulgaria transfer supplier: filter by
  // supplier (partner_id) + status, and CLEAR every date filter (booking date is
  // irrelevant — we filter CHECK-IN client-side). The filter is a POST form whose
  // state persists in the session, so subsequent ?page=N GETs stay filtered.
  async applyBulgariaSupplierFilter(partnerId, statusIds) {
    this.listRows = null;
    await this.page.goto(config.requestsUrl, { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(1500);
    const filters = { partner_id: partnerId, status_ids: statusIds };
    const label = `partner ${partnerId || 'any'}, any dates`;
    if (!(await this.hasListForm())) {
      await this.useJournal(filters, label);
      return;
    }
    // Submit the POST filter form and WAIT for the resulting navigation, so the
    // next scanRows() reads the FILTERED list (not the pre-submit page).
    await Promise.all([
      this.page
        .waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 })
        .catch(() => {}),
      this.page.evaluate(
        ({ partnerId, statusIds }) => {
          const form =
            document.querySelector('form[action="/book/bundle/index"]') ||
            document.querySelector('form');
          if (!form) return;
          const partner = form.querySelector('select[name="filter[partner_id]"]');
          if (partner) partner.value = partnerId;
          const st = form.querySelector('select[name="filter[status_ids][]"]');
          if (st)
            Array.from(st.options).forEach((o) => (o.selected = statusIds.includes(o.value)));
          const mkt = form.querySelector('select[name="filter[market_state_ids][]"]');
          if (mkt) Array.from(mkt.options).forEach((o) => (o.selected = false));
          const sv = form.querySelector('[name="filter[search]"]');
          if (sv) sv.value = '';
          [
            'filter[from_order]',
            'filter[to_order]',
            'filter[from_entry]',
            'filter[to_entry]',
            'filter[from_exit]',
            'filter[to_exit]',
          ].forEach((n) => {
            const el = form.querySelector(`[name="${n}"]`);
            if (el) el.value = '';
          });
          form.submit();
        },
        { partnerId, statusIds }
      ),
    ]);
    await this.page.waitForTimeout(2500);
    await this.shadowJournal(filters, label);
  }

  // Bus-warning filter: like applyBulgariaSupplierFilter but restrict CHECK-IN to
  // `checkinFrom` (DD.MM.YYYY) onwards, so only upcoming trips come back.
  async applyBusFilter(partnerId, statusIds, checkinFrom) {
    this.listRows = null;
    await this.page.goto(config.requestsUrl, { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(1500);
    const filters = { partner_id: partnerId, status_ids: statusIds, from_entry: checkinFrom };
    // The old page ignores a range with one end only and lists the supplier's whole history (30.12.2026: the bot paged
    // through it every hour), so a supplier's list gets both ends, as the JSON does. The scan without a supplier stays
    // as it was: it has always read the newest orders whatever their check-in, and its callers filter the dates.
    const checkinTo = partnerId ? range({ from_entry: checkinFrom }).to_entry || '' : '';
    const label = `partner ${partnerId || 'any'}, check-in >= ${checkinFrom}`;
    if (!(await this.hasListForm())) {
      await this.useJournal(filters, label);
      return;
    }
    await Promise.all([
      this.page
        .waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 })
        .catch(() => {}),
      this.page.evaluate(
        ({ partnerId, statusIds, checkinFrom, checkinTo }) => {
          const form =
            document.querySelector('form[action="/book/bundle/index"]') ||
            document.querySelector('form');
          if (!form) return;
          const partner = form.querySelector('select[name="filter[partner_id]"]');
          if (partner) partner.value = partnerId;
          const st = form.querySelector('select[name="filter[status_ids][]"]');
          if (st)
            Array.from(st.options).forEach((o) => (o.selected = statusIds.includes(o.value)));
          const mkt = form.querySelector('select[name="filter[market_state_ids][]"]');
          if (mkt) Array.from(mkt.options).forEach((o) => (o.selected = false));
          const sv = form.querySelector('[name="filter[search]"]');
          if (sv) sv.value = '';
          const fe = form.querySelector('[name="filter[from_entry]"]');
          if (fe) fe.value = checkinFrom;
          ['filter[from_order]', 'filter[to_order]', 'filter[to_entry]', 'filter[from_exit]', 'filter[to_exit]'].forEach(
            (n) => {
              const el = form.querySelector(`[name="${n}"]`);
              if (el) el.value = '';
            }
          );
          const te = form.querySelector('[name="filter[to_entry]"]');
          if (te) te.value = checkinTo;
          form.submit();
        },
        { partnerId, statusIds, checkinFrom, checkinTo }
      ),
    ]);
    await this.page.waitForTimeout(2500);
    await this.shadowJournal(filters, label);
  }

  // Page N of the applied filter (the filter lives in the server session, or in listRows for the JSON).
  async goToListPage(n) {
    if (this.listRows) {
      this.listPage = n;
      return;
    }
    await this.page.goto(`${config.requestsUrl}?page=${n}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await this.page.waitForTimeout(2000);
  }

  async scanRows() {
    if (this.listRows)
      return this.bundleIds.learn(this.listRows.slice((this.listPage - 1) * LIST_PAGE, this.listPage * LIST_PAGE));
    const rows = await this.page
      .locator(sel.requests.resultRows)
      .evaluateAll((trs) =>
        trs.map((tr) => {
          const norm = (x) => (x || '').replace(/\s+/g, ' ').trim();
          const text = norm(tr.innerText);
          const statusCell = Array.from(tr.querySelectorAll('td')).find((td) =>
            /Room status/i.test(td.innerText)
          );
          const status = statusCell
            ? statusCell.innerText.split(/Room status/i)[0].replace(/\s+/g, ' ').trim()
            : null;
          // "Date of check in" (date of entry) is column index 10 among the row's
          // DIRECT cells. Nested sub-rows have fewer cells -> checkin stays ''.
          const cells = Array.from(tr.children);
          const cm = cells[10] ? norm(cells[10].innerText).match(/\d{2}\.\d{2}\.\d{4}/) : null;
          const checkin = cm ? cm[0] : '';
          // "Date of request" (booking date) is column index 6.
          const bm = cells[6] ? norm(cells[6].innerText).match(/\d{2}\.\d{2}\.\d{4}/) : null;
          const bookingDate = bm ? bm[0] : '';
          // "Date of departure" (tour start) cell holds the transport schedule with
          // a TIME RANGE, e.g. "03.07.2026 07:00 - 12:00". Identify that cell by the
          // time-range pattern (so a shifted column index can't grab a wrong date),
          // then take its FIRST date = the outbound departure (tour start).
          const depCell = cells.find(
            (td) =>
              /\d{2}\.\d{2}\.\d{4}/.test(td.innerText || '') &&
              /\d{1,2}:\d{2}\s*[-\u2013\u2014]\s*\d{1,2}:\d{2}/.test(td.innerText || '')
          );
          const dpm = depCell ? norm(depCell.innerText).match(/\d{2}\.\d{2}\.\d{4}/) : null;
          const departure = dpm ? dpm[0] : '';
          // Providers column: one line per module ("Transfer: Itravel"), rendered
          // EMPTY when the booking has no such module. A row without the line (a
          // child booking shows just "-") has no transfer either — as long as the
          // page still renders these lines at all; if it does not, the markup has
          // changed and we cannot tell (null).
          const tLine = tr.querySelector('.provider_info_line.transfer');
          const transfer = tLine
            ? norm(tLine.textContent)
            : document.querySelector('.provider_info_line')
              ? ''
              : null;
          const bid = tr.querySelector('input[name="bundle_ids[]"]');
          return { text, status, checkin, bookingDate, departure, transfer, ...(bid ? { bundleId: bid.value } : {}) };
        })
      )
      .catch(() => []);
    return this.bundleIds.learn(rows);
  }

  async goToNextPage() {
    const next = this.page
      .locator(
        'a[rel="next"], li.next:not(.disabled) a, .pagination a:has-text("›"), .pagination a:has-text("»"), a:has-text("Next")'
      )
      .first();
    if ((await next.count().catch(() => 0)) === 0) return false;
    await next.click().catch(() => {});
    await this.page.waitForTimeout(2000);
    return true;
  }
}
