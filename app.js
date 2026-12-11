'use strict';

// Den gamle adresse (GitHub Pages) sender videre til appen på vores server. Den gamle app gemte
// e-vaskeri-login på telefonen; det slettes her, før der sendes videre.
if (location.hostname.endsWith('github.io')) {
  try { localStorage.clear(); } catch { /* intet at slette */ }
  location.replace(`https://vasketid.duckdns.org/${location.hash}`);
  throw new Error('Flyttet til https://vasketid.duckdns.org');
}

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
  WASH_PAUSE_QUIET: 'false',
  NOTIFY_MACHINE_DONE: 'false',
  NOTIFY_MACHINE_ALMOST_DONE_MINUTES: '0',
  NOTIFY_MACHINE_DONE_VIBRATE: 'true',
  NOTIFY_MACHINE_ALMOST_DONE_VIBRATE: 'true',
  NOTIFY_BOOKING_REMINDER_MINUTES: '0',
  AUTOBOOK_ENABLED: 'false',
  AUTOBOOK_MAX_DAYS_AHEAD: '7',
  AUTOBOOK_WEEKDAYS: ALL_WEEKDAYS,
  AUTOBOOK_EARLIEST_START: '',
  AUTOBOOK_LATEST_START: '',
  AUTOBOOK_KEEP_FREE: '1',
  AUTOBOOK_PREFERRED_STARTS: '',
  AUTOBOOK_SLOTS: '',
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

// Tiden bag en forhåndsbooking, som kalenderen viser den lige nu. Kun hjemmevaskeriet,
// og kun hvis dagen er hentet.
function prebookSlot(key) {
  if (!view.place || calendarId !== HOME_CALENDAR_ID) return null;
  return view.days.find((d) => d.date === key.slice(0, 10))?.slots.find((s) => s.start === key.slice(11)) || null;
}

const PREBOOK_STATUS = { free: 'ledig nu', max: 'ledig nu', taken: 'optaget' };
const PREBOOK_STATUS_LONG = {
  free: 'Tiden er ledig lige nu. Overvågningen booker den ved næste tjek.',
  max: 'Tiden er ledig lige nu, men du har ingen booking fri.',
  taken: 'Tiden er stadig optaget af en anden.',
};

