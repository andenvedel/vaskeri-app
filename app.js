'use strict';

const NTFY = 'https://ntfy.sh';
// Vores egen server (push_api.py) er appens eneste indgang: kalender, booking, maskiner, styring, status
// og push. Telefonen kender hverken e-vaskeri-login eller tokens. Kodeordet er appens login; det kan også
// komme fra et opsætningslink, der ender på #server=<kodeord>.
const SERVER = 'https://vasketid.duckdns.org';
// Service workeren kan ikke læse localStorage, så kodeordet lægges også her til knapperne i notifikationer.
const CONFIG_CACHE = 'vasketider-config';
// Vaskeriet appen åbner på, og som notifikationerne handler om.
const HOME_CALENDAR_ID = 4;
const RETURN_OK = 100;
const WEEKDAYS = ['søn', 'man', 'tir', 'ons', 'tor', 'fre', 'lør'];
// Appen erklærer linktypen evaskeri://. Kun pakkenavnet åbner Google Play i stedet.
const E_VASKERI_APP = 'intent://open#Intent;scheme=evaskeri;package=dk.nortec.elaundry;end';
// Serveren opdaterer selv kun hvert par minutter, så oftere giver ingen nye tal.
const LIVE_MIN_GAP_MS = 2 * 60 * 1000;
const LIVE_TICK_MS = 1000;
// Telefonen tæller selv sekunderne ned, så maskinen behøver kun at rette uret en gang imellem.
const LIVE_SYNC_MS = 30 * 1000;
// Maskinens værdi for "ingen resttid", fx når programmet ikke er startet.
const NO_REMAINING_TIME = 2147483647;
const MACHINE_KIND = { Fri: 'free', Optaget: 'busy', Reserveret: 'reserved', Færdig: 'done', 'Offline.': 'offline', Offline: 'offline' };
// Maskinens egen statustekst, den e-vaskeris app viser. Oversigten siger fx "Fri", selvom vaskeriet har
// lukket. Der findes ingen liste over alle tekster, så en ukendt tekst vises, som den er.
// Set indtil videre: FRI, OPTAGET, RESERVERET, FÆRDIG, LUKKET.
const MACHINE_TEXT = { FRI: 'free', OPTAGET: 'busy', RESERVERET: 'reserved', FÆRDIG: 'done', LUKKET: 'closed' };
// En reserveret maskine kan startes, når din egen tid starter inden for så mange minutter.
const RESERVED_FOR_YOU_MINUTES = 60;
// Maskinens egen tekst er afkortet til displayet her ("Centri-").
const PHASE_TEXT = { Washer_Process_Spin: 'Centrifugering' };
const MONTHS = [
  'januar', 'februar', 'marts', 'april', 'maj', 'juni', 'juli',
  'august', 'september', 'oktober', 'november', 'december',
];
const SETTING_WEEKDAYS = ['man', 'tir', 'ons', 'tor', 'fre', 'lør', 'søn'];
const ALL_WEEKDAYS = SETTING_WEEKDAYS.join(',');
const SLOT_STARTS = ['07:30', '10:00', '12:30', '15:00', '17:30'];
// Samme navne og standardværdier som tjekkets .env, så de kan sendes direkte.
const DEFAULT_SETTINGS = {
  NOTIFY_ENABLED: 'true',
  NOTIFY_MAX_DAYS_AHEAD: '21',
  NOTIFY_URGENT_DAYS: '3',
  NOTIFY_MIN_LEAD_MINUTES: '30',
  NOTIFY_WEEKDAYS: ALL_WEEKDAYS,
  NOTIFY_EARLIEST_START: '',
  NOTIFY_LATEST_START: '',
  QUIET_START: '22:00',
  QUIET_END: '07:00',
  NOTIFY_NIGHT_DAYS: '2',
  WASH_PAUSE_DAYS: '10',
  NOTIFY_MACHINE_DONE: 'false',
  NOTIFY_MACHINE_ALMOST_DONE_MINUTES: '0',
  NOTIFY_BOOKING_REMINDER_MINUTES: '0',
  AUTOBOOK_ENABLED: 'false',
  AUTOBOOK_MAX_DAYS_AHEAD: '7',
  AUTOBOOK_WEEKDAYS: ALL_WEEKDAYS,
  AUTOBOOK_EARLIEST_START: '',
  AUTOBOOK_LATEST_START: '',
  AUTOBOOK_KEEP_FREE: '1',
  PREBOOK_RULE_ENABLED: 'false',
  PREBOOK_RULE_MAX_DAYS_AHEAD: '14',
  PREBOOK_RULE_WEEKDAYS: ALL_WEEKDAYS,
  PREBOOK_RULE_EARLIEST_START: '',
  PREBOOK_RULE_LATEST_START: '',
};

const $ = (id) => document.getElementById(id);
const saved = JSON.parse(localStorage.getItem('vaskeri') || '{}');
const save = () => localStorage.setItem('vaskeri', JSON.stringify(saved));

let view = { days: [], remaining: 0, place: '' };
let daysShown = 31;
let calendarId = saved.startLaundry || HOME_CALENDAR_ID;
let loading = false;
let refreshAgain = false;
let balance = null;
let bookings = [];
let running = new Set();
let live = null;
let liveFetched = 0;
let liveSynced = 0;

class LoginRejected extends Error {}

const pad = (n) => String(n).padStart(2, '0');
const clock = (minutes) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
const localDate = (iso) => new Date(`${iso}T00:00:00`);
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const shortDate = (iso) => { const d = localDate(iso); return `${d.getDate()}/${d.getMonth() + 1}`; };
const addDays = (d, n) => { const r = new Date(d); r.setDate(r.getDate() + n); return r; };

function isoWeek(date) {
  const d = new Date(date);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const firstThursday = new Date(d.getFullYear(), 0, 4);
  return 1 + Math.round(((d - firstThursday) / 86400000 - 3 + ((firstThursday.getDay() + 6) % 7)) / 7);
}

function slotKind(turn) {
  if (turn.Type === 7 || (turn.Occupied || []).includes(7)) return 'mine';
  if (turn.Type === 0) return 'free';
  if (turn.Type === 5) return 'max';
  if (turn.Type === 3) return 'past';
  return 'taken';
}

function parseCalendar(data) {
  const section = data.Sections[0];
  const raw = section.Rows[0].Calendar;
  const days = raw.Days.map((day) => {
    let minutes = raw.Start;
    const slots = day.Turns.map((turn, index) => {
      const crop = Math.min(turn.Crop, 0);
      const start = minutes + crop;
      minutes += turn.Duration + crop;
      return {
        index, start: clock(start), end: clock(start + turn.Duration),
        kind: slotKind(turn),
        // Én værdi pr. maskine i samme rækkefølge som units: 0 fri, 7 din, ellers en andens.
        occupied: turn.Occupied || null,
      };
    });
    return { date: day.Date.slice(0, 10), slots };
  });
  return {
    days, remaining: raw.Remaning, place: section.Title || 'Vasketider',
    units: (raw.Units || []).map((unit) => unit.Text),
  };
}

async function fetchCalendar() {
  const requested = calendarId;
  const data = await server(`/api/calendar?id=${requested}&days=${daysShown}`);
  if (data.Return !== RETURN_OK) throw new Error('Kalenderen kunne ikke hentes');
  const calendar = parseCalendar(data);
  if (requested === calendarId) view = calendar;
  return calendar;
}

async function loadLaundries() {
  if (saved.laundries?.length) return;
  saved.laundries = await server('/api/laundries');
  save();
}

// Svaret har dag og måned, men intet år. En dato der er passeret, må høre til næste år.
function bookingDate(day, month) {
  const now = new Date();
  const index = MONTHS.indexOf(String(month).toLowerCase());
  if (index < 0) return null;
  const date = new Date(now.getFullYear(), index, day);
  if (isoDate(date) < isoDate(now)) date.setFullYear(now.getFullYear() + 1);
  return isoDate(date);
}

const shortMachine = (text) => tidyRange(text.replace('Vaskemaskine', 'Vask').replace('Tørretumbler', 'Tørre'));

// e-vaskeri skriver både "Vask 1 - 3" og "Vask 1-3"; appen bruger altid en tankestreg uden mellemrum.
const tidyRange = (text) => text.replace(/(\d)\s*-\s*(\d)/g, '$1–$2');

function machineList(names) {
  if (names.length === 1) return shortMachine(names[0]);
  const prefix = /^\D*/.exec(shortMachine(names[0]))[0];
  return tidyRange(prefix + names.map((name) => name.replace(/^\D*/, '')).join(', '));
}

