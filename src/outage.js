// Long-outage alert (06.12.2026).
//
// Why: the Itravel cabinet refused the bot's login from 20.11.2026 (403, then the
// adm.tools «Перевірка безпеки», 429) and every hourly cycle skipped it — 91
// bookings without a message by 06.12, and nobody knew: the summary only goes to
// the Railway log and the sheet. Now a problem that has been there in every
// cycle for OUTAGE_ALERT_HOURS (24 h) is sent to Telegram once per Kyiv day
// («Помилки й технічне» of Bot-сад by default), and «відновилось» once when it
// is gone.
//
// A problem is { key, text }: the key says WHAT is broken (stable between
// cycles), the text — the latest details. The state lives in DATA_DIR
// (outages.json, the service volume), so it survives the cron restarts.
// OUTAGE_MUTE=key1,key2 — known problems we do not want to be reminded of.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { log } from './logger.js';

const HOUR = 3600 * 1000;

export function kyivDay(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(d);
}

function kyivStamp(iso) {
  return new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(new Date(iso));
}

function duration(ms) {
  const h = Math.floor(ms / HOUR);
  return h >= 48 ? `${Math.floor(h / 24)} дн` : `${h} год`;
}

// Problems of one finished cycle (an interrupted one is not passed here).
export function problemsOf(summary) {
  const out = [];
  const cycle = (summary.errors || []).find((e) => String(e).startsWith('cycle:'));
  if (cycle) out.push({ key: 'cycle', text: `цикл падає: ${String(cycle).slice(7, 220)}` });
  const bg = summary.bulgaria;
  if (bg && bg.itravelDown) {
    const n = (bg.itravelSkipped || []).length;
    out.push({
      key: 'itravel',
      text: `Itravel: вхід у кабінет не вдається (${String(bg.itravelDown).slice(0, 160)}); без повідомлення ${n} заявок`,
    });
  }
  const bookingErrors = [...(cycle ? [] : summary.errors || []), ...((bg && bg.errors) || [])].filter(
    (e) => !String(e).startsWith('cycle:') && !/Itravel message failed: \[Itravel\] Login/i.test(String(e))
  );
  if (bookingErrors.length) {
    out.push({ key: 'errors', text: `помилки в заявках (${bookingErrors.length}), напр.: ${String(bookingErrors[0]).slice(0, 200)}` });
  }
  return out;
}

async function readState(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

async function writeState(file, state) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tmp, file);
}

export function alertEnabled(cfg = config.outage) {
  return Boolean(cfg && cfg.token && cfg.chatId);
}

export async function sendAlert(text, cfg = config.outage) {
  if (!alertEnabled(cfg)) return false;
  const body = { chat_id: cfg.chatId, text, disable_web_page_preview: true };
  if (cfg.threadId) body.message_thread_id = Number(cfg.threadId);
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      log.warn('[outage] Telegram alert failed:', res.status, (await res.text()).slice(0, 200));
      return false;
    }
    return true;
  } catch (err) {
    log.warn('[outage] Telegram alert error:', err.message);
    return false;
  }
}

// Pure state step (tested): returns { state, messages } for this cycle.
export function step(prev, problems, { now = new Date(), afterHours = 24, mute = [], bot = 'travelon-transfer-bot' } = {}) {
  const state = {};
  const messages = [];
  const today = kyivDay(now);
  const seen = new Set();
  for (const p of problems) {
    seen.add(p.key);
    const old = prev[p.key];
    const cur = { since: old ? old.since : now.toISOString(), text: p.text, alertedDay: old ? old.alertedDay || '' : '' };
    const age = now - new Date(cur.since);
    if (age >= afterHours * HOUR && cur.alertedDay !== today && !mute.includes(p.key)) {
      messages.push({
        key: p.key,
        kind: 'down',
        text: `⚠️ ${bot}: ${p.text}\nТриває з ${kyivStamp(cur.since)} (${duration(age)}). Нагадаю завтра, якщо не мине.`,
      });
      cur.alertedDay = today;
    }
    state[p.key] = cur;
  }
  for (const [key, old] of Object.entries(prev)) {
    if (seen.has(key)) continue;
    if (old.alertedDay && !mute.includes(key)) {
      messages.push({ key, kind: 'up', text: `✅ ${bot}: відновилось — ${old.text.split(':')[0]} (було з ${kyivStamp(old.since)}).` });
    }
  }
  return { state, messages };
}

export async function trackOutages(summary, { now = new Date(), send = sendAlert, cfg = config.outage } = {}) {
  const file = path.join(config.dataDir, 'outages.json');
  try {
    const prev = await readState(file);
    const { state, messages } = step(prev, problemsOf(summary), {
      now, afterHours: cfg.afterHours, mute: cfg.mute,
    });
    for (const m of messages) {
      const ok = alertEnabled(cfg) ? await send(m.text, cfg) : false;
      log.info(`[outage] ${m.kind} ${m.key}: ${ok ? 'alert sent' : 'alert NOT sent (no ALERT_TG_* or Telegram error)'}`);
      // Not sent -> try again next cycle (the day mark is the «already told» flag).
      if (!ok && m.kind === 'down' && state[m.key]) state[m.key].alertedDay = '';
    }
    const open = Object.entries(state).map(([k, v]) => `${k} з ${kyivStamp(v.since)}`);
    if (open.length) log.info(`[outage] open: ${open.join('; ')}`);
    await writeState(file, state);
  } catch (err) {
    log.warn('[outage] tracking failed (continuing):', err.message);
  }
}