function prebookDetail(key) {
  const status = PREBOOK_STATUS[prebookSlot(key)?.kind];
  return status ? `${status} · ${swapShort(swapChoice(key))}` : swapShort(swapChoice(key));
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

// Mine tider: bookinger og forhåndsbookinger som små kort i én vandret række, der kan swipes.
// Rækken er lige høj uanset hvor mange tider der er; den næste tid er det første, fremhævede kort.
function bookingTile(booking, next) {
  const active = isActive(booking);
  const auto = isAutobooked(booking.place, booking.date, booking.start);
  const today = booking.date === isoDate(new Date());
  const tile = el('button', `tile${next ? ' next' : ''}${today ? ' today' : ''}${active ? ' active' : ''}${auto ? ' auto' : ''}`);
  const minutes = Math.ceil((new Date(`${booking.date}T${booking.start}:00`) - new Date()) / 60000);
  const where = booking.place === view.place ? booking.machines : `${booking.place} · ${booking.machines}`;
  let tag = auto ? 'Auto' : 'Booket';
  if (next) tag = minutes <= 0 ? `I gang · slutter ${booking.end}` : untilText(minutes, booking.date);
  tile.append(
    el('span', 'tile-tag', tag),
    el('strong', 'tile-day', dayText(booking.date)),
    el('span', 'tile-time', `${booking.start}–${booking.end}`),
    el('span', 'tile-where', where),
  );
  tile.setAttribute('aria-label', `${active ? 'I gang' : 'Booket'} ${dayText(booking.date)} ${booking.start}–${booking.end}, ${where}${auto ? ', autobooket' : ''}`);
  tile.addEventListener('click', () => {
    if (booking.place !== view.place || !showInCalendar(booking.date, booking.start)) openBooking(booking);
  });
  return tile;
}

function prebookTile(key) {
  const date = key.slice(0, 10);
  const start = key.slice(11);
  const slot = prebookSlot(key);
  const open = slot?.kind === 'free' || slot?.kind === 'max';
  const tile = el('button', `tile pre${open ? ' open' : ''}`);
  tile.append(
    el('span', 'tile-tag', open ? 'Ledig nu' : 'Venter'),
    el('strong', 'tile-day', dayText(date)),
    el('span', 'tile-time', slot?.end ? `${start}–${slot.end}` : start),
    // "Venter" står allerede i mærkaten; ellers står der, hvad der gives op for tiden.
    // Står et andet vaskeri fremme, kendes tidens tilstand ikke; så vises hvor tiden er.
    el('span', 'tile-where', swapChoice(key) !== 'wait' ? swapShort(swapChoice(key))
      : slot ? (open ? 'ledig nu' : 'optaget nu') : (homePlace() || 'venter')),
  );
  tile.setAttribute('aria-label', `Forhåndsbooking ${dayText(date)} ${start}, ${prebookDetail(key)}`);
  tile.addEventListener('click', () => {
    if (calendarId !== HOME_CALENDAR_ID || !showInCalendar(date, start)) openPrebook(key);
  });
  return tile;
}

// Et tryk på et kort ruller kalenderen hen til tiden og får cellen til at lyse kort op.
// Falsk, hvis tiden ikke står i kalenderen (et andet vaskeri, længere frem, eller dagen er slut).
function showInCalendar(date, start) {
  const row = $(`d${date}`);
  const index = view.days[0]?.slots.findIndex((slot) => slot.start === start);
  const target = row && index >= 0 ? row.querySelectorAll('.cell')[index] : null;
  if (!target) return false;
  target.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  target.classList.remove('spot');
  void target.offsetWidth; // Starter animationen forfra ved endnu et tryk.
  target.classList.add('spot');
  // Timer i stedet for animationend: uden animation (reduceret bevægelse) kommer den aldrig.
  setTimeout(() => target.classList.remove('spot'), 1900);
  return true;
}

// Kaldes også hvert halve minut, så nedtællingen på det første kort passer.
function renderNext() {
  renderBookings();
}

function renderBookings() {
  const box = $('bookings');
  if (!box) return;
  // En gemt index.html fra før kortene kan stadig have det gamle "næste tid"-felt.
  if ($('nextBooking')) $('nextBooking').hidden = true;
  const next = nextBooking();
  const now = new Date();
  const nowKey = `${isoDate(now)} ${clock(now.getHours() * 60 + now.getMinutes())}`;
  const upcoming = bookings.filter((booking) => `${booking.date} ${booking.end}` > nowKey);
  const waiting = prebooks();
  box.hidden = !upcoming.length && !waiting.length;
  const count = box.querySelector('.count');
  if (count) count.textContent = upcoming.length + waiting.length;
  const tiles = [
    ...upcoming.map((booking) => [`${booking.date} ${booking.start}`, bookingTile(booking, booking === next)]),
    ...waiting.map((key) => [key, prebookTile(key)]),
  ].sort(([a], [b]) => a.localeCompare(b));
  const list = $('bookingList');
  const scroll = list.scrollLeft;
  list.replaceChildren(...tiles.map(([, tile]) => tile));
  list.scrollLeft = scroll;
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
    syncPrebooks();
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
  // Bygges uden for siden og sættes ind på én gang: en tom kalender et øjeblik ville gøre siden kort,
  // og så hopper telefonen op til toppen.
  const calendar = document.createDocumentFragment();
  renderLaundries();
  renderPause();
  renderNext();
  renderBookings();
  renderHealth();
  renderLive();
  if (!view.days.length) {
    $('calendar').replaceChildren();
    return;
  }
  renderStatus();

  const legend = el('div', 'legend');
  legend.setAttribute('aria-hidden', 'true');
  calendar.append(legend);
  const head = el('div', 'row head');
  head.append(el('span'));
  view.days[0].slots.forEach((slot) => head.append(el('span', '', slot.start)));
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
    const label = el('div', 'day');
    label.append(el('strong', '', day.date === today ? 'i dag' : WEEKDAYS[date.getDay()]), el('span', '', shortDate(day.date)));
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
  $('calendar').replaceChildren(calendar);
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
const LEGEND = [['free', 'Fri'], ['max', MAX_TEXT], ['mine', 'Min tur'], ['auto', 'Min tur (Auto)'], ['pre', 'Forhåndsbooket'], ['taken', 'Optaget']];

function cell(day, slot) {
  // Kalenderen viser en tid i gang som passeret. Kun forsiden ved, at den er din.
  // Listen fra forsiden kan være forældet lige efter en sletning, så tiden skal også være nu.
  const booking = slot.kind === 'mine' ? null : bookingAt(day.date, slot.start);
  const active = Boolean(booking) && isActive(booking);
  const waiting = slot.kind !== 'mine' && slot.kind !== 'past' && isPrebooked(day, slot);
  const kind = active ? 'active' : waiting ? 'pre' : slot.kind;
  const auto = kind === 'mine' && isAutobooked(view.place, day.date, slot.start);
  const interactive = ['free', 'mine', 'max', 'active', 'pre'].includes(kind)
    || (kind === 'taken' && calendarId === HOME_CALENDAR_ID);
  // En forhåndsbooking viser, om tiden er ledig eller optaget lige nu, med "venter" småt nedenunder.
  const open = kind === 'pre' && (slot.kind === 'free' || slot.kind === 'max');
  const text = kind === 'pre' ? (open ? 'Ledig' : 'Optaget') : CELL_TEXT[auto ? 'auto' : kind];
  const node = el(interactive ? 'button' : 'div', `cell ${kind}${auto ? ' auto' : ''}${open ? ' open' : ''}`, text);
  // "Min tur (Auto)" er for bredt til én linje i en celle, så (Auto) står småt nedenunder.
  if (auto) node.append(el('small', '', '(Auto)'));
  if (kind === 'pre') node.append(el('small', '', 'venter'));
  if (interactive) {
    const label = auto ? 'Min tur, booket automatisk' : kind === 'max' ? MAX_TEXT
      : kind === 'pre' ? `Forhåndsbooket, ${open ? 'ledig lige nu' : 'optaget af en anden'}` : CELL_TEXT[kind];
    node.setAttribute('aria-label', `${describe(day, slot)}, ${label}`);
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
    const givers = calendarId === HOME_CALENDAR_ID ? prebooks().filter((k) => swapChoice(k) === key) : [];
    const auto = [
      ...(isAutobooked(view.place, day.date, slot.start) ? [el('p', 'muted', 'Booket automatisk.')] : []),
      ...givers.map((k) => el('p', '', `Slettes, hvis forhåndsbookingen ${keyLabel(k)} bliver ledig.`)),
    ];
    return sheet(
      title, el('p', '', view.place), ...auto,
      action('Slet booking', 'danger', () => confirmCancel(day, slot)), closeButton(),
    );
  }
  if (isPrebooked(day, slot)) return openPrebook(slotKey(day, slot));
  if (slot.kind === 'taken') {
    return sheet(
      title, el('p', 'muted', 'Optaget af en anden.'),
      el('p', 'muted', 'Forhåndsbook, og overvågningen booker tiden, hvis den bliver ledig. Du vælger, om den skal vente på en fri booking, eller hvilken af dine tider der skal give plads.'),
      action('Forhåndsbook denne tid', 'primary', () => choosePrebook(slotKey(day, slot))),
      closeButton(),
    );
  }
  if (slot.kind === 'max') {
    const nodes = [title, el('p', 'muted', 'Tiden er ledig, men du har brugt alle dine bookinger.')];
    if (calendarId === HOME_CALENDAR_ID) {
      nodes.push(
        el('p', 'muted', 'Forhåndsbook, og overvågningen booker tiden, så snart du har en booking fri. Du vælger, om den skal vente på det, eller hvilken af dine tider der skal give plads.'),
        action('Forhåndsbook denne tid', 'primary', () => choosePrebook(slotKey(day, slot))),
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

// Forhåndsbookinger holdes af tjekket, som kun ser hjemmevaskeriet. Appen kender dem fra
// sine egne beskeder og fra tjekkets status.
const slotKey = (day, slot) => `${day.date} ${slot.start}`;
const nowKey = () => { const d = new Date(); return `${isoDate(d)} ${clock(d.getHours() * 60 + d.getMinutes())}`; };
// En tid du har booket selv, venter ikke længere, også før tjekket har nået at melde det.
const bookedHere = (key) => calendarId === HOME_CALENDAR_ID && view.days
  .find((d) => d.date === key.slice(0, 10))?.slots.find((s) => s.start === key.slice(11))?.kind === 'mine';
const prebooks = () => (saved.prebooks || []).filter((key) => key > nowKey() && !bookedHere(key)).sort();
const isPrebooked = (day, slot) => calendarId === HOME_CALENDAR_ID && prebooks().includes(slotKey(day, slot));
// Tjekket booker kun i hjemmevaskeriet.
const homePlace = () => saved.laundries?.find((l) => l.id === HOME_CALENDAR_ID)?.title
  || (calendarId === HOME_CALENDAR_ID ? view.place : null);
const isAutobooked = (place, date, start) => Boolean(place) && place === homePlace()
  && (saved.autobooked || []).includes(`${date} ${start}`);
const keyLabel = (key) => `${WEEKDAYS[localDate(key.slice(0, 10)).getDay()]} ${shortDate(key.slice(0, 10))} ${key.slice(11)}`;

// Hvad der giver plads, når du ingen booking har fri: 'wait' (intet, vent til en af dine bookinger
// er brugt), en af dine tider ('2026-12-17 15:00': slet netop den) eller 'auto' (den senest autobookede).
const swapChoice = (key) => saved.prebookSwap?.[key] || 'auto';

function swapText(choice) {
  if (choice === 'wait') return 'Venter, til en af dine bookinger er brugt. Intet slettes.';
  if (choice === 'auto') return 'Sletter din senest autobookede tid for at give plads.';
  return `Sletter din tid ${keyLabel(choice)} for at give plads.`;
}

function swapShort(choice) {
  if (choice === 'wait') return 'venter';
  if (choice === 'auto') return 'seneste auto';
  return `bytter ${keyLabel(choice)}`;
}

// Dine kommende tider i hjemmevaskeriet, som en forhåndsbooking kan bytte med.
const myHomeBookings = () => bookings
  .filter((b) => (!homePlace() || b.place === homePlace()) && `${b.date} ${b.start}` > nowKey())
  .map((b) => `${b.date} ${b.start}`);

function choosePrebook(key, back = closeButton('Annuller')) {
  if (!hasControl()) return notConnected('Forhåndsbooking');
  const current = prebooks().includes(key) ? swapChoice(key) : null;
  const mark = (choice) => (choice === current ? ' ✓' : '');
  const pick = (choice) => setPrebook(key, true, choice);
  const nodes = [
    el('h2', '', `Forhåndsbook ${keyLabel(key)}`),
    el('p', 'muted', 'Overvågningen booker tiden, når den er ledig. Har du en booking fri, bookes den bare. Hvis ikke, hvad skal så ske?'),
    action(`Vent, til en af mine bookinger er brugt${mark('wait')}`, 'primary', () => pick('wait')),
  ];
  const mine = myHomeBookings();
  if (mine.length) {
    nodes.push(el('h3', '', 'Eller slet en af mine tider'));
    for (const other of mine) {
      const auto = (saved.autobooked || []).includes(other);
      nodes.push(action(`Slet ${keyLabel(other)}${auto ? ' (auto)' : ''}${mark(other)}`, 'secondary', () => pick(other)));
    }
  }
  if ((saved.autobooked || []).length || current === 'auto') {
    nodes.push(action(`Slet den senest autobookede, når det sker${mark('auto')}`, 'secondary', () => pick('auto')));
  }
  nodes.push(back);
  sheet(...nodes);
}

async function setPrebook(key, add, choice = 'auto') {
  if (!hasControl()) {
    return notConnected('Forhåndsbooking');
  }
  $('sheet').close();
  const how = !add || choice === 'auto' ? '' : choice === 'wait' ? ' wait' : ` swap ${choice}`;
  if (!await postCommand(`${add ? 'prebook' : 'unprebook'} ${key}${how}`)) return toast(SEND_FAILED);
  const others = (saved.prebooks || []).filter((k) => k !== key);
  saved.prebooks = add ? [...others, key].sort() : others;
  saved.prebookSwap = { ...saved.prebookSwap };
  if (add && choice !== 'auto') saved.prebookSwap[key] = choice;
  else delete saved.prebookSwap[key];
  saved.prebookSentAt = Date.now();
  save();
  render();
  toast(add ? `Forhåndsbooket ${keyLabel(key)}` : 'Forhåndsbooking fjernet');
}

function openPrebook(key) {
  const day = calendarId === HOME_CALENDAR_ID ? view.days.find((d) => d.date === key.slice(0, 10)) : null;
  const slot = day?.slots.find((s) => s.start === key.slice(11));
  const nodes = [
    el('h2', '', slot ? describe(day, slot) : keyLabel(key)),
    el('p', 'muted', 'Forhåndsbooket. Overvågningen booker tiden, når den er ledig og du har en booking fri.'),
  ];
  const status = PREBOOK_STATUS_LONG[slot?.kind];
  if (status) nodes.push(el('p', '', status));
  nodes.push(el('p', '', swapText(swapChoice(key))));
  if (slot?.kind === 'free') {
    const bookNow = action('Book nu', 'primary', () => book(day.date, slot.index, bookNow));
    nodes.push(bookNow);
  }
  nodes.push(
    action('Skift, hvad der giver plads', 'secondary', () => choosePrebook(key, action('Tilbage', 'secondary', () => openPrebook(key)))),
    action('Fjern forhåndsbooking', 'danger', () => setPrebook(key, false)),
    closeButton(),
  );
  sheet(...nodes);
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

// Tjekket fjerner en forhåndsbooking, når den er booket eller tiden er gået. Kun en status
// sendt efter appens egen seneste besked må overskrive listen. Autobookingerne kendes kun herfra.
async function syncPrebooks() {
  if (!hasControl()) return;
  try {
    const status = await fetchStatus();
    lastStatus = status;
    renderHealth();
    if (!status) return;
    const before = JSON.stringify([saved.prebooks, saved.prebookSwap, saved.autobooked, saved.pauseUntil, saved.settings]);
    if (Array.isArray(status.autobooked)) saved.autobooked = status.autobooked;
    if (Array.isArray(status.prebook) && status.sent > (saved.prebookSentAt || 0)) {
      saved.prebooks = status.prebook;
      if (status.prebook_swap && typeof status.prebook_swap === 'object') saved.prebookSwap = status.prebook_swap;
    }
    // Med serveren står pausen i status (også en pause sat fra en notifikation). Kun en status
    // nyere end appens egen seneste kommando må overskrive den.
    if (useServer() && 'pause_until' in status && status.sent > (saved.commandSentAt || 0)) {
      saved.pauseUntil = status.pause_until || null;
      adoptSettings(status.settings);
    }
    if (JSON.stringify([saved.prebooks, saved.prebookSwap, saved.autobooked, saved.pauseUntil, saved.settings]) === before) return;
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
  if (until) chip.textContent = pauseText(until, 'Pause · ');
}

const controlUrl = () => `${NTFY}/${encodeURIComponent(saved.topic)}-styring`;
const settings = () => ({ ...DEFAULT_SETTINGS, ...saved.settings });
const washPauseDays = () => Number(settings().WASH_PAUSE_DAYS);
function pauseText(until, prefix = '') {
  return settings().WASH_PAUSE_QUIET === 'true'
    ? `${prefix}afbud før ${shortDate(until)} uden vibration`
    : `${prefix}ingen besked om afbud før ${shortDate(until)}`;
}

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
  toast(until ? pauseText(until).replace(/^./, (c) => c.toUpperCase()) : 'Pause slået fra');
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
// Med serveren kommer den i stedet med status (se syncPrebooks).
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

// AUTOBOOK_SLOTS: tider pr. ugedag, bedste først: "tor=15:00,12:30;lør=10:00".
function parseSlots(text) {
  const days = new Map();
  for (const part of (text || '').split(';')) {
    const [name, times = ''] = part.split('=');
    const starts = times.split(',').map((t) => t.trim()).filter(Boolean);
    if (SETTING_WEEKDAYS.includes(name?.trim()) && starts.length) days.set(name.trim(), starts);
  }
  return days;
}

const formatSlots = (days) => SETTING_WEEKDAYS.filter((d) => days.get(d)?.length)
  .map((d) => `${d}=${days.get(d).join(',')}`).join(';');

// Før tider pr. dag: ugedage + tidligste/seneste start + én fælles rækkefølge. Bruges til at
// udfylde den nye vælger første gang, så intet ændrer sig, før du selv ændrer det.
function slotsFromOld(draft) {
  const earliest = draft.AUTOBOOK_EARLIEST_START || '00:00';
  const latest = draft.AUTOBOOK_LATEST_START || '23:59';
  const preferred = (draft.AUTOBOOK_PREFERRED_STARTS || '').split(',').filter(Boolean);
  const inWindow = SLOT_STARTS.filter((t) => t >= earliest && t <= latest);
  const ordered = [...preferred.filter((t) => inWindow.includes(t)), ...inWindow.filter((t) => !preferred.includes(t))];
  const days = new Map();
  for (const day of (draft.AUTOBOOK_WEEKDAYS || '').split(',').filter(Boolean)) days.set(day, ordered);
  return formatSlots(days);
}

function slotsSummary(text) {
  const days = parseSlots(text);
  return days.size ? [...days].map(([day, starts]) => `${day} ${starts.join(' › ')}`).join(' · ') : 'ingen tider';
}

// En række pr. ugedag. Tryk på tiderne i den rækkefølge, du foretrækker dem: tallet er pladsen.
function dayTimesField(draft, key) {
  const days = parseSlots(draft[key]);
  const box = el('div', 'day-times');
  const draw = () => box.replaceChildren(...SETTING_WEEKDAYS.map((day) => {
    const row = el('div', 'day-times-row');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', day);
    row.append(el('span', 'day-times-name', day));
    const chosen = days.get(day) || [];
    for (const start of SLOT_STARTS) {
      const rank = chosen.indexOf(start);
      const button = el('button', 'weekday', rank < 0 ? start : `${rank + 1}. ${start}`);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(rank >= 0));
      button.setAttribute('aria-label', rank < 0 ? `${day} ${start}` : `${day} ${start}, nummer ${rank + 1}`);
      button.addEventListener('click', () => {
        const next = rank >= 0 ? chosen.filter((t) => t !== start) : [...chosen, start];
        if (next.length) days.set(day, next);
        else days.delete(day);
        draft[key] = formatSlots(days);
        draw();
      });
      row.append(button);
    }
    return row;
  }));
  draw();
  return box;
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
    syncPrebooks();
    return 'Henter dine indstillinger fra overvågningen. Prøv igen om et øjeblik.';
  }
  if (!draft.NOTIFY_WEEKDAYS || !draft.AUTOBOOK_WEEKDAYS || !draft.PREBOOK_RULE_WEEKDAYS) return 'Vælg mindst én ugedag.';
  for (const prefix of ['NOTIFY', 'AUTOBOOK', 'PREBOOK_RULE']) {
    const earliest = draft[`${prefix}_EARLIEST_START`];
    const latest = draft[`${prefix}_LATEST_START`];
    if (earliest && latest && earliest > latest) return 'Tidligste start ligger efter seneste start.';
  }
  return null;
}

async function saveSettings(draft, button, message, check) {
  const inputs = [...$('sheetBody').querySelectorAll('input')];
  if (!inputs.every((input) => input.reportValidity())) return;
  message.textContent = settingsProblem(draft) || check?.(draft) || '';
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

function settingsSheet(title, intro, draft, fields, extra = [], check = null) {
  const message = el('p', 'error');
  message.setAttribute('role', 'alert');
  const saveButton = action('Gem', 'primary', () => saveSettings(draft, saveButton, message, check));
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
      toggleField(draft, 'WASH_PAUSE_QUIET', 'Vis afbud under pausen, bare uden vibration'),
    ]),
    section('Stille tid', () => `${draft.QUIET_START}–${draft.QUIET_END} · væk kun for ${draft.NOTIFY_NIGHT_DAYS} dage frem`, [
      timeField(draft, 'QUIET_START', 'Fra'),
      timeField(draft, 'QUIET_END', 'Til'),
      numberField(draft, 'NOTIFY_NIGHT_DAYS', 'Væk mig kun for tider inden for (dage)', 0, 30),
    ]),
    section('Min vask', () => [
      draft.NOTIFY_MACHINE_DONE === 'true' ? `færdig${draft.NOTIFY_MACHINE_DONE_VIBRATE === 'true' ? '' : ' (stille)'}` : '',
      draft.NOTIFY_MACHINE_ALMOST_DONE_MINUTES !== '0'
        ? `${draft.NOTIFY_MACHINE_ALMOST_DONE_MINUTES} min før${draft.NOTIFY_MACHINE_ALMOST_DONE_VIBRATE === 'true' ? '' : ' (stille)'}` : '',
      draft.NOTIFY_BOOKING_REMINDER_MINUTES !== '0' ? `påmindelse ${minutesText(draft.NOTIFY_BOOKING_REMINDER_MINUTES)}` : '',
    ].filter(Boolean).join(' · ') || 'Ingen beskeder', [
    toggleField(draft, 'NOTIFY_MACHINE_DONE', 'Besked når min maskine er færdig'),
    toggleField(draft, 'NOTIFY_MACHINE_DONE_VIBRATE', 'Vibrér når den er færdig'),
    selectField(draft, 'NOTIFY_MACHINE_ALMOST_DONE_MINUTES', 'Besked før min maskine er færdig', [
      ['0', 'Aldrig'], ['1', '1 minut før'], ['2', '2 minutter før'], ['3', '3 minutter før'],
      ['5', '5 minutter før'], ['10', '10 minutter før'],
    ]),
    toggleField(draft, 'NOTIFY_MACHINE_ALMOST_DONE_VIBRATE', 'Vibrér før den er færdig'),
    selectField(draft, 'NOTIFY_BOOKING_REMINDER_MINUTES', 'Påmind mig før min tid', [
      ['0', 'Aldrig'], ['15', '15 minutter før'], ['30', '30 minutter før'],
      ['60', '1 time før'], ['120', '2 timer før'], ['1440', '1 dag før'],
    ]),
    ]),
  ], [test]);
}

function openAutobook() {
  const draft = settings();
  if (!draft.AUTOBOOK_SLOTS) draft.AUTOBOOK_SLOTS = slotsFromOld(draft);
  settingsSheet('Autobooking', 'Booker selv ledige tider, der passer, og giver besked bagefter. Højst én tid pr. tjek. Tider du selv sletter, bookes ikke igen.', draft, [
    toggleField(draft, 'AUTOBOOK_ENABLED', 'Book afbud automatisk'),
    section('Hvilke tider', () => slotsSummary(draft.AUTOBOOK_SLOTS), [
      el('p', 'muted', 'Vælg tiderne for hver dag i den rækkefølge, du foretrækker dem. Er flere ledige samme dag, bookes den med det laveste tal. En booket tid flyttes aldrig bagefter.'),
      dayTimesField(draft, 'AUTOBOOK_SLOTS'),
    ], true),
    section('Hvor langt frem', () => `op til ${draft.AUTOBOOK_MAX_DAYS_AHEAD} dage`, [
      numberField(draft, 'AUTOBOOK_MAX_DAYS_AHEAD', 'Op til så mange dage frem', 1, 30),
    ]),
    section('Til dig selv', () => `beholder ${draft.AUTOBOOK_KEEP_FREE} booking(er)`, [
      numberField(draft, 'AUTOBOOK_KEEP_FREE', 'Lad så mange bookinger stå til mig selv', 0, 10),
    ]),
  ], [action('Nulstil autobooking', 'secondary', confirmAutobookReset)],
  // Tom liste ville få overvågningen til at falde tilbage på de gamle ugedage og tidsrum.
  (d) => (d.AUTOBOOK_ENABLED === 'true' && !d.AUTOBOOK_SLOTS ? 'Vælg mindst én tid, eller slå autobooking fra.' : null));
}

function openPrebookMenu() {
  const draft = settings();
  const waiting = prebooks();
  const list = waiting.length
    ? waiting.map((key) => menuRow(keyLabel(key), prebookDetail(key), () => openPrebook(key)))
    : [el('p', 'muted', 'Ingen. Tryk på en optaget eller fuld tid i kalenderen for at forhåndsbooke den.')];
  settingsSheet('Forhåndsbooking', 'Går forud for autobooking. For hver forhåndsbooking vælger du, om den venter, til du har en booking fri, eller om en bestemt af dine tider skal give plads. Tryk på en for at skifte eller fjerne den.', draft, [
    el('h3', '', 'Venter'),
    el('div', 'menu-group'),
    toggleField(draft, 'PREBOOK_RULE_ENABLED', 'Fast ønske: sørg for, at jeg har en tid, der passer'),
    section('Hvilke tider', () => windowSummary(draft, 'PREBOOK_RULE'), [
      numberField(draft, 'PREBOOK_RULE_MAX_DAYS_AHEAD', 'Op til så mange dage frem', 1, 30),
      weekdayField(draft, 'PREBOOK_RULE_WEEKDAYS', 'Ugedage'),
      selectField(draft, 'PREBOOK_RULE_EARLIEST_START', 'Tidligste start', startOptions('Alle tider')),
      selectField(draft, 'PREBOOK_RULE_LATEST_START', 'Seneste start', startOptions('Alle tider')),
    ]),
  ]);
  $('sheetBody').querySelector('.menu-group').append(...list);
}

function confirmAutobookReset() {
  sheet(
    el('h2', '', 'Nulstil autobooking?'),
    el('p', '', 'Tider du selv har slettet, kan bookes automatisk igen, og loggen under Status ryddes.'),
    el('p', 'muted', 'Dine indstillinger og bookinger ændres ikke. Passer en ledig tid, kan den blive booket med det samme.'),
    action('Ja, nulstil', 'danger', async () => {
      if (!await postCommand('reset-autobook')) toast(SEND_FAILED);
      openAutobook();
    }),
    action('Tilbage', 'secondary', openAutobook),
  );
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
      syncPrebooks();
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

function windowSummary(server, prefix) {
  if (prefix === 'AUTOBOOK' && server.AUTOBOOK_SLOTS) {
    return `${slotsSummary(server.AUTOBOOK_SLOTS)} · op til ${server.AUTOBOOK_MAX_DAYS_AHEAD} dage frem`;
  }
  const weekdays = server[`${prefix}_WEEKDAYS`];
  const days = !weekdays || weekdays === ALL_WEEKDAYS ? 'alle dage' : weekdays.replaceAll(',', ', ');
  const earliest = server[`${prefix}_EARLIEST_START`];
  const latest = server[`${prefix}_LATEST_START`];
  const times = earliest || latest ? `${earliest || 'start'}–${latest || 'slut'}` : 'alle tider';
  return `${days} · ${times} · op til ${server[`${prefix}_MAX_DAYS_AHEAD`]} dage frem`;
}

function autobookSummary(server) {
  if (server.AUTOBOOK_ENABLED !== 'true') return 'Fra';
  return `${windowSummary(server, 'AUTOBOOK')} · beholder ${server.AUTOBOOK_KEEP_FREE || 1}`;
}

function prebookMenuText(current) {
  const count = prebooks().length;
  const parts = [count ? `${count} venter` : '', current.PREBOOK_RULE_ENABLED === 'true' ? 'fast ønske' : ''];
  return parts.filter(Boolean).join(' · ') || 'Ingen';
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
    card('Autobooking', [
      ['Indstilling', autobookSummary(server)],
      status.autobooked?.length && ['Autobookede tider', keyList(status.autobooked)],
      status.bump_next && ['Slettes først ved forhåndsbooking', keyLabel(status.bump_next)],
    ]),
    card('Forhåndsbooking', [
      ['Venter', status.prebook?.length ? keyList(status.prebook) : 'Ingen'],
      ['Fast ønske', server.PREBOOK_RULE_ENABLED === 'true' ? windowSummary(server, 'PREBOOK_RULE') : 'Fra'],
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

// --- Statistik: bliver bookede tider brugt? (usage.py på serveren) ---------------------------------

const VERDICT = {
  used: 'Brugt', late_start: 'Startet efter 15 min', unused: 'No-show', walk_in: 'Brugt uden booking',
  empty: 'Tom', unknown: 'Ukendt',
};
const BOOKED = { taken: 'Booket af en beboer', mine: 'Din tid', free: 'Ingen havde booket', unknown: 'Ukendt om den var booket' };
const percent = (part, total) => (total ? Math.round((part * 100) / total) : 0);

// Én vandret søjle: brugt (grøn), sen start (orange), ikke brugt (grå).
function usageBar(group) {
  const bar = el('div', 'ubar');
  for (const [key, cls] of [['used', 'used'], ['late_start', 'late'], ['unused', 'unused']]) {
    if (!group[key]) continue;
    const part = el('span', `ubar-part ${cls}`);
    part.style.flexGrow = String(group[key]);
    bar.append(part);
  }
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', `Brugt ${group.used}, sen start ${group.late_start}, ikke brugt ${group.unused}`);
  return bar;
}

function usageCard(title, group, grace) {
  const card = el('div', 'ucard');
  const head = el('div', 'ucard-head');
  head.append(el('strong', '', title), el('span', 'muted', `${group.total} ${group.total === 1 ? 'tid' : 'tider'}`));
  const legend = el('div', 'ulegend column');
  for (const [key, cls, name] of [
    ['used', 'used', 'Brugt af den der bookede (start inden for 15 min)'],
    ['late_start', 'late', 'Startet efter 15 min (den der bookede kom sent, eller en anden)'],
    ['unused', 'unused', 'No-show (stadig booket, ingen maskine startet)'],
  ]) {
    const item = el('span', `ulegend-item ${cls}`);
    item.append(el('b', '', `${percent(group[key], group.total)} %`), el('span', '', ` ${name} (${group[key]})`));
    legend.append(item);
  }
  // Starter efter 15 min kan være begge dele. Derfor et spænd i stedet for ét tal.
  const low = percent(group.used, group.total);
  const high = percent(group.used + group.late_start, group.total);
  const range = el('div', 'urange');
  range.append(
    el('p', '', low === high ? `Den der bookede brugte tiden: ${low} %` : `Den der bookede brugte tiden: mellem ${low} % og ${high} %`),
    el('p', 'muted', group.late_start ? `En anden kan højst have brugt ${high - low} % af tiderne.` : 'Ingen tider blev startet af en anden.'),
  );
  card.append(head, usageBar(group), range, legend);
  const notes = [];
  if (group.median_start !== null) {
    const m = group.median_start;
    notes.push(`Første start typisk ${Math.abs(m)} min ${m < 0 ? 'før' : 'efter'} tidens start`);
  }
  if (group.early) notes.push(`${group.early} startet før tiden (vask løb ind i tiden)`);
  if (notes.length) card.append(el('p', 'muted', notes.join(' · ')));
  card.title = `Brugt = start inden for ${grace} min, hvor kun den der bookede kan starte maskinerne.`;
  return card;
}

// Vandrette søjler med antal, fx afbud pr. dag før tiden. Den største fylder hele bredden.
function countBars(rows, highlight, chosen = []) {
  const most = Math.max(1, ...rows.map((r) => r.count));
  // Intet fremhævet: alle søjler blå. Ellers kun de fremhævede.
  const table = el('div', `utimes${!highlight && !rows.some((r) => chosen.includes(r.key)) ? ' all' : ''}`);
  for (const row of rows) {
    const hi = row.label === highlight || chosen.includes(row.key);
    const line = el(row.key === undefined ? 'div' : 'button', `utime count-row${hi ? ' hi' : ''}`);
    if (row.key !== undefined) {
      line.type = 'button';
      line.dataset.lead = String(row.key);
      line.setAttribute('aria-pressed', String(chosen.includes(row.key)));
    }
    const bar = el('div', 'cbar');
    const fill = el('span', 'cbar-fill');
    fill.style.width = `${(row.count * 100) / most}%`;
    bar.append(fill);
    line.append(el('span', 'utime-start', row.label), bar, el('span', 'utime-count', String(row.count)));
    table.append(line);
  }
  return table;
}

function hoursText(hours) {
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (hours < 48) return `${Math.round(hours)} t`;
  return `${Math.round(hours / 24)} dage`;
}

function durationText(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} t ${minutes % 60} min` : `${hours} t`;
}

// Hver side svarer på ét spørgsmål. intro står øverst, så det er tydeligt, hvad tallene er.
function noCancellations(c) {
  return !c || !c.total ? [el('p', 'muted', 'Ingen afbud med dette filter.')] : null;
}

// Hvor stor en del af bookingerne der bliver slettet. Bedst målt på tider, hvor også brugen er målt
// (alle bookinger kendes dér). For hele perioden er det et skøn: afbud pr. tid, 5 tider om dagen.
function cancelledShareCard(c, o) {
  const card = el('div', 'ucard');
  const head = el('div', 'ucard-head');
  head.append(el('strong', '', 'Andel af bookinger, der slettes'));
  card.append(head);
  if (o?.total) {
    const bar = el('div', 'ubar tall');
    for (const [count, cls] of [[o.cancelled, 'cancelled'], [o.total - o.cancelled, 'kept']]) {
      if (!count) continue;
      const part = el('span', `ubar-part ${cls}`);
      part.style.flexGrow = String(count);
      bar.append(part);
    }
    card.append(el('p', 'big', `${percent(o.cancelled, o.total)} %`), bar,
      el('p', 'muted', `${o.cancelled} af ${o.total} bookinger blev slettet før tiden (tider målt helt, siden brugen blev målt).`));
  }
  if (c.total && c.span_days) {
    const slots = c.span_days * SLOT_STARTS.length;
    card.append(el('p', o?.total ? 'muted' : '', `Hele perioden: ${c.total} afbud på ca. ${slots} tider, dvs. ca. ${percent(c.total, slots)} % af tiderne fik et afbud.`));
  }
  return card;
}

function cancellationPage(c, o) {
  const nodes = [el('p', 'sintro', 'Hvornår slettes bookinger, og hvor mange? Hvert afbud tælles én gang, efter hvor længe før start det kom.')];
  const none = noCancellations(c);
  if (none) return [...nodes, ...none];
  nodes.push(el('p', 'muted', `${c.total} afbud siden ${shortDate(c.since)} (${c.span_days} dage)`));
  nodes.push(cancelledShareCard(c, o));
  const days = el('div', 'ucard');
  const daysHead = el('div', 'ucard-head');
  daysHead.append(el('strong', '', 'Kalenderdage før'), el('span', 'muted', `${c.total} afbud`));
  days.append(daysHead, countBars(c.by_days, 'Dagen før'));
  nodes.push(days);
  if (c.by_hours) {
    const card = el('div', 'ucard');
    const head = el('div', 'ucard-head');
    head.append(el('strong', '', 'Timer før start'), el('span', 'muted', `typisk ${hoursText(c.median_hours)} før`));
    card.append(head, countBars(c.by_hours, null, statsFilter().leads),
      el('p', 'muted', 'Tryk på en søjle for kun at se de afbud (på alle sider).'));
    if (c.median_retaken_minutes !== null) {
      card.append(el('p', '', `Typisk taget igen efter ${durationText(c.median_retaken_minutes)} (${c.retaken} af ${c.total} blev taget).`));
    }
    nodes.push(card);
  }
  return nodes;
}

function dayBeforePage(c) {
  const nodes = [el('p', 'sintro', 'Afbud på dagen før tiden: hvilke tider, hvornår på dagen de kommer, og hvor hurtigt de ryger igen.')];
  const none = noCancellations(c);
  if (none) return [...nodes, ...none];
  if (!c.day_before) return [...nodes, el('p', 'muted', 'Ingen afbud dagen før med dette filter.')];
  nodes.push(el('p', 'muted', `${c.day_before} afbud dagen før · ca. ${c.day_before_per_week} pr. uge`));
  const starts = el('div', 'ucard');
  starts.append(el('strong', '', 'Hvilken tid blev afbudt'),
    countBars(c.day_before_starts.map((r) => ({ label: r.start, count: r.count }))));
  const parts = el('div', 'ucard');
  parts.append(el('strong', '', 'Hvornår afbuddet kom'),
    countBars(c.day_before_parts.map((r) => ({ label: r.label.split(' ')[0], count: r.count }))));
  nodes.push(starts, parts);
  if (c.day_before_median_minutes !== null) {
    nodes.push(el('p', '', `Typisk taget igen efter ${durationText(c.day_before_median_minutes)} (${c.day_before_taken} af ${c.day_before} blev taget).`));
  }
  return nodes;
}

// Hvad der blev af alle bookinger: brugt af den der bookede, af en anden, slettet før tiden, ikke brugt.
const OUTCOMES = [
  ['used', 'used', 'Brugt af den der bookede'], ['late_start', 'late', 'Startet efter 15 min (sent eller en anden)'],
  ['cancelled', 'cancelled', 'Slettet før tiden'], ['unused', 'unused', 'No-show'],
];

function outcomeCard(o) {
  const card = el('div', 'ucard');
  const head = el('div', 'ucard-head');
  head.append(el('strong', '', 'Alle bookinger'), el('span', 'muted', `${o.total} ${o.total === 1 ? 'booking' : 'bookinger'}`));
  const bar = el('div', 'ubar tall');
  const legend = el('div', 'ulegend column');
  for (const [key, cls, name] of OUTCOMES) {
    if (o[key]) {
      const part = el('span', `ubar-part ${cls}`);
      part.style.flexGrow = String(o[key]);
      bar.append(part);
    }
    const item = el('span', `ulegend-item ${cls}`);
    item.append(el('b', '', `${percent(o[key], o.total)} %`), el('span', '', ` ${name} (${o[key]})`));
    legend.append(item);
  }
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', OUTCOMES.map(([key, , name]) => `${name} ${percent(o[key], o.total)} %`).join(', '));
  card.append(head, bar, legend);
  return card;
}

function measuredText(data) {
  const span = data.first.slice(0, 10) === data.last.slice(0, 10)
    ? shortDate(data.first.slice(0, 10)) : `${shortDate(data.first.slice(0, 10))}–${shortDate(data.last.slice(0, 10))}`;
  return `${data.count} ${data.count === 1 ? 'tid' : 'tider'} målt · ${span}`;
}

function usageFoot(data) {
  const foot = [`"Brugt": første maskine startet inden for ${data.grace} min, hvor kun den der bookede kan starte dem.`];
  if (data.unknown) foot.push(`${data.unknown} ${data.unknown === 1 ? 'tid' : 'tider'} uden kendt booking er ikke talt med.`);
  if (data.gaps) foot.push(`${data.gaps} med huller i målingerne kan være skæve.`);
  return el('p', 'muted', foot.join(' '));
}

// Et nøgletal: stort tal, lille forklaring.
function keyNumber(value, text) {
  const box = el('div', 'knum');
  box.append(el('strong', '', value), el('span', '', text));
  return box;
}

function overviewPage(data) {
  const c = data.cancellations || {};
  const o = data.outcomes || {};
  const nodes = [el('p', 'sintro', 'De vigtigste tal. Se de andre faner for detaljer.')];
  const grid = el('div', 'knums');
  grid.append(
    keyNumber(c.total ? String(c.total) : '0', c.total ? `afbud siden ${shortDate(c.since)}` : 'afbud'),
    keyNumber(c.total ? `${c.day_before_per_week}` : '–', 'afbud dagen før pr. uge'),
    keyNumber(c.total ? hoursText(c.median_hours) : '–', 'typisk før start, et afbud kommer'),
    keyNumber(c.median_retaken_minutes != null ? durationText(c.median_retaken_minutes) : '–', 'før et afbud typisk er taget igen'),
  );
  if (o.total) grid.append(keyNumber(`${percent(o.used, o.total)} %`, 'af bookinger brugt af den der bookede'));
  if (o.total) grid.append(keyNumber(`${percent(o.unused, o.total)} %`, 'no-shows: booket, ikke slettet, ikke brugt'));
  nodes.push(grid);
  if (o.total) nodes.push(outcomeCard(o));
  else nodes.push(el('p', 'muted', 'Brugen af tider måles først, når tiderne er slut.'));
  return nodes;
}

// No-shows: tider der var booket ved start, ikke blev slettet, og hvor ingen maskine startede.
// Afbud for sent: slettet under 2 t før start, og så stod tiden tom.
function noShowCard(taken, o) {
  const card = el('div', 'ucard');
  const head = el('div', 'ucard-head');
  head.append(el('strong', '', 'No-shows'), el('span', 'muted', `${taken.unused} af ${taken.total} bookinger`));
  card.append(head, el('p', 'big', `${percent(taken.unused, taken.total)} %`),
    el('p', 'muted', 'Booket helt frem til start, ikke slettet, og ingen maskine startede i hele tiden.'));
  if (o?.late_cancel_wasted !== undefined) {
    card.append(el('p', '', o.late_cancel_wasted
      ? `Desuden ${o.late_cancel_wasted} ${o.late_cancel_wasted === 1 ? 'tid' : 'tider'} slettet under 2 t før start, som så stod tom${o.late_cancel_wasted === 1 ? '' : 'me'}.`
      : 'Ingen tider blev slettet så sent, at de stod tomme.'));
  }
  return card;
}

function usagePage(data) {
  const nodes = [el('p', 'sintro', 'Bliver bookede tider brugt? Målt på maskinerne i hvert tidsrum (dine egne tider er ikke med). Hvem der startede en maskine, kan kun vides de første 15 min.')];
  if (!data.count) return [...nodes, el('p', 'muted', 'Ingen målte tider med dette filter. Tider tælles, når de er slut.')];
  nodes.push(el('p', 'muted', measuredText(data)));
  if (data.taken.total) nodes.push(usageCard('Bookede tider: blev de brugt?', data.taken, data.grace));
  if (data.taken.total) nodes.push(noShowCard(data.taken, data.outcomes));
  if (data.free.total) {
    nodes.push(el('p', 'ufree', `Tider ingen havde booket: ${data.free.total} · brugt alligevel: ${data.free.walk_in}`));
  }
  if (data.by_time.length) {
    const card = el('div', 'ucard');
    card.append(el('strong', '', 'Pr. tidspunkt'));
    const table = el('div', 'utimes');
    for (const row of data.by_time) {
      const line = el('div', 'utime');
      line.append(el('span', 'utime-start', row.start), usageBar(row),
        el('span', 'utime-count', `${percent(row.used, row.total)} % af ${row.total}`));
      table.append(line);
    }
    card.append(table);
    nodes.push(card);
  }
  nodes.push(usageFoot(data));
  return nodes;
}

// "Første vask startede 4 min før tiden": når den første maskine gik i gang, set fra tidens start.
// Før tiden betyder, at en vask fra tiden før løb ind i den (regnes som den, der havde tiden).
function firstStartText(minutes) {
  if (minutes === null || minutes === undefined) return '';
  if (minutes < 0) return `Første vask startede ${-minutes} min før tiden`;
  if (minutes === 0) return 'Første vask startede ved tidens start';
  return `Første vask startede ${minutes} min inde i tiden`;
}

function recentPage(data) {
  const nodes = [el('p', 'sintro', 'De seneste målte tider, nyeste først. "Brugt" = første vask startede inden for de første 15 min, hvor kun den, der har booket, kan starte maskinerne.')];
  const items = data.recent.filter((r) => r.booked !== 'mine');
  if (!items.length) return [...nodes, el('p', 'muted', 'Ingen målte tider med dette filter.')];
  const list = el('div', 'menu-group urecent');
  for (const item of items) {
    const row = el('div', 'urow');
    const when = el('span', 'urow-when');
    when.append(el('strong', '', `${dayText(item.slot.slice(0, 10))} ${item.slot.slice(11)}`),
      el('small', '', BOOKED[item.booked] || item.booked));
    const started = firstStartText(item.first_start);
    if (started) when.append(el('small', '', started));
    row.append(when, el('span', `uchip ${item.verdict}`, VERDICT[item.verdict] || item.verdict));
    list.append(row);
  }
  nodes.push(list, usageFoot(data));
  return nodes;
}

const STATS_PAGES = [
  ['overview', 'Overblik', overviewPage],
  ['cancellations', 'Afbud', (data) => cancellationPage(data.cancellations, data.outcomes)],
  ['daybefore', 'Dagen før', (data) => dayBeforePage(data.cancellations)],
  ['usage', 'Brug', usagePage],
  ['recent', 'Seneste', recentPage],
];

// Filtrene huskes på telefonen. Alle filtre gælder tidens dato og start, ikke hvornår afbuddet kom.
const PERIODS = [['7', '7 dage'], ['30', '30 dage'], ['90', '90 dage'], ['all', 'Alt'], ['custom', 'Vælg datoer']];
const QUICK_DAYS = [['Alle', []], ['Hverdage', [0, 1, 2, 3, 4]], ['Weekend', [5, 6]]];
// Samme spande som serveren (stats.LEAD_HOURS). Indekset sendes som ?lead=.
const LEADS = ['Under 2 t', '2–6 t', '6–12 t', '12–24 t', '1–2 dage', '2–3 dage', '3–7 dage', 'Over 7 dage'];

function statsFilter() {
  const f = { period: 'all', from: '', to: '', days: [], starts: [], leads: [], ...(saved.statsFilter || {}) };
  saved.statsFilter = f;
  return f;
}

// Fra/til som appen sender dem. Faste perioder regnes fra i dag og tilbage, uden slutdato,
// så afbud på kommende tider også tæller med.
function statsRange(f) {
  if (f.period === 'custom') return [f.from, f.to];
  if (f.period === 'all') return ['', ''];
  return [isoDate(addDays(new Date(), 1 - Number(f.period))), ''];
}

function statsQuery(f) {
  const [from, to] = statsRange(f);
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  if (f.days.length && f.days.length < 7) params.set('days', f.days.join(','));
  if (f.starts.length && f.starts.length < SLOT_STARTS.length) params.set('starts', f.starts.join(','));
  if (f.leads.length && f.leads.length < LEADS.length) params.set('lead', f.leads.join(','));
  const text = params.toString();
  return text ? `?${text}` : '';
}

function filterText(f) {
  const [from, to] = statsRange(f);
  const period = f.period === 'custom'
    ? (from || to ? `${from ? shortDate(from) : 'start'}–${to ? shortDate(to) : 'nu'}` : 'Alle datoer')
    : PERIODS.find(([key]) => key === f.period)[1].replace('Alt', 'Alle datoer');
  const days = QUICK_DAYS.find(([, list]) => list.join() === [...f.days].sort().join())?.[0];
  const parts = [period];
  if (f.days.length && f.days.length < 7) parts.push(days && days !== 'Alle' ? days.toLowerCase() : f.days.map((d) => SETTING_WEEKDAYS[d]).join(' '));
  if (f.starts.length && f.starts.length < SLOT_STARTS.length) parts.push(f.starts.join(' '));
  if (f.leads.length && f.leads.length < LEADS.length) parts.push(`afbud ${f.leads.map((i) => LEADS[i]).join(', ')} før`);
  return parts.join(' · ');
}

// Knapper der kan slås til og fra. Ingen valgt betyder alle.
function toggleChips(values, labels, chosen, onChange, className = '') {
  const row = el('div', `weekdays ${className}`.trim());
  row.append(...values.map((value, i) => {
    const button = el('button', 'weekday', labels[i]);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(chosen.includes(value)));
    button.addEventListener('click', () => {
      const at = chosen.indexOf(value);
      if (at >= 0) chosen.splice(at, 1);
      else chosen.push(value);
      chosen.sort();
      button.setAttribute('aria-pressed', String(at < 0));
      onChange();
    });
    return button;
  }));
  return row;
}

function statsFilterPanel(f, refresh) {
  const panel = el('details', 'sfilter');
  const summary = el('summary', '');
  const label = el('span', 'sfilter-text', filterText(f));
  summary.append(el('span', 'sfilter-title', 'Filter'), label);
  const changed = () => { label.textContent = filterText(f); save(); refresh(); };

  const periods = el('div', 'segments');
  const dates = el('div', 'sfilter-dates');
  const from = el('input');
  const to = el('input');
  Object.assign(from, { type: 'date', value: f.from });
  Object.assign(to, { type: 'date', value: f.to });
  from.addEventListener('change', () => { f.from = from.value; changed(); });
  to.addEventListener('change', () => { f.to = to.value; changed(); });
  dates.append(field('Fra', from), field('Til', to));
  dates.hidden = f.period !== 'custom';
  for (const [key, name] of PERIODS) {
    const button = el('button', 'segment', name);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(f.period === key));
    button.addEventListener('click', () => {
      f.period = key;
      periods.querySelectorAll('.segment').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
      dates.hidden = key !== 'custom';
      changed();
    });
    periods.append(button);
  }

  let days = toggleChips([0, 1, 2, 3, 4, 5, 6], SETTING_WEEKDAYS, f.days, changed);
  const quick = el('div', 'segments small');
  for (const [name, list] of QUICK_DAYS) {
    const button = el('button', 'segment', name);
    button.type = 'button';
    button.addEventListener('click', () => {
      f.days.splice(0, f.days.length, ...list);
      const fresh = toggleChips([0, 1, 2, 3, 4, 5, 6], SETTING_WEEKDAYS, f.days, changed);
      days.replaceWith(fresh);
      days = fresh;
      changed();
    });
    quick.append(button);
  }
  const starts = toggleChips(SLOT_STARTS, SLOT_STARTS, f.starts, changed, 'times');
  const leads = toggleChips(LEADS.map((_, i) => i), LEADS, f.leads, changed, 'leads');
  panel.leads = leads;
  const reset = action('Nulstil filter', 'secondary', () => {
    saved.statsFilter = null;
    save();
    openStats();
  });
  panel.append(summary, el('span', 'muted', 'Periode'), periods, dates,
    el('span', 'muted', 'Ugedage (ingen valgt = alle)'), quick, days,
    el('span', 'muted', 'Starttider (ingen valgt = alle)'), starts,
    el('span', 'muted', 'Afbud hvor længe før start (gælder kun afbud)'), leads, reset);
  return panel;
}

async function openStats() {
  const title = el('h2', '', 'Statistik');
  const back = action('Tilbage', 'secondary', openMenu);
  if (!useServer()) return notConnected('Statistik', back);
  const f = statsFilter();
  const results = el('div', 'sresults');
  let asked = 0;
  let data = null;
  let failed = null;
  if (!STATS_PAGES.some(([key]) => key === saved.statsPage)) saved.statsPage = 'overview';
  // Fanerne skifter kun visningen af de samme tal. Filtret henter nye.
  const tabs = el('div', 'stabs');
  tabs.setAttribute('role', 'tablist');
  for (const [key, name] of STATS_PAGES) {
    const tab = el('button', 'stab', name);
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.dataset.page = key;
    tab.addEventListener('click', () => {
      saved.statsPage = key;
      save();
      show();
      tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    tabs.append(tab);
  }
  function show() {
    for (const tab of tabs.children) tab.setAttribute('aria-selected', String(tab.dataset.page === saved.statsPage));
    if (failed) return results.replaceChildren(el('p', '', `Kunne ikke hente statistik. ${failed}`));
    if (!data) return results.replaceChildren(el('p', 'muted', 'Henter...'));
    const page = STATS_PAGES.find(([key]) => key === saved.statsPage);
    results.replaceChildren(...page[2](data));
  }
  async function refresh() {
    const mine = ++asked;
    results.classList.add('loading');
    let fresh = null;
    let error = null;
    try {
      fresh = await server(`/api/usage${statsQuery(f)}`);
    } catch (problem) {
      error = problem.message;
    }
    // Kun det nyeste svar vises, hvis der blev trykket hurtigt flere gange.
    if (mine !== asked) return;
    results.classList.remove('loading');
    [data, failed] = [fresh, error];
    show();
  }
  const panel = statsFilterPanel(f, refresh);
  // Et tryk på en søjle i "Hvor længe før start" slår netop den spand til eller fra i filtret.
  results.addEventListener('click', (event) => {
    const row = event.target.closest('[data-lead]');
    if (!row) return;
    panel.leads.children[Number(row.dataset.lead)].click();
  });
  sheet(title, panel, tabs, results, back);
  show();
  refresh();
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
      menuRow('Autobooking', current.AUTOBOOK_ENABLED === 'true' ? windowSummary(current, 'AUTOBOOK') : 'Fra', openAutobook),
      menuRow('Forhåndsbooking', prebookMenuText(current), openPrebookMenu),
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
      menuRow('Statistik', 'Bruges tiderne?', openStats),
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
$('laundry').addEventListener('change', (event) => {
  // Ellers bliver valglisten stående med fokusrammen om sig efter skiftet.
  event.target.blur();
  switchLaundry(Number(event.target.value));
});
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

// Flere dage hentes af sig selv, når man ruller ned til bunden. Knappen bliver stående som reserve.
if ('IntersectionObserver' in window && $('moreSentinel')) {
  new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    if (loading || $('app').hidden || !view.days.length || daysShown >= 120) return;
    daysShown += 30;
    refresh();
  }, { rootMargin: '400px 0px' }).observe($('moreSentinel'));
}

// Toplinjen bliver smallere og får skygge, når man har rullet.
let scrolledTicking = false;
window.addEventListener('scroll', () => {
  if (scrolledTicking) return;
  scrolledTicking = true;
  requestAnimationFrame(() => {
    document.body.classList.toggle('scrolled', window.scrollY > 8);
    scrolledTicking = false;
  });
}, { passive: true });

// Tidernes overskrift klæber lige under toplinjen, der selv klæber øverst og skifter højde.
if ('ResizeObserver' in window) {
  new ResizeObserver(([entry]) => {
    document.documentElement.style.setProperty('--bar-h', `${Math.round(entry.target.getBoundingClientRect().height)}px`);
  // border-box: toplinjen skrumper med padding, og den tæller ikke med i den almindelige måling.
  }).observe(document.querySelector('.bar'), { box: 'border-box' });
}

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
readSetupLink();
resyncPush();
if (saved.serverPassword) showApp();
else showLogin();