// Book.Session sletter tiden, hvis det sendes, så det læses aldrig. En tid i gang står
// her med én række pr. maskine, så de samles til én booking.
function parseBookings(sections) {
  const merged = new Map();
  for (const section of sections) {
    for (const { Book: book } of section.Rows || []) {
      const infos = book?.Infos || [];
      const time = /(\d\d:\d\d) - (\d\d:\d\d)/.exec(infos.join(' '));
      const date = book && bookingDate(book.Day, book.Month);
      if (!time || !date) continue;
      const place = section.Description?.[0] || '';
      const key = `${place}|${date}|${time[1]}`;
      if (!merged.has(key)) merged.set(key, { place, date, start: time[1], end: time[2], names: [] });
      merged.get(key).names.push(...infos.filter((info) => !info.startsWith('kl.')));
    }
  }
  return [...merged.values()]
    .map(({ names, ...booking }) => ({ ...booking, machines: machineList(names) }))
    .sort((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`));
}

function parseRunning(sections) {
  return new Set(sections.filter((section) => section.Name === 'Live4').flatMap((section) => (
    section.Rows.flatMap((row) => row.Units || []).map((unit) => `${section.Description?.[0]}|${unit.Text}`)
  )));
}

// Forsiden er rar at have, men må aldrig forhindre kalenderen i at blive vist.
async function loadHome() {
  try {
    const data = await server('/api/home');
    if (data.Return !== RETURN_OK) return;
    const section = data.Sections.find((s) => s.Name === 'Saldo');
    balance = section?.Rows[0]?.Columns2?.Cells[1] || null;
    bookings = parseBookings(data.Sections);
    running = parseRunning(data.Sections);
  } catch {
    balance = null;
  }
}

function isActive(booking) {
  const now = new Date();
  const time = clock(now.getHours() * 60 + now.getMinutes());
  return booking.date === isoDate(now) && booking.start <= time && time < booking.end;
}

const bookingAt = (date, start) => bookings.find((booking) => (
  booking.place === view.place && booking.date === date && booking.start === start
));

function bookingRow(booking) {
  const active = isActive(booking);
  const row = el('button', active ? 'booking active' : 'booking');
  const when = dayText(booking.date);
  const where = booking.place === view.place ? booking.machines : `${booking.place} · ${booking.machines}`;
  row.append(el('strong', '', when), el('span', '', `${booking.start}–${booking.end}`), el('span', 'where', where));
  if (active) row.append(el('span', 'badge', 'I gang'));
  else if (isWishBooked(booking.place, booking.date, booking.start)) row.append(el('span', 'badge auto', 'Auto'));
  row.addEventListener('click', () => openBooking(booking));
  return row;
}

// Et ønske der ikke er booket endnu: stiplet og med "Ikke booket", så det aldrig ligner en booking.
function wishRowShort(wish) {
  const row = el('button', 'booking pre');
  if (wish.kind === 'slot') {
    const date = wish.slot.slice(0, 10);
    const start = wish.slot.slice(11);
    const end = view.place && calendarId === HOME_CALENDAR_ID
      ? view.days.find((d) => d.date === date)?.slots.find((s) => s.start === start)?.end : null;
    row.append(el('strong', '', dayText(date)), el('span', '', end ? `${start}–${end}` : start), el('span', 'where', 'ønske'));
  } else {
    row.append(el('strong', '', 'Ønske'), el('span', 'where', wishTitle(wish)));
  }
  row.append(el('span', 'badge', 'Ikke booket'));
  row.addEventListener('click', () => openWish(wish));
  return row;
}

// Over et døgn tælles kalenderdage, så det passer med "i morgen" lige under (38 timer er ikke "2 dage").
function untilText(minutes, date) {
  if (minutes < 60) return `om ${minutes} min`;
  if (minutes < 24 * 60) return `om ${Math.floor(minutes / 60)} t ${minutes % 60} min`;
  const days = Math.round((localDate(date) - localDate(isoDate(new Date()))) / 86400000);
  return `om ${days} ${days === 1 ? 'dag' : 'dage'}`;
}

function dayText(date) {
  const today = new Date();
  if (date === isoDate(today)) return 'i dag';
  if (date === isoDate(addDays(today, 1))) return 'i morgen';
  return `${WEEKDAYS[localDate(date).getDay()]} ${shortDate(date)}`;
}

// Forsidens bookinger dækker alle vaskerier, så den næste tid vises uanset det valgte vaskeri.
function nextBooking() {
  const now = new Date();
  return bookings.find((b) => `${b.date} ${b.end}` > `${isoDate(now)} ${clock(now.getHours() * 60 + now.getMinutes())}`);
}

function renderNext() {
  const box = $('nextBooking');
  if (!box) return;
  const next = nextBooking();
  box.hidden = !next;
  if (!next) return;
  const startsAt = new Date(`${next.date}T${next.start}:00`);
  const minutes = Math.ceil((startsAt - new Date()) / 60000);
  const where = next.place === view.place ? next.machines : `${next.place} · ${next.machines}`;
  const when = minutes <= 0 ? `I gang, slutter ${next.end}` : `${dayText(next.date)} ${next.start}–${next.end}`;
  const auto = isWishBooked(next.place, next.date, next.start) ? ' · booket efter dit ønske' : '';
  box.classList.toggle('active', minutes <= 0);
  box.replaceChildren(
    el('span', 'label', minutes <= 0 ? 'Din tid er i gang' : `Din næste tid · ${untilText(minutes, next.date)}`),
    el('strong', '', when), el('span', 'where', `${where}${auto}`),
  );
  box.onclick = () => openBooking(next);
}

function renderBookings() {
  const box = $('bookings');
  // En gemt index.html fra før bookinglisten kan møde en nyere app.js.
  if (!box) return;
  // Den næste tid står allerede i kortet øverst.
  const next = $('nextBooking') ? nextBooking() : null;
  const rest = bookings.filter((booking) => booking !== next);
  // Ønsker der venter: bestemte tider efter tid, faste ønsker til sidst.
  const waiting = wishList().filter((w) => w.kind !== 'booking' && !w.held && w.state !== 'saving');
  box.hidden = !rest.length && !waiting.length;
  box.querySelector('h2').textContent = next ? 'Senere' : 'Mine bookinger';
  const rows = [
    ...rest.map((booking) => [`${booking.date} ${booking.start}`, bookingRow(booking)]),
    ...waiting.map((wish) => [wish.kind === 'slot' ? wish.slot : `~${wish.id}`, wishRowShort(wish)]),
  ].sort(([a], [b]) => a.localeCompare(b));
  $('bookingList').replaceChildren(...rows.map(([, row]) => row));
}

function openBooking(booking) {
  const day = view.days.find((d) => d.date === booking.date);
  const slot = booking.place === view.place ? day?.slots.find((s) => s.start === booking.start) : null;
  // Kun en tid der står som din i kalenderen, kan slettes herfra.
  if (slot?.kind === 'mine') return openSlot(day, slot);
  const active = isActive(booking);
  sheet(
    el('h2', '', `${booking.date === isoDate(new Date()) ? 'I dag' : shortDate(booking.date)} ${booking.start}–${booking.end}`),
    el('p', '', booking.place),
    el('p', '', booking.machines),
    el('p', 'muted', active ? `Tiden er i gang og slutter ${booking.end}.` : 'Tiden kan slettes fra kalenderen for dette vaskeri.'),
    closeButton(),
  );
}

function remainingMinutes(process) {
  const hours = /(\d+)\s*tim/i.exec(process || '');
  const minutes = /(\d+)\s*min/i.exec(process || '');
  if (!hours && !minutes) return null;
  return Number(hours?.[1] || 0) * 60 + Number(minutes?.[1] || 0);
}

// Book.Session på en maskine reserverer den, hvis det sendes, så det gemmes aldrig.
function parseLive(data) {
  const now = Date.now();
  return data.Sections.map((section) => ({
    name: section.Name,
    title: section.Title,
    updated: section.Rows.find((row) => row.Columns2)?.Columns2.Cells[0] || '',
    units: section.Rows.flatMap((row) => row.Units || []).map((unit) => {
      const minutes = remainingMinutes(unit.Process);
      return {
        text: unit.Text, status: unit.Status || '', ref: unit.SVG || null,
        endsAt: minutes === null ? null : now + minutes * 60000, exact: false,
      };
    }),
  }));
}

const unescapeJs = (text) => text
  .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  .replace(/\\(.)/g, '$1');

function displayText(script, id) {
  const match = new RegExp(`getElementById\\('${id}\\w+'\\)\\.childNodes\\[0\\]\\.nodeValue='((?:[^'\\\\]|\\\\.)*)'`).exec(script);
  return match ? unescapeJs(match[1]).replace(/"/g, '').trim() : '';
}

// Svaret er JavaScript beregnet til at blive kørt i maskinens SVG. Her læses det kun som tekst.
function parseMachineState(script) {
  const label = displayText(script, 'S').toUpperCase();
  const seconds = Number(/\bB\w+=(-?\d+);/.exec(script)?.[1] ?? NaN);
  if (Number.isNaN(seconds) && !label) return null;
  const process = /\bI\w+='(\w*)'/.exec(script)?.[1];
  return {
    seconds: seconds > 0 && seconds < NO_REMAINING_TIME ? seconds : null,
    done: process === 'Washer_Process_Done',
    label,
    program: displayText(script, 'P'),
    phase: PHASE_TEXT[process] || displayText(script, 'C'),
    percent: /p>(\d+)/.exec(script)?.[1] ?? null,
  };
}

async function syncMachine(unit) {
  try {
    const { script } = await server(`/api/machine?ref=${encodeURIComponent(unit.ref)}`);
    const state = parseMachineState(script);
    if (!state) return;
    const { seconds, done, label, ...details } = state;
    Object.assign(unit, details, { label });
    // Maskinen ved det med det samme. Den almindelige status følger først et par minutter efter.
    if (done) Object.assign(unit, { status: 'Færdig', endsAt: null, exact: false });
    if (seconds !== null) Object.assign(unit, { endsAt: Date.now() + seconds * 1000, exact: true });
  } catch {
    // Så viser maskinen bare hele minutter fra den almindelige status.
  }
}

async function syncMachines(sections = live) {
  liveSynced = Date.now();
  const units = liveSection(sections)?.units || [];
  // Alle maskiner, ikke kun de optagede: kun maskinens egen tekst siger fx LUKKET.
  await Promise.all(units.filter((unit) => unit.ref).map(syncMachine));
}

// Ét kald dækker alle vaskerier, så skift af vaskeri koster ingen ekstra kald.
async function loadLive() {
  if (Date.now() - liveFetched < LIVE_MIN_GAP_MS) return;
  liveFetched = Date.now();
  try {
    const data = await server('/api/live');
    if (data.Return !== RETURN_OK) return;
    const sections = parseLive(data);
    await syncMachines(sections);
    live = sections;
    renderLive();
  } catch {
    // Maskinstatus er rar at have, men må aldrig forstyrre kalenderen.
  }
}

const liveSection = (sections = live) => sections?.find((section) => section.title === view.place)
  || sections?.find((section) => section.name === `LiveL${calendarId}`);

const secondsLeft = (unit) => (unit.endsAt === null ? null : Math.max(0, Math.ceil((unit.endsAt - Date.now()) / 1000)));
const isMine = (section, unit) => running.has(`${section.title}|${unit.text}`);

// Din næste tid her, hvis den starter inden for RESERVED_FOR_YOU_MINUTES eller er i gang.
function turnSoon(place) {
  const now = new Date();
  const time = clock(now.getHours() * 60 + now.getMinutes());
  const limit = new Date(now.getTime() + RESERVED_FOR_YOU_MINUTES * 60000);
  const latest = clock(limit.getHours() * 60 + limit.getMinutes());
  return bookings.find((booking) => booking.place === place && booking.date === isoDate(now)
    && time < booking.end && (booking.start <= latest || limit.getDate() !== now.getDate()));
}

const isDryer = (unit) => /tørre/i.test(unit.text);
const machineKey = (section, unit) => `${section.title}|${unit.text}`;

// Reglerne i vaskeriet: den med tiden har 15 minutter til at starte, når tiden begynder, og til at
// starte igen, når en maskine er færdig. Derefter er maskinen fri for alle. Den sidste time før en
// tid er vaskemaskinerne låst til den, der har tiden. Tørretumblere kan ikke bookes.
const GRACE_MS = 15 * 60000;
const LOCK_BEFORE_MS = 60 * 60000;

// Hvornår maskinerne forventes færdige, og hvornår de blev det. Gemmes, så de 15 minutter
// overlever en genindlæsning. exact: vi så den køre, så tidspunktet er kendt.
function trackMachines(section) {
  const now = Date.now();
  const old = saved.machineTimes || {};
  const times = Object.fromEntries(Object.entries(old).filter(([key]) => !key.startsWith(`${section.title}|`)));
  for (const unit of section.units) {
    const key = machineKey(section, unit);
    const kind = MACHINE_KIND[unit.status];
    const prev = old[key] || {};
    if (kind === 'busy' && unit.endsAt) times[key] = { endsAt: unit.endsAt };
    else if (kind === 'done' && prev.doneAt) times[key] = prev;
    else if (kind === 'done') {
      const seen = prev.endsAt && prev.endsAt <= now + 60000 && now - prev.endsAt < GRACE_MS;
      times[key] = { doneAt: seen ? Math.min(prev.endsAt, now) : now, exact: Boolean(seen) };
    }
  }
  if (JSON.stringify(times) === JSON.stringify(old)) return;
  saved.machineTimes = times;
  save();
}

// Hvem der har en tid på netop denne maskine. En tid kan være booket på kun nogle af maskinerne.
function slotOwner(slot, unit) {
  const index = view.units?.indexOf(unit.text) ?? -1;
  if (slot.occupied && index >= 0 && index < slot.occupied.length) {
    const value = slot.occupied[index];
    return value === 7 ? 'mine' : value === 0 ? 'none' : 'other';
  }
  return slot.kind === 'mine' ? 'mine' : slot.kind === 'taken' ? 'other' : 'none';
}

// Tiderne i kalenderen for det viste vaskeri, som Date, med hvem der har dem på maskinen.
function slotsAround(now, unit) {
  const dates = [isoDate(now), isoDate(addDays(now, 1))];
  return view.days.filter((day) => dates.includes(day.date)).flatMap((day) => day.slots.map((slot) => ({
    start: new Date(`${day.date}T${slot.start}:00`),
    end: new Date(`${day.date}T${slot.end}:00`),
    owner: slotOwner(slot, unit),
  })));
}

const timeOf = (date) => clock(date.getHours() * 60 + date.getMinutes());

// Hvad en maskine betyder for dig lige nu: { kind, until, exact, next, reservedAt }.
function machineState(section, unit) {
  // Maskinens egen tekst vinder, hvor oversigten ikke kender tilstanden (fx LUKKET om natten).
  const own = unit.label ? MACHINE_TEXT[unit.label] ?? 'unknown' : null;
  if (own === 'closed' || own === 'unknown') return { kind: own };
  const kind = MACHINE_KIND[unit.status] || 'other';
  if (kind === 'reserved' && turnSoon(section.title)) return { kind: 'yours' };
  if (isDryer(unit)) return { kind: kind === 'done' && !isMine(section, unit) ? 'free' : kind };
  if (isMine(section, unit) || !['done', 'reserved', 'free'].includes(kind)) return { kind };
  const state = freeState(kind, section, unit);
  // Som i e-vaskeri: en fri maskine viser, hvornår den næste gang er reserveret i dag.
  const now = new Date();
  const booked = slotsAround(now, unit).find((slot) => slot.start > now && slot.owner === 'other');
  if (booked && isoDate(booked.start) === isoDate(now)) state.reservedAt = booked.start;
  return state;
}

function freeState(kind, section, unit) {
  const now = new Date();
  const slots = slotsAround(now, unit);
  let freeAt = null;
  let exact = true;
  if (kind === 'done') {
    const times = saved.machineTimes?.[machineKey(section, unit)];
    freeAt = times?.doneAt ? new Date(times.doneAt + GRACE_MS) : null;
    exact = Boolean(times?.exact);
  } else if (kind === 'reserved') {
    // De første 15 minutter af en tid venter maskinen på den, der har tiden.
    const current = slots.find((slot) => slot.start <= now && now < slot.end);
    if (current && now - current.start < GRACE_MS) freeAt = new Date(current.start.getTime() + GRACE_MS);
  }

  // Din egen næste tid på maskinen: den sidste time før kan maskinen startes til den.
  const next = slots.find((slot) => slot.start > now && slot.owner !== 'none');
  const opensAt = freeAt && freeAt > now ? freeAt : now;
  if (next?.owner === 'mine' && opensAt >= next.start - LOCK_BEFORE_MS) {
    return freeAt && freeAt > now ? { kind: 'wait', until: freeAt, exact, next, toMine: true } : { kind: 'yours' };
  }
  if (freeAt && freeAt > now) return { kind: 'wait', until: freeAt, exact, next };
  // De 15 minutter er gået. e-vaskeri skifter først status et par minutter senere.
  return { kind: kind === 'done' ? 'free' : kind };
}

const minutesUntil = (date) => Math.max(1, Math.ceil((date - Date.now()) / 60000));
const DOOR_TEXT = { free: 'Fri', done: 'Klar', yours: 'Din', closed: 'Lukket', offline: 'Offline' };
const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
const unknownText = (unit) => capitalize((unit.label || unit.status).split(/\s+/)[0]).slice(0, 8);

function door(unit, state) {
  const node = el('span', 'door');
  const seconds = secondsLeft(unit);
  if (state.kind === 'wait') node.textContent = `${state.exact ? '' : '≤'}${minutesUntil(state.until)}`;
  else if (seconds === null) {
    node.textContent = state.kind === 'unknown' ? unknownText(unit) : DOOR_TEXT[state.kind] || unit.status.slice(0, 3);
    node.classList.toggle('long', node.textContent.length > 4);
  }
  else if (!unit.exact) node.textContent = String(Math.ceil(seconds / 60));
  else node.append(el('span', '', String(Math.floor(seconds / 60))), el('small', '', `:${pad(seconds % 60)}`));
  return node;
}

function stateText(unit, state) {
  if (state.kind === 'wait') {
    const who = state.toMine ? 'din' : 'fri for alle';
    return `${who} om ${state.exact ? '' : 'højst '}${minutesUntil(state.until)} min (kl. ${timeOf(state.until)})`;
  }
  if (state.kind === 'yours') return 'kan startes til din tid';
  if (['closed', 'offline', 'unknown'].includes(state.kind)) return (unit.label || unit.status).toLowerCase().replace(/\.$/, '');
  return state.reservedAt ? `${unit.status}, reserveret ${timeOf(state.reservedAt)}` : unit.status;
}

function machine(section, unit) {
  const seconds = secondsLeft(unit);
  const type = isDryer(unit) ? 'dryer' : 'washer';
  const owner = isMine(section, unit) ? ' mine' : '';
  const state = machineState(section, unit);
  const node = el('div', `machine ${type} ${state.kind}${state.toMine ? ' to-mine' : ''}${owner}`);
  const left = seconds === null ? '' : `, ${Math.ceil(seconds / 60)} minutter tilbage`;
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', `${unit.text}${owner ? ' (din)' : ''}: ${stateText(unit, state)}${left}`);
  node.append(door(unit, state), el('span', 'name', shortMachine(unit.text)));
  if (state.reservedAt) node.append(el('span', 'reserved-at', `res. ${timeOf(state.reservedAt)}`));
  return node;
}

function machineDetail(unit) {
  const end = new Date(unit.endsAt);
  const parts = [
    unit.program, unit.phase, unit.percent && `${unit.percent} %`,
    unit.endsAt !== null && `færdig ${clock(end.getHours() * 60 + end.getMinutes())}`,
  ];
  return el('p', 'detail', `${shortMachine(unit.text)}: ${parts.filter(Boolean).join(' · ')}`);
}

// Første tid i kalenderen, der ikke er begyndt: så åbner vaskeriet igen.
function nextOpening(now = new Date()) {
  for (const day of view.days) {
    for (const slot of day.slots) {
      const start = new Date(`${day.date}T${slot.start}`);
      if (start > now) return start;
    }
  }
  return null;
}

// Lukkede maskiner af samme slags, side om side, bliver til én blok i stedet for ens låger.
function machineTiles(section) {
  const tiles = [];
  let run = [];
  const flush = () => {
    if (run.length > 1) tiles.push(closedBlock(run));
    else if (run.length) tiles.push(machine(section, run[0]));
    run = [];
  };
  for (const unit of section.units) {
    const closed = machineState(section, unit).kind === 'closed';
    if (!closed || (run.length && isDryer(run[0]) !== isDryer(unit))) flush();
    if (closed) run.push(unit);
    else tiles.push(machine(section, unit));
  }
  flush();
  return tiles;
}

function closedBlock(units) {
  const names = units.map((unit) => shortMachine(unit.text));
  const range = `${names[0]}–${names.at(-1).split(' ').pop()}`;
  const opens = nextOpening();
  const when = opens
    ? (isoDate(opens) === isoDate(new Date()) ? `til ${timeOf(opens)}` : `til ${dayText(isoDate(opens))} ${timeOf(opens)}`)
    : '';
  const node = el('div', 'machine closed-block');
  // Højst to kolonner, så tørretumblerne bliver på samme linje på en smal skærm med stor tekst.
  node.style.gridColumn = `span ${Math.min(units.length, 2)}`;
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', `${names.join(', ')}: lukket ${when}`.trim());
  node.append(el('span', 'closed-title', 'Lukket'), el('span', 'closed-when', when), el('span', 'name', range));
  return node;
}

function renderLive() {
  const box = $('live');
  // En gemt index.html fra før maskinstatus kan møde en nyere app.js.
  if (!box) return;
  const section = liveSection();
  box.hidden = !section?.units.length;
  if (box.hidden) return;
  trackMachines(section);
  $('liveUnits').replaceChildren(...machineTiles(section));
  const details = section.units
    .filter((unit) => isMine(section, unit) && MACHINE_KIND[unit.status] === 'busy')
    .map(machineDetail);
  const states = section.units.map((unit) => [unit, machineState(section, unit)]);
  const soon = turnSoon(section.title);
  if (soon && states.some(([, state]) => state.kind === 'yours')) {
    details.push(el('p', 'detail', `Din tid ${soon.start}: de reserverede maskiner kan startes nu.`));
  }
  for (const [unit, state] of states.filter(([, s]) => s.kind === 'wait')) {
    details.push(el('p', 'detail', `${shortMachine(unit.text)}: ${stateText(unit, state)}`));
  }
  $('liveDetails')?.replaceChildren(...details);
  // e-vaskeri skriver "Aktualiseret: 23:23"; i appen hedder det Opdateret.
  $('liveUpdated').textContent = section.updated.replace(/^\s*Aktualiseret:?\s*/i, 'Opdateret ');
}

// Tæller ned på telefonen. Der hentes kun nyt, når en maskine burde være færdig.
function tickLive() {
  if (document.hidden || $('app').hidden || !live) return;
  renderLive();
  const finished = liveSection()?.units.some((unit) => unit.endsAt !== null && unit.endsAt <= Date.now());
  if (finished && !loading && !$('sheet').open) loadLive();
  if (Date.now() - liveSynced >= LIVE_SYNC_MS) syncMachines().then(renderLive);
}

function renderLaundries() {
  const laundries = saved.laundries?.length ? saved.laundries : [{ id: calendarId, title: view.place }];
  $('laundry').replaceChildren(...laundries.map(({ id, title }) => {
    const option = el('option', '', title);
    option.value = id;
    option.selected = id === calendarId;
    return option;
  }));
}

function switchLaundry(id) {
  calendarId = id;
  view = { days: [], remaining: 0, place: '' };
  $('calendar').replaceChildren();
  $('status').textContent = '';
  liveSynced = 0;
  renderLive();
  refresh();
}

async function refresh() {
  if (loading) {
    refreshAgain = true;
    return;
  }
  loading = true;
  $('refresh').disabled = true;
  $('refresh').classList.add('spin');
  if (!view.days.length) renderSkeleton();
  try {
    await fetchCalendar();
    render();
    await loadLaundries();
    renderLaundries();
    syncPause();
    syncStatus();
    // En tid i gang kendes kun fra forsiden, så kalenderen må tegnes igen for at vise den.
    loadHome().then(render).then(loadLive);
  } catch (error) {
    if (error instanceof LoginRejected) return showLogin('Koden passer ikke. Log ind igen.');
    toast(error.message);
  } finally {
    loading = false;
    $('refresh').disabled = false;
    $('refresh').classList.remove('spin');
    if (refreshAgain) {
      refreshAgain = false;
      refresh();
    }
  }
}

function renderSkeleton() {
  const rows = [el('div', 'row head skeleton-head')];
  for (let i = 0; i < 8; i++) {
    const row = el('div', 'row skeleton');
    row.append(el('div', 'day'), ...Array.from({ length: 5 }, () => el('div', 'cell')));
    rows.push(row);
  }
  $('calendar').replaceChildren(...rows);
}

function renderStatus() {
  if (!view.days.length) return;
  $('status').textContent = `Bookinger tilbage: ${view.remaining}${balance ? ` · Saldo: ${balance}` : ''}`;
}

function render() {
  const calendar = $('calendar');
  calendar.replaceChildren();
  renderLaundries();
  renderPause();
  renderNext();
  renderBookings();
  renderHealth();
  renderLive();
  if (!view.days.length) return;
  renderStatus();

  const legend = el('div', 'legend');
  legend.setAttribute('aria-hidden', 'true');
  calendar.append(legend);
  // I hjemmevaskeriet starter et tryk på et tidspunkt eller en dag et nyt fast ønske med det udfyldt.
  const shortcuts = calendarId === HOME_CALENDAR_ID && hasControl();
  const head = el('div', 'row head');
  head.append(el('span'));
  view.days[0].slots.forEach((slot) => {
    if (!shortcuts) return head.append(el('span', '', slot.start));
    const button = el('button', 'head-time', slot.start);
    button.setAttribute('aria-label', `Nyt fast ønske kl. ${slot.start}`);
    button.addEventListener('click', () => editPattern(null, { starts: [slot.start] }));
    return head.append(button);
  });
  calendar.append(head);

  const today = isoDate(new Date());
  const pausedUntil = activePause();
  let week = null;
  for (const day of view.days) {
    const date = localDate(day.date);
    const dayWeek = isoWeek(date);
    if (dayWeek !== week) {
      week = dayWeek;
      calendar.append(el('div', 'week', `Uge ${week}`));
    }
    const row = el('div', 'row');
    row.id = `d${day.date}`;
    if (day.date === today) row.classList.add('today');
    if (calendarId === HOME_CALENDAR_ID && pausedUntil && day.date < pausedUntil) row.classList.add('dimmed');
    const label = el(shortcuts ? 'button' : 'div', 'day');
    label.append(el('strong', '', day.date === today ? 'i dag' : WEEKDAYS[date.getDay()]), el('span', '', shortDate(day.date)));
    if (shortcuts) {
      label.setAttribute('aria-label', `Nyt fast ønske om ${WEEKDAYS[date.getDay()]}en`);
      label.addEventListener('click', () => editPattern(null, { weekdays: [(date.getDay() + 6) % 7] }));
    }
    row.append(label);
    const cells = day.slots.map((slot) => cell(day, slot));
    // Er alle dagens tider gået, står der det i stedet for en tom række.
    if (day.date === today && cells.every((node) => node.classList.contains('past'))) {
      row.classList.add('done');
      row.append(el('div', 'day-note', 'Ikke flere tider i dag'));
    } else {
      row.append(...cells);
    }
    calendar.append(row);
  }
  renderLegend(legend);
  flashHash();
}

function renderLegend(legend) {
  const shown = LEGEND.filter(([kind]) => $('calendar').querySelector(kind === 'mine' ? '.cell.mine:not(.auto)' : `.cell.${kind}`));
  legend.replaceChildren(...shown.map(([kind, text]) => {
    const item = el('span', 'legend-item');
    item.append(el('span', `swatch ${kind}`), text);
    return item;
  }));
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// "Optaget" står i cellen for skærmlæsere, men er skjult: en rolig grå blok siger det samme.
// Ledig uden booking tilbage står uden tekst: den bløde grønne farve og forklaringen siger det.
const CELL_TEXT = { free: 'Fri', mine: 'Min tur', max: '', taken: 'Optaget', past: '', active: 'I gang', pre: 'Venter', auto: 'Min tur' };
// Forklaringen under tiderne viser kun de slags, der er i kalenderen lige nu, i denne rækkefølge.
const MAX_TEXT = 'Ledig, ingen booking tilbage';
const LEGEND = [['free', 'Fri'], ['max', MAX_TEXT], ['mine', 'Min tur'], ['auto', 'Min tur (Auto)'], ['pre', 'Ønsket, ikke booket'], ['taken', 'Optaget']];

function cell(day, slot) {
  // Kalenderen viser en tid i gang som passeret. Kun forsiden ved, at den er din.
  // Listen fra forsiden kan være forældet lige efter en sletning, så tiden skal også være nu.
  const booking = slot.kind === 'mine' ? null : bookingAt(day.date, slot.start);
  const active = Boolean(booking) && isActive(booking);
  const waiting = slot.kind !== 'mine' && slot.kind !== 'past' && isWished(day, slot);
  const kind = active ? 'active' : waiting ? 'pre' : slot.kind;
  const auto = kind === 'mine' && isWishBooked(view.place, day.date, slot.start);
  const interactive = ['free', 'mine', 'max', 'active', 'pre'].includes(kind)
    || (kind === 'taken' && calendarId === HOME_CALENDAR_ID);
  const node = el(interactive ? 'button' : 'div', `cell ${kind}${auto ? ' auto' : ''}`, CELL_TEXT[auto ? 'auto' : kind]);
  // "Min tur (Auto)" er for bredt til én linje i en celle, så (Auto) står småt nedenunder.
  if (auto) node.append(el('small', '', '(Auto)'));
  if (interactive) {
    node.setAttribute('aria-label', `${describe(day, slot)}, ${auto ? 'Min tur, booket automatisk' : kind === 'max' ? MAX_TEXT : CELL_TEXT[kind]}`);
    node.addEventListener('click', () => (active ? openBooking(booking) : openSlot(day, slot)));
  }
  return node;
}

function describe(day, slot) {
  return `${WEEKDAYS[localDate(day.date).getDay()]} ${shortDate(day.date)} ${slot.start}–${slot.end}`;
}

function flashHash() {
  const date = location.hash.slice(1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  // Notifikationer handler altid om hjemmevaskeriet.
  if (calendarId !== HOME_CALENDAR_ID) return switchLaundry(HOME_CALENDAR_ID);
  const row = $(`d${date}`);
  if (!row) return;
  row.scrollIntoView({ block: 'center' });
  row.classList.add('flash');
  history.replaceState(null, '', location.pathname);
}

function sheet(...nodes) {
  $('sheetBody').replaceChildren(...nodes);
  if (!$('sheet').open) $('sheet').showModal();
  $('sheet').scrollTop = 0;
  // Ellers lander fokus på første knap, som så får en fokusring på en touchskærm.
  const heading = $('sheetBody').querySelector('h2');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
}

function action(text, className, onClick) {
  const button = el('button', className, text);
  button.addEventListener('click', onClick);
  return button;
}

const closeButton = (text = 'Luk') => action(text, 'secondary', () => $('sheet').close());

function openSlot(day, slot) {
  const title = el('h2', '', describe(day, slot));
  if (slot.kind === 'mine') {
    const key = slotKey(day, slot);
    const home = calendarId === HOME_CALENDAR_ID;
    const byWish = isWishBooked(view.place, day.date, slot.start);
    const yielding = home && givingWay(key);
    const info = [];
    if (byWish) info.push(el('p', 'muted', 'Booket efter dit ønske.'));
    if (yielding) info.push(el('p', '', 'Må give plads for ønsker over den i listen.'));
    const extra = [];
    if (home && !byWish && hasControl()) {
      extra.push(yielding
        ? action('Må ikke give plads alligevel', 'secondary', () => { $('sheet').close(); saveWishes(wishList().filter((w) => w !== yielding), 'Bookingen er fredet igen'); })
        : action('Må give plads for et ønske', 'secondary', () => placeWish({ id: newId(), kind: 'booking', slot: key }, () => openSlot(day, slot))));
    }
    return sheet(
      title, el('p', '', view.place), ...info, ...extra,
      action('Slet booking', 'danger', () => confirmCancel(day, slot)), closeButton(),
    );
  }
  const wished = calendarId === HOME_CALENDAR_ID ? slotWish(slotKey(day, slot)) : null;
  if (wished) return openWish(wished);
  if (slot.kind === 'taken') {
    return sheet(
      title, el('p', 'muted', 'Optaget af en anden.'),
      el('p', 'muted', 'Ønsk tiden, og overvågningen booker den, hvis den bliver ledig. Du vælger bagefter, hvor den skal stå blandt dine ønsker.'),
      action('Ønsk denne tid', 'primary', () => wishForSlot(day, slot)),
      closeButton(),
    );
  }
  if (slot.kind === 'max') {
    const nodes = [title, el('p', 'muted', 'Tiden er ledig, men du har brugt alle dine bookinger.')];
    if (calendarId === HOME_CALENDAR_ID) {
      nodes.push(
        el('p', 'muted', 'Ønsk tiden, og overvågningen booker den, så snart du har en booking fri, eller tager pladsen fra et ønske længere nede på listen.'),
        action('Ønsk denne tid', 'primary', () => wishForSlot(day, slot)),
      );
    }
    return sheet(...nodes, closeButton());
  }
  const confirm = action('Book denne tid', 'primary', () => book(day.date, slot.index, confirm));
  sheet(
    title, el('p', '', view.place), el('p', 'muted', `Du har ${view.remaining} booking(er) tilbage her.`),
    confirm, closeButton('Annuller'),
  );
}

function confirmCancel(day, slot) {
  const confirm = action('Ja, slet bookingen', 'danger', () => cancelBooking(day.date, slot.index, confirm));
  sheet(
    el('h2', '', `Slet ${describe(day, slot)}?`), el('p', '', view.place),
    el('p', 'muted', 'Tiden bliver ledig for alle andre med det samme.'),
    closeButton('Behold bookingen'), confirm,
  );
}

// Serveren slår tiden op på ny, sender tokenet kun hvis tiden stadig er ledig/din, og læser kalenderen
// bagefter. Er tiden ændret i mellemtiden, svarer den 409 med en tekst, der kan vises som den er.
async function changeSlot(path, date, index, button, busyText, doneText) {
  button.disabled = true;
  button.textContent = busyText;
  try {
    const { ok } = await server(path, {
      method: 'POST', body: JSON.stringify({ calendar: calendarId, date, index }),
    });
    $('sheet').close();
    toast(ok ? doneText : 'Kunne ikke bekræfte. Tjek kalenderen.');
  } catch (error) {
    $('sheet').close();
    toast(error.message);
  }
  await refresh();
}

const book = (date, index, button) => changeSlot('/api/book', date, index, button, 'Booker...', 'Booket!');
const cancelBooking = (date, index, button) => changeSlot('/api/cancel', date, index, button, 'Sletter...', 'Booking slettet');

// --- Ønsker -------------------------------------------------------------------------------------
// Én liste i prioriteret rækkefølge (se wishes.py på serveren). Overvågningen ejer listen; appen
// viser den fra status og sender hele den ændrede liste med den udgave, den så. Ændrede listen sig
// imens, afvises den, og appen henter den igen.
const slotKey = (day, slot) => `${day.date} ${slot.start}`;
const nowKey = () => { const d = new Date(); return `${isoDate(d)} ${clock(d.getHours() * 60 + d.getMinutes())}`; };
// Overvågningen booker kun i hjemmevaskeriet.
const homePlace = () => saved.laundries?.find((l) => l.id === HOME_CALENDAR_ID)?.title
  || (calendarId === HOME_CALENDAR_ID ? view.place : null);
const keyLabel = (key) => `${WEEKDAYS[localDate(key.slice(0, 10)).getDay()]} ${shortDate(key.slice(0, 10))} ${key.slice(11)}`;
const wishList = () => saved.wishes || [];
const heldKeys = () => new Set(wishList().map((w) => w.held).filter((k) => k && wishList().some((x) => x.held === k && x.kind !== 'booking')));
// En booking lavet af et ønske ("Min tur (Auto)").
const isWishBooked = (place, date, start) => Boolean(place) && place === homePlace() && heldKeys().has(`${date} ${start}`);
// En bestemt tid du ønsker, som ikke er booket endnu.
const slotWish = (key) => wishList().find((w) => w.kind === 'slot' && w.slot === key && !w.held);
const isWished = (day, slot) => calendarId === HOME_CALENDAR_ID && Boolean(slotWish(slotKey(day, slot)));
const givingWay = (key) => wishList().find((w) => w.kind === 'booking' && w.slot === key);
// Ugedage som i Python: 0 = mandag.
const DAY_NAMES = SETTING_WEEKDAYS;
const EVERY_TEXT = ['én gang', 'hver uge', 'hver 2. uge', 'hver 3. uge', 'hver 4. uge'];
const newId = () => `w${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

function wishTitle(wish) {
  if (wish.kind === 'pattern') {
    const days = wish.weekdays.map((d) => DAY_NAMES[d]).join(', ');
    return `${days} · ${wish.starts.join(' › ')} · ${EVERY_TEXT[wish.every]}`;
  }
  if (wish.kind === 'booking') return `Din booking ${keyLabel(wish.slot)}`;
  return keyLabel(wish.slot);
}

function wishState(wish) {
  if (wish.state === 'saving') return 'Gemmes...';
  if (wish.kind === 'booking') return 'Må give plads';
  if (wish.held) return `Booket: ${keyLabel(wish.held)}`;
  if (wish.state === 'waiting_for_booking') return 'Ikke booket · venter på en fri booking';
  if (wish.kind === 'pattern' && wish.target_week) return `Ikke booket · leder fra uge ${isoWeek(localDate(wish.target_week))}`;
  return 'Ikke booket · venter på afbud';
}

// Kun det, serveren gemmer. Tilstanden (held, state, ...) regner den selv ud.
const plainWish = (w) => (w.kind === 'pattern'
  ? { id: w.id, kind: w.kind, weekdays: w.weekdays, starts: w.starts, every: w.every }
  : { id: w.id, kind: w.kind, slot: w.slot });

async function saveWishes(list, doneText) {
  if (!useServer()) return notConnected('Ønsker');
  const version = saved.wishesVersion ?? 0;
  const plain = list.map(plainWish);
  if (!await postCommand(`wishes ${version} ${JSON.stringify(plain)}`)) return toast(SEND_FAILED);
  // Vises med det samme. Den næste status fra overvågningen afgør, om det blev gemt.
  saved.wishes = list.map((w) => ({ ...w, state: w.state || 'saving' }));
  saved.wishesSentAt = Date.now();
  saved.wishesExpect = version + 1;
  save();
  render();
  if (doneText) toast(doneText);
  setTimeout(syncStatus, 4000);
}

function wishRow(wish, index, list, onChange) {
  const row = el('div', 'wish-row');
  const main = el('button', 'menu-row');
  main.append(el('span', 'wish-rank', String(index + 1)), el('span', 'wish-text'));
  main.lastChild.append(el('span', 'title', wishTitle(wish)), el('span', 'value', wishState(wish)));
  main.addEventListener('click', () => openWish(wish));
  const move = (delta) => {
    const next = [...list];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item);
    onChange(next);
  };
  const up = el('button', 'ghost move', '↑');
  up.setAttribute('aria-label', 'Flyt op');
  up.disabled = index === 0;
  up.addEventListener('click', () => move(-1));
  const down = el('button', 'ghost move', '↓');
  down.setAttribute('aria-label', 'Flyt ned');
  down.disabled = index === list.length - 1;
  down.addEventListener('click', () => move(1));
  row.append(main, up, down);
  return row;
}

function openWishes() {
  if (!hasControl()) return notConnected('Ønsker', action('Tilbage', 'secondary', openMenu));
  const list = wishList();
  const group = el('div', 'menu-group');
  const reorder = (next) => { saveWishes(next).then(openWishes); };
  if (list.length) group.append(...list.map((w, i) => wishRow(w, i, list, reorder)));
  else group.append(el('p', 'muted pad', 'Ingen ønsker endnu. Tryk på en optaget tid i kalenderen, eller lav et fast ønske.'));
  sheet(
    el('h2', '', 'Ønsker'),
    el('p', 'muted', 'Overvågningen booker dine ønsker i denne rækkefølge. Har du ingen booking tilbage, må et ønske tage pladsen fra det nederste punkt under sig. Dine egne bookinger røres kun, hvis de står på listen.'),
    group,
    action('Nyt fast ønske', 'primary', () => editPattern()),
    action('Lad en af mine bookinger give plads', 'secondary', chooseBookingToYield),
    action('Må booke tider, jeg selv har slettet', 'secondary', confirmWishReset),
    action('Tilbage', 'secondary', openMenu),
  );
}

function openWish(wish) {
  const back = action('Tilbage', 'secondary', openWishes);
  const remove = (text) => action(text, 'danger', () => saveWishes(wishList().filter((w) => w.id !== wish.id), 'Fjernet').then(openWishes));
  const nodes = [el('h2', '', wishTitle(wish)), el('p', '', wishState(wish))];
  if (wish.kind === 'pattern') {
    nodes.push(action('Ret', 'primary', () => editPattern(wish)));
  }
  if (wish.kind === 'booking') {
    nodes.push(el('p', 'muted', 'Ønsker over den i listen må slette den, når de ikke kan få en booking på anden måde.'));
  }
  nodes.push(
    action('Flyt i listen', 'secondary', () => placeWish(wish, openWish)),
    remove(wish.kind === 'booking' ? 'Må ikke give plads alligevel' : 'Fjern ønsket'),
    back,
  );
  sheet(...nodes);
}

// Spørger, hvor punktet skal stå: det afgør, hvad det må skubbe ud, og hvad der må skubbe det.
function placeWish(wish, back = () => openWishes()) {
  const others = wishList().filter((w) => w.id !== wish.id);
  const isBooking = wish.kind === 'booking';
  const put = (index) => {
    const next = [...others];
    next.splice(index, 0, wish);
    $('sheet').close();
    saveWishes(next, isBooking ? 'Din booking må give plads' : 'Ønsket er gemt');
  };
  const nodes = [
    el('h2', '', isBooking ? `Hvem må tage ${keyLabel(wish.slot)}?` : `Hvor skal ${wishTitle(wish)} stå?`),
    el('p', 'muted', isBooking
      ? 'Kun ønsker over den i listen må slette den, når de ikke kan få en booking på anden måde.'
      : 'Har du en booking fri, bookes ønsket bare. Hvis ikke, må det tage pladsen fra det nederste punkt under sig. Står det nederst, venter det.'),
  ];
  others.forEach((other, index) => {
    const text = isBooking ? `Over ${wishTitle(other)}` : `Over ${wishTitle(other)} — må tage dens plads`;
    nodes.push(action(text, 'secondary', () => put(index)));
  });
  nodes.push(action(isBooking ? 'Nederst — alle ønsker må tage den' : 'Nederst — vent på en fri booking, tag intet', 'primary', () => put(others.length)));
  nodes.push(action('Tilbage', 'secondary', () => back(wish)));
  sheet(...nodes);
}

function editPattern(wish = null, preset = {}) {
  const draft = {
    weekdays: new Set(wish?.weekdays ?? preset.weekdays ?? []),
    starts: [...(wish?.starts ?? preset.starts ?? [])],
    every: wish?.every ?? 2,
  };
  const message = el('p', 'error');
  message.setAttribute('role', 'alert');
  const days = el('div', 'weekdays');
  days.append(...DAY_NAMES.map((name, index) => {
    const button = el('button', 'weekday', name);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(draft.weekdays.has(index)));
    button.addEventListener('click', () => {
      if (draft.weekdays.has(index)) draft.weekdays.delete(index);
      else draft.weekdays.add(index);
      button.setAttribute('aria-pressed', String(draft.weekdays.has(index)));
    });
    return button;
  }));
  // Tiderne vælges i den rækkefølge, du foretrækker dem: tallet viser pladsen.
  const times = el('div', 'weekdays times');
  const drawTimes = () => times.replaceChildren(...SLOT_STARTS.map((start) => {
    const rank = draft.starts.indexOf(start);
    const button = el('button', 'weekday', rank < 0 ? start : `${rank + 1}. ${start}`);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(rank >= 0));
    button.addEventListener('click', () => {
      draft.starts = rank >= 0 ? draft.starts.filter((s) => s !== start) : [...draft.starts, start];
      drawTimes();
    });
    return button;
  }));
  drawTimes();
  const every = el('select');
  every.append(...EVERY_TEXT.map((text, value) => {
    const option = el('option', '', text.charAt(0).toUpperCase() + text.slice(1));
    option.value = String(value);
    option.selected = value === draft.every;
    return option;
  }));
  every.addEventListener('change', () => { draft.every = Number(every.value); });
  const saveButton = action(wish ? 'Gem' : 'Næste', 'primary', () => {
    if (!draft.weekdays.size) { message.textContent = 'Vælg mindst én ugedag.'; return; }
    if (!draft.starts.length) { message.textContent = 'Vælg mindst én tid.'; return; }
    const item = { id: wish?.id || newId(), kind: 'pattern', weekdays: [...draft.weekdays].sort(), starts: draft.starts, every: draft.every };
    if (wish) {
      $('sheet').close();
      saveWishes(wishList().map((w) => (w.id === wish.id ? { ...item, state: 'saving' } : w)), 'Ønsket er gemt');
    } else {
      placeWish(item, () => editPattern(null, { weekdays: item.weekdays, starts: item.starts }));
    }
  });
  const group = (label, node) => {
    const box = el('div', 'group');
    box.append(el('span', 'muted', label), node);
    return box;
  };
  sheet(
    el('h2', '', wish ? 'Ret fast ønske' : 'Nyt fast ønske'),
    el('p', 'muted', 'Overvågningen holder én booking ad gangen for ønsket og booker den næste, når du har vasket. Hvor ofte regnes fra ugen for din seneste vask, uanset hvilken booking det var.'),
    group('Ugedage', days),
    group('Tider, i den rækkefølge du foretrækker dem', times),
    field('Hvor ofte', every),
    message, saveButton,
    action('Tilbage', 'secondary', wish ? () => openWish(wish) : openWishes),
  );
}


// Dine kommende tider i hjemmevaskeriet, som ikke allerede står på listen.
const myHomeBookings = () => bookings
  .filter((b) => (!homePlace() || b.place === homePlace()) && `${b.date} ${b.start}` > nowKey())
  .map((b) => `${b.date} ${b.start}`)
  .filter((key) => !heldKeys().has(key) && !givingWay(key));

function chooseBookingToYield() {
  const mine = myHomeBookings();
  const nodes = [el('h2', '', 'Hvilken booking må give plads?')];
  if (!mine.length) nodes.push(el('p', 'muted', 'Du har ingen bookinger, der ikke allerede står på listen.'));
  for (const key of mine) {
    nodes.push(action(keyLabel(key), 'secondary', () => placeWish({ id: newId(), kind: 'booking', slot: key }, chooseBookingToYield)));
  }
  nodes.push(action('Tilbage', 'secondary', openWishes));
  sheet(...nodes);
}

function wishForSlot(day, slot) {
  if (!hasControl()) return notConnected('Ønsker');
  placeWish({ id: newId(), kind: 'slot', slot: slotKey(day, slot) }, () => openSlot(day, slot));
}

function confirmWishReset() {
  sheet(
    el('h2', '', 'Må booke tider, du selv har slettet?'),
    el('p', '', 'Faste ønsker springer normalt over tider, du selv har slettet. Det glemmes nu, og loggen under Status ryddes.'),
    el('p', 'muted', 'Dine ønsker og bookinger ændres ikke. Passer en ledig tid, kan den blive booket med det samme.'),
    action('Ja, glem dem', 'danger', async () => {
      if (!await postCommand('reset-wishes')) toast(SEND_FAILED);
      openWishes();
    }),
    action('Tilbage', 'secondary', openWishes),
  );
}

// undefined: ikke hentet endnu. null: tjekket har ikke meldt sig.
let lastStatus;

function statusHealth(status, now = Date.now()) {
  if (!status) return { ok: false, text: useServer() ? 'Overvågningen har ikke meldt sig endnu' : 'Intet hørt fra overvågningen de sidste 12 timer' };
  const age = now - status.sent;
  if (age > (useServer() ? SERVER_STATUS_STALE_MS : STATUS_STALE_MS)) return { ok: false, text: `Overvågningen meldte sig sidst ${timeAgo(age)}` };
  if (status.failing) return { ok: false, text: 'Overvågningen kan ikke læse kalenderen lige nu' };
  return { ok: true, text: `Overvågningen kører · meldte sig ${timeAgo(age)}` };
}

function renderHealth() {
  const dot = $('health');
  if (!dot) return;
  dot.hidden = !hasControl() || lastStatus === undefined;
  if (dot.hidden) return;
  const health = statusHealth(lastStatus);
  dot.classList.toggle('bad', !health.ok);
  dot.setAttribute('aria-label', health.text);
  dot.title = health.text;
}

// Serveren er sandheden om indstillingerne: en ny telefon (eller beta-appen) må aldrig sende
// sine standardværdier over dem. Tom betyder standard hos tjekket, så standarden bruges her.
function adoptSettings(server) {
  if (!server || typeof server !== 'object') return;
  const adopted = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (typeof server[key] !== 'string') continue;
    adopted[key] = server[key] === '' && DEFAULT_SETTINGS[key] !== '' ? DEFAULT_SETTINGS[key] : server[key];
  }
  saved.settings = { ...saved.settings, ...adopted };
  saved.settingsFromServer = true;
}

// Status fra overvågningen: ønskerne (og hvilke bookinger de holder), pausen og indstillingerne.
// Kun en status nyere end appens egen seneste ændring må overskrive det, appen lige har vist.
async function syncStatus() {
  if (!hasControl()) return;
  try {
    const status = await fetchStatus();
    lastStatus = status;
    renderHealth();
    if (!status) return;
    const before = JSON.stringify([saved.wishes, saved.wishesVersion, saved.pauseUntil, saved.settings]);
    if (Array.isArray(status.wishes) && status.sent > (saved.wishesSentAt || 0)) {
      if (saved.wishesExpect && (status.wishes_version ?? 0) < saved.wishesExpect) {
        toast('Ønskerne blev ikke gemt: listen var ændret imens. Prøv igen.');
      }
      saved.wishes = status.wishes;
      saved.wishesVersion = status.wishes_version ?? 0;
      delete saved.wishesExpect;
    }
    // Med serveren står pausen i status (også en pause sat fra en notifikation). Kun en status
    // nyere end appens egen seneste kommando må overskrive den.
    if (useServer() && 'pause_until' in status && status.sent > (saved.commandSentAt || 0)) {
      saved.pauseUntil = status.pause_until || null;
      adoptSettings(status.settings);
    }
    if (JSON.stringify([saved.wishes, saved.wishesVersion, saved.pauseUntil, saved.settings]) === before) return;
    save();
    render();
  } catch {
    // Listen er ikke vigtig nok til at forstyrre.
  }
}

// Pause styres via det samme ntfy-emne som knappen i notifikationerne.
function activePause() {
  return saved.pauseUntil && saved.pauseUntil > isoDate(new Date()) ? saved.pauseUntil : null;
}

// Pausen sættes fra menuen eller notifikationen. Her ses den kun, mens den er slået til.
function renderPause() {
  const until = activePause();
  const chip = $('pauseChip');
  chip.hidden = !until;
  chip.classList.add('on');
  if (until) chip.textContent = `Pause · ingen besked om afbud før ${shortDate(until)}`;
}

const controlUrl = () => `${NTFY}/${encodeURIComponent(saved.topic)}-styring`;
const settings = () => ({ ...DEFAULT_SETTINGS, ...saved.settings });
const washPauseDays = () => Number(settings().WASH_PAUSE_DAYS);

const useServer = () => Boolean(saved.serverPassword);
const hasControl = () => useServer() || Boolean(saved.topic);
const NO_CONTROL = 'Appen er ikke forbundet til overvågningen endnu.';
// Ark der kræver forbindelse: siger det kort og har en knap direkte til forbindelsen.
const notConnected = (title, back = closeButton()) => sheet(
  el('h2', '', title), el('p', 'muted', NO_CONTROL), action('Forbind', 'primary', openAppSettings), back,
);
const SEND_FAILED = 'Kunne ikke sende til overvågningen';

async function server(path, options = {}) {
  const headers = { Authorization: `Bearer ${saved.serverPassword}` };
  if (options.body) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(`${SERVER}${path}`, { ...options, headers, cache: 'no-store' });
  } catch {
    throw new Error('Ingen forbindelse til serveren');
  }
  if (response.status === 401) throw new LoginRejected('Forkert kode');
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Serveren svarede ${response.status}`);
  return data;
}

async function postCommand(command) {
  try {
    if (useServer()) {
      await server('/api/command', { method: 'POST', body: JSON.stringify({ command }) });
      saved.commandSentAt = Date.now();
      save();
      return true;
    }
    const response = await fetch(controlUrl(), { method: 'POST', body: command });
    return response.ok;
  } catch {
    return false;
  }
}

async function sendCommand(command, until) {
  $('sheet').close();
  if (!await postCommand(command)) return toast(SEND_FAILED);
  saved.pauseUntil = until;
  save();
  render();
  toast(until ? `Ingen besked før ${shortDate(until)}` : 'Pause slået fra');
}

function pauseDays(days) {
  sendCommand(`pause ${days}`, isoDate(addDays(new Date(), days)));
}

function openPause() {
  if (!hasControl()) {
    return notConnected('Pause');
  }
  const nodes = [
    el('h2', '', 'Pause for afbud'),
    el('p', 'muted', 'Skjuler tider i den valgte periode. Senere afbud giver stadig besked.'),
    action(`Har vasket (${washPauseDays()} dage)`, 'primary', () => pauseDays(washPauseDays())),
    action('3 dage', 'secondary', () => pauseDays(3)),
    action('7 dage', 'secondary', () => pauseDays(7)),
    action('14 dage', 'secondary', () => pauseDays(14)),
  ];
  if (activePause()) nodes.push(action('Slå pause fra', 'secondary', () => sendCommand('resume', null)));
  nodes.push(action('Tilbage', 'secondary', openMenu));
  sheet(...nodes);
}

// En pause sat fra notifikationen kendes kun af ntfy, så den hentes herfra.
// Med serveren kommer den i stedet med status (se syncStatus).
async function syncPause() {
  if (useServer() || !saved.topic) return;
  try {
    const response = await fetch(`${controlUrl()}/json?poll=1&since=12h`);
    const messages = (await response.text()).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const before = saved.pauseUntil;
    for (const message of messages) {
      if (message.event !== 'message') continue;
      const sent = new Date(message.time * 1000);
      const [word, days] = (message.message || '').trim().toLowerCase().split(/\s+/);
      if (word === 'washed') saved.pauseUntil = isoDate(addDays(sent, washPauseDays()));
      else if (word === 'pause' && /^\d+$/.test(days || '')) saved.pauseUntil = isoDate(addDays(sent, Number(days)));
      else if (word === 'resume') saved.pauseUntil = null;
    }
    if (saved.pauseUntil === before) return;
    save();
    render();
  } catch {
    // Pausevisningen er ikke vigtig nok til at forstyrre.
  }
}

function field(text, input) {
  const label = el('label', '', text);
  label.append(input);
  return label;
}

function numberField(draft, key, text, min, max) {
  const input = el('input');
  Object.assign(input, { type: 'number', inputMode: 'numeric', required: true, min, max, value: draft[key] });
  input.addEventListener('input', () => { draft[key] = input.value; });
  return field(text, input);
}

function timeField(draft, key, text) {
  const input = el('input');
  Object.assign(input, { type: 'time', required: true, value: draft[key] });
  input.addEventListener('input', () => { draft[key] = input.value; });
  return field(text, input);
}

function selectField(draft, key, text, options) {
  const select = el('select');
  select.append(...options.map(([value, name]) => {
    const option = el('option', '', name);
    option.value = value;
    option.selected = value === draft[key];
    return option;
  }));
  select.addEventListener('change', () => { draft[key] = select.value; });
  return field(text, select);
}

function toggleField(draft, key, text) {
  const input = el('input');
  Object.assign(input, { type: 'checkbox', checked: draft[key] === 'true' });
  input.addEventListener('change', () => { draft[key] = String(input.checked); });
  input.setAttribute('role', 'switch');
  const label = el('label', 'toggle', text);
  label.append(input);
  return label;
}

function weekdayField(draft, key, text) {
  const chosen = new Set(draft[key].split(',').filter(Boolean));
  const days = el('div', 'weekdays');
  days.append(...SETTING_WEEKDAYS.map((name) => {
    const button = el('button', 'weekday', name);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(chosen.has(name)));
    button.addEventListener('click', () => {
      if (chosen.has(name)) chosen.delete(name);
      else chosen.add(name);
      button.setAttribute('aria-pressed', String(chosen.has(name)));
      draft[key] = SETTING_WEEKDAYS.filter((day) => chosen.has(day)).join(',');
    });
    return button;
  }));
  const group = el('div', 'group');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', text);
  group.append(el('span', 'muted', text), days);
  return group;
}

// En sektion der viser sine værdier på én linje og foldes ud ved tryk.
function section(title, summarize, fields, open = false) {
  const details = el('details', 'section');
  details.open = open;
  const head = el('summary');
  const value = el('span', 'value', summarize());
  head.append(el('span', 'title', title), value);
  details.append(head, el('div', 'fields'));
  details.lastChild.append(...fields);
  const update = () => { value.textContent = summarize(); };
  for (const type of ['input', 'change', 'click']) details.addEventListener(type, update);
  return details;
}

const onOff = (value) => (value === 'true' ? 'Til' : 'Fra');
const minutesText = (value, never = 'aldrig') => {
  const minutes = Number(value);
  if (!minutes) return never;
  if (minutes % 1440 === 0) return `${minutes / 1440} dag før`;
  if (minutes % 60 === 0) return `${minutes / 60} t før`;
  return `${minutes} min før`;
};

function startOptions(anyText) {
  const starts = view.days[0]?.slots.map((slot) => slot.start) || SLOT_STARTS;
  return [['', anyText], ...starts.map((start) => [start, start])];
}

function settingsProblem(draft) {
  if (!hasControl()) return NO_CONTROL;
  if (useServer() && !saved.settingsFromServer) {
    syncStatus();
    return 'Henter dine indstillinger fra overvågningen. Prøv igen om et øjeblik.';
  }
  if (!draft.NOTIFY_WEEKDAYS) return 'Vælg mindst én ugedag.';
  for (const prefix of ['NOTIFY']) {
    const earliest = draft[`${prefix}_EARLIEST_START`];
    const latest = draft[`${prefix}_LATEST_START`];
    if (earliest && latest && earliest > latest) return 'Tidligste start ligger efter seneste start.';
  }
  return null;
}

async function saveSettings(draft, button, message) {
  const inputs = [...$('sheetBody').querySelectorAll('input')];
  if (!inputs.every((input) => input.reportValidity())) return;
  message.textContent = settingsProblem(draft) || '';
  if (message.textContent) return;
  button.disabled = true;
  const sent = await postCommand(`settings ${JSON.stringify(draft)}`);
  button.disabled = false;
  if (!sent) {
    message.textContent = `${SEND_FAILED}.`;
    return;
  }
  saved.settings = draft;
  save();
  $('sheet').close();
}

function settingsSheet(title, intro, draft, fields, extra = []) {
  const message = el('p', 'error');
  message.setAttribute('role', 'alert');
  const saveButton = action('Gem', 'primary', () => saveSettings(draft, saveButton, message));
  sheet(
    el('h2', '', title), ...(intro ? [el('p', 'muted', intro)] : []), ...fields, message,
    saveButton, ...extra, action('Tilbage', 'secondary', openMenu),
  );
}

function sendTest(button) {
  button.disabled = true;
  postCommand('test').then((sent) => {
    button.textContent = sent ? 'Sendt' : SEND_FAILED;
  });
}

function openNotifications() {
  const draft = settings();
  const test = action('Send testbesked', 'secondary', () => sendTest(test));
  test.disabled = !hasControl();
  settingsSheet('Notifikationer', '', draft, [
    toggleField(draft, 'NOTIFY_ENABLED', 'Besked om afbud'),
    section('Hvilke afbud', () => windowSummary(draft, 'NOTIFY'), [
      numberField(draft, 'NOTIFY_MAX_DAYS_AHEAD', 'Op til så mange dage frem', 1, 30),
      weekdayField(draft, 'NOTIFY_WEEKDAYS', 'Ugedage'),
      selectField(draft, 'NOTIFY_EARLIEST_START', 'Tidligste start', startOptions('Alle tider')),
      selectField(draft, 'NOTIFY_LATEST_START', 'Seneste start', startOptions('Alle tider')),
      numberField(draft, 'NOTIFY_MIN_LEAD_MINUTES', 'Ignorér tider der starter om under (minutter)', 0, 720),
      numberField(draft, 'NOTIFY_URGENT_DAYS', 'Høj prioritet inden for (dage)', 0, 30),
      numberField(draft, 'WASH_PAUSE_DAYS', 'Dage på pause efter "Har vasket"', 1, 30),
    ]),
    section('Stille tid', () => `${draft.QUIET_START}–${draft.QUIET_END} · væk kun for ${draft.NOTIFY_NIGHT_DAYS} dage frem`, [
      timeField(draft, 'QUIET_START', 'Fra'),
      timeField(draft, 'QUIET_END', 'Til'),
      numberField(draft, 'NOTIFY_NIGHT_DAYS', 'Væk mig kun for tider inden for (dage)', 0, 30),
    ]),
    section('Min vask', () => [
      draft.NOTIFY_MACHINE_DONE === 'true' ? 'færdig' : '',
      draft.NOTIFY_MACHINE_ALMOST_DONE_MINUTES !== '0' ? `næsten færdig (${draft.NOTIFY_MACHINE_ALMOST_DONE_MINUTES} min)` : '',
      draft.NOTIFY_BOOKING_REMINDER_MINUTES !== '0' ? `påmindelse ${minutesText(draft.NOTIFY_BOOKING_REMINDER_MINUTES)}` : '',
    ].filter(Boolean).join(' · ') || 'Ingen beskeder', [
    toggleField(draft, 'NOTIFY_MACHINE_DONE', 'Besked når min maskine er færdig'),
    selectField(draft, 'NOTIFY_MACHINE_ALMOST_DONE_MINUTES', 'Besked med vibration før min maskine er færdig', [
      ['0', 'Aldrig'], ['1', '1 minut før'], ['2', '2 minutter før'], ['3', '3 minutter før'],
      ['5', '5 minutter før'], ['10', '10 minutter før'],
    ]),
    selectField(draft, 'NOTIFY_BOOKING_REMINDER_MINUTES', 'Påmind mig før min tid', [
      ['0', 'Aldrig'], ['15', '15 minutter før'], ['30', '30 minutter før'],
      ['60', '1 time før'], ['120', '2 timer før'], ['1440', '1 dag før'],
    ]),
    ]),
  ], [test]);
}

function openAppSettings() {
  const password = el('input');
  password.type = 'password';
  password.value = saved.serverPassword || '';
  password.autocomplete = 'off';
  const topic = el('input');
  topic.value = saved.topic || '';
  topic.autocapitalize = 'off';
  topic.spellcheck = false;
  const draft = { start: String(saved.startLaundry || HOME_CALENDAR_ID) };
  const laundries = saved.laundries?.length ? saved.laundries : [{ id: calendarId, title: view.place }];
  sheet(
    el('h2', '', 'Forbindelse'),
    field('Kode til Vasketider', password),
    field('ntfy-emne (den gamle vej, bruges kun uden kodeord)', topic),
    selectField(draft, 'start', 'Åbn på vaskeri', laundries.map(({ id, title }) => [String(id), title])),
    action('Gem', 'primary', () => {
      saved.serverPassword = password.value.trim();
      saved.topic = topic.value.trim();
      saved.startLaundry = Number(draft.start);
      save();
      storeWorkerConfig();
      $('sheet').close();
      syncPause();
      syncStatus();
    }),
    action('Tilbage', 'secondary', openMenu),
  );
}

// Via ntfy melder tjekket sig hver time og ved ændringer. Via serveren skrives status ved hvert
// tjek (hvert 2. minut), så her er noget galt langt hurtigere.
const STATUS_STALE_MS = 2 * 60 * 60 * 1000;
const SERVER_STATUS_STALE_MS = 10 * 60 * 1000;
const statusUrl = () => `${NTFY}/${encodeURIComponent(saved.topic)}-status`;

async function fetchStatus() {
  if (useServer()) {
    const { status } = await server('/api/status');
    return status ? { ...status, sent: Date.parse(status.at) } : null;
  }
  const response = await fetch(`${statusUrl()}/json?poll=1&since=12h`);
  if (!response.ok) throw new Error('Status kunne ikke hentes');
  const messages = (await response.text()).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const latest = messages.filter((message) => message.event === 'message').pop();
  return latest ? { ...JSON.parse(latest.message), sent: latest.time * 1000 } : null;
}

function timeAgo(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'lige nu';
  if (minutes < 60) return `for ${minutes} min siden`;
  return `for ${Math.floor(minutes / 60)} t ${minutes % 60} min siden`;
}

function card(title, rows) {
  const box = el('section', 'card');
  box.append(el('h3', '', title));
  for (const [label, value] of rows.filter(Boolean)) {
    const row = el('div', 'card-row');
    row.append(el('span', 'muted', label), el('span', '', value));
    box.append(row);
  }
  return box;
}

const keyList = (keys) => keys.map(keyLabel).join(', ');

function statusNodes(status, now = Date.now()) {
  const server = status.settings || {};
  const health = statusHealth(status, now);
  const banner = el('p', `health-line${health.ok ? '' : ' bad'}`, health.text);
  const pause = status.pause_until && status.pause_until.slice(0, 10) > isoDate(new Date(now))
    ? shortDate(status.pause_until.slice(0, 10)) : null;
  const nodes = [
    banner,
    card('Bookinger', [
      ['Tilbage', String(status.remaining ?? '?')],
      ['Besked om afbud', server.NOTIFY_ENABLED === 'true' ? 'Til' : 'Fra'],
      pause && ['Pause til', pause],
      status.cancelled?.length && ['Slettet af dig, bookes ikke igen', keyList(status.cancelled)],
    ]),
    card('Ønsker', [
      ...(status.wishes || []).map((wish, i) => [`${i + 1}. ${wishTitle(wish)}`, wishState(wish)]),
      !status.wishes?.length && ['Ingen', ''],
      status.last_wash && ['Seneste vask', shortDate(status.last_wash)],
      status.prebook_failed?.length && ['Fejlede, prøves igen om lidt', keyList(status.prebook_failed)],
    ]),
  ];
  if (status.log?.length) nodes.push(card('Seneste hændelser', status.log.map((note) => [note.slot, note.text])));
  return nodes;
}

async function openStatus() {
  const title = el('h2', '', 'Overvågning');
  const back = action('Tilbage', 'secondary', openMenu);
  if (!hasControl()) return notConnected('Overvågning', back);
  const loading = el('p', 'muted', 'Henter...');
  sheet(title, loading, back);
  let nodes;
  try {
    const status = await fetchStatus();
    lastStatus = status;
    renderHealth();
    nodes = status ? statusNodes(status) : [el('p', 'health-line bad', 'Intet hørt fra overvågningen de sidste 12 timer. Serveren kan være nede.')];
  } catch {
    nodes = [el('p', '', 'Kunne ikke hente status.')];
  }
  // Arket kan være lukket eller skiftet, mens der blev hentet.
  if (loading.isConnected) sheet(title, ...nodes, back);
}

// --- Push-notifikationer direkte fra vores server ----------------------------------------------

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function keyBytes(base64) {
  const padded = base64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function sameKey(subscription, key) {
  const old = subscription.options?.applicationServerKey;
  return Boolean(old) && new Uint8Array(old).join() === keyBytes(key).join();
}

const deviceLabel = () => (/Android/i.test(navigator.userAgent) ? 'Android' : /iPhone|iPad/i.test(navigator.userAgent) ? 'iPhone' : 'Browser');

async function currentSubscription() {
  const registration = await navigator.serviceWorker.ready;
  return registration.pushManager.getSubscription();
}

async function storeWorkerConfig() {
  if (!('caches' in window)) return;
  const cache = await caches.open(CONFIG_CACHE);
  if (saved.serverPassword) {
    await cache.put('config', new Response(JSON.stringify({ server: SERVER, password: saved.serverPassword })));
  } else {
    await cache.delete('config');
  }
}

async function enablePush() {
  if (await Notification.requestPermission() !== 'granted') throw new Error('Notifikationer blev ikke tilladt.');
  const { key } = await server('/api/key');
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  // Serveren har fået ny nøgle: det gamle abonnement kan ikke modtage noget mere.
  if (subscription && !sameKey(subscription, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
  await storeWorkerConfig();
  await server('/api/subscribe', {
    method: 'POST', body: JSON.stringify({ subscription: subscription.toJSON(), label: deviceLabel() }),
  });
  saved.pushOn = true;
  save();
}

async function disablePush() {
  const subscription = await currentSubscription();
  if (subscription) {
    await server('/api/subscribe', { method: 'DELETE', body: JSON.stringify({ endpoint: subscription.endpoint }) });
    await subscription.unsubscribe();
  }
  saved.pushOn = false;
  save();
}

// Ved hver start: serveren kan have glemt telefonen (fx efter en fejl), så den mindes om den.
async function resyncPush() {
  if (!pushSupported() || !useServer()) return;
  try {
    await storeWorkerConfig();
    const subscription = await currentSubscription();
    if (!subscription || Notification.permission !== 'granted') {
      if (saved.pushOn) {
        saved.pushOn = false;
        save();
      }
      return;
    }
    await server('/api/subscribe', {
      method: 'POST', body: JSON.stringify({ subscription: subscription.toJSON(), label: deviceLabel() }),
    });
  } catch {
    // Prøves igen ved næste start.
  }
}

async function openPush() {
  const title = el('h2', '', 'Beskeder på denne telefon');
  const back = action('Tilbage', 'secondary', openMenu);
  if (!pushSupported()) {
    return sheet(title, el('p', 'muted', 'Denne browser kan ikke få notifikationer. På iPhone skal appen først lægges på hjemmeskærmen.'), back);
  }
  if (!useServer()) return notConnected('Beskeder på denne telefon', back);
  const subscription = await currentSubscription();
  const on = Boolean(subscription) && Notification.permission === 'granted';
  const text = on ? 'Til. Beskeder fra overvågningen kommer direkte til denne telefon.'
    : Notification.permission === 'denied' ? 'Blokeret. Tillad notifikationer for appen i telefonens indstillinger.'
      : 'Fra.';
  const message = el('p', 'error');
  message.setAttribute('role', 'alert');
  const toggle = action(on ? 'Slå fra' : 'Slå til', on ? 'secondary' : 'primary', async () => {
    toggle.disabled = true;
    message.textContent = '';
    try {
      if (on) await disablePush();
      else await enablePush();
      openPush();
    } catch (error) {
      message.textContent = error.message;
      toggle.disabled = false;
    }
  });
  const test = action('Send testnotifikation', 'secondary', async () => {
    test.disabled = true;
    try {
      await server('/api/test', { method: 'POST', body: '{}' });
      test.textContent = 'Sendt. Den kommer om et øjeblik.';
    } catch (error) {
      test.textContent = error.message;
    }
  });
  test.hidden = !on;
  sheet(title, el('p', on ? '' : 'muted', text), message, toggle, test, back);
}

// Opsætningslink: https://vasketid.duckdns.org/#server=<kodeord>. Kodeordet efter # sendes aldrig til
// serveren og fjernes straks fra adresselinjen.
function readSetupLink() {
  const match = location.hash.match(/^#server=([A-Za-z0-9_-]{16,})$/);
  if (!match) return;
  saved.serverPassword = match[1];
  save();
  history.replaceState(null, '', location.pathname);
  storeWorkerConfig();
  toast('Forbundet til overvågningen');
}

function menuRow(label, value, onClick, className = '') {
  const row = el('button', `menu-row ${className}`.trim());
  row.append(el('span', 'title', label), el('span', 'value', value || ''), el('span', 'chevron', '›'));
  row.addEventListener('click', onClick);
  return row;
}

function menuGroup(title, ...rows) {
  const group = el('div', 'menu-group');
  group.append(...rows);
  return [el('h3', '', title), group];
}

async function logOut() {
  // Koden er login: uden den får telefonen heller ingen notifikationer. Overvågningen kører videre
  // med indstillingerne, så appen beholder dem.
  try {
    if (saved.pushOn) await disablePush();
  } catch {
    // Serveren fjerner selv telefonen, når push-tjenesten melder den væk.
  }
  localStorage.setItem('vaskeri', JSON.stringify({ settings: saved.settings }));
  delete saved.serverPassword;
  await storeWorkerConfig();
  location.reload();
}

function openMenu() {
  const current = settings();
  const until = activePause();
  const health = hasControl() && lastStatus !== undefined ? statusHealth(lastStatus) : null;
  const eVaskeri = menuRow('e-vaskeri-appen', 'Åbn', () => { location.href = E_VASKERI_APP; });
  sheet(
    el('h2', '', 'Indstillinger'),
    ...menuGroup(
      'Booking',
      menuRow('Ønsker', wishList().length ? `${wishList().length} på listen` : 'Ingen', openWishes),
    ),
    ...menuGroup(
      'Beskeder',
      menuRow('Notifikationer', onOff(current.NOTIFY_ENABLED), openNotifications),
      menuRow('Pause', until ? `Til ${shortDate(until)}` : 'Fra', openPause),
      menuRow('Denne telefon', saved.pushOn ? 'Til' : 'Fra', openPush),
    ),
    ...menuGroup(
      'Overvågning',
      menuRow('Status', health ? (health.ok ? 'Kører' : 'Problem') : '', openStatus, health && !health.ok ? 'warn' : ''),
    ),
    ...menuGroup(
      'Konto',
      menuRow('Forbindelse', useServer() ? 'Forbundet' : (saved.topic ? 'Via ntfy' : 'Ikke forbundet'), openAppSettings),
      eVaskeri,
      menuRow('Log ud', '', logOut, 'danger-row'),
    ),
    closeButton(),
  );
}

let toastTimer;
function toast(text) {
  const node = $('toast');
  node.textContent = text;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 3500);
}

function showLogin(message) {
  $('app').hidden = true;
  $('login').hidden = false;
  $('loginError').hidden = !message;
  $('loginError').textContent = message || '';
}

async function submitLogin(event) {
  event.preventDefault();
  const before = saved.serverPassword;
  saved.serverPassword = $('password').value.trim();
  $('loginButton').disabled = true;
  try {
    await server('/api/status');
    save();
    storeWorkerConfig();
    $('password').value = '';
    showApp();
    resyncPush();
  } catch (error) {
    saved.serverPassword = before;
    showLogin(error instanceof LoginRejected ? 'Forkert kode.' : error.message);
  } finally {
    $('loginButton').disabled = false;
  }
}

function showApp() {
  $('login').hidden = true;
  $('app').hidden = false;
  refresh();
}

$('loginForm').addEventListener('submit', submitLogin);
$('refresh').addEventListener('click', refresh);
$('menu').addEventListener('click', openMenu);
$('pauseChip').addEventListener('click', openPause);
$('health')?.addEventListener('click', openStatus);
$('laundry').addEventListener('change', (event) => switchLaundry(Number(event.target.value)));
$('more').addEventListener('click', () => { daysShown += 30; refresh(); });
$('sheet').addEventListener('click', (event) => { if (event.target === $('sheet')) $('sheet').close(); });
window.addEventListener('hashchange', flashHash);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('app').hidden) refresh();
});

// Træk ned øverst på siden for at opdatere.
const PULL_DISTANCE = 70;
let pullStart = null;
document.addEventListener('touchstart', (event) => {
  pullStart = window.scrollY === 0 && !$('sheet').open && !$('app').hidden ? event.touches[0].clientY : null;
}, { passive: true });
document.addEventListener('touchmove', (event) => {
  if (pullStart === null) return;
  const distance = Math.max(0, Math.min(event.touches[0].clientY - pullStart, PULL_DISTANCE * 1.5));
  $('app').style.transform = distance ? `translateY(${distance / 3}px)` : '';
  $('refresh').classList.toggle('armed', distance >= PULL_DISTANCE);
}, { passive: true });
document.addEventListener('touchend', () => {
  if (pullStart === null) return;
  const armed = $('refresh').classList.contains('armed');
  pullStart = null;
  $('app').style.transform = '';
  $('refresh').classList.remove('armed');
  if (armed) refresh();
});

setInterval(tickLive, LIVE_TICK_MS);
setInterval(() => { if (!document.hidden && !$('app').hidden) renderNext(); }, 30 * 1000);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js');
  // Et tryk på en notifikation, mens appen er åben: hop til datoen og hent friske tider.
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type !== 'open' || typeof event.data.hash !== 'string') return;
    if (event.data.hash) location.hash = event.data.hash;
    refresh();
  });
}
// Før Fase A gemte telefonen e-vaskeri-login og session. Det hører nu kun til på serveren.
if (saved.user || saved.password || saved.session) {
  delete saved.user;
  delete saved.password;
  delete saved.session;
  save();
}
// Før ønskerne: forhåndsbookinger og autobookinger. Status fra overvågningen erstatter dem.
for (const old of ['prebooks', 'prebookSwap', 'prebookSentAt', 'autobooked']) {
  if (old in saved) {
    delete saved[old];
    save();
  }
}
readSetupLink();
resyncPush();
if (saved.serverPassword) showApp();
else showLogin();
