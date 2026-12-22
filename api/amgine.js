// Amgine integration — single endpoint, several jobs:
//   1. SEND    (POST { scan:true } / { rowId } / { email } / {first,last,groupId})
//              → build + fire a New Request per traveller, write the itinerary id back.
//   2. WEBHOOK  (POST from Amgine, identified by ItineraryState)
//              → status/link/PNR update flows back onto the traveller row.
//   3. SMARTSHEET WEBHOOK (POST from Smartsheet, identified by a challenge header
//              or an `events` array) → the instant "Ready to Book" is checked,
//              Smartsheet calls us and we run the scan. Removes the Power Automate
//              polling lag. (Register the webhook once — see registerSmartsheetHook.)
//
// Env vars (Vercel): AMGINE_TOKEN_URL, AMGINE_CLIENT_ID, AMGINE_CLIENT_SECRET,
// AMGINE_GRANT_TYPE, AMGINE_SCOPE, AMGINE_USERNAME, AMGINE_PASSWORD,
// AMGINE_API_URL, AMGINE_TMC_GUID, AMGINE_HASH, SMARTSHEET_API_TOKEN.
//
// ┌─ FILE MAP (jump-to by function name) ───────────────────────────────────────┐
// │ getAmgineToken()  — OAuth login to Amgine (secrets from env, never in code)  │
// │ scanRows()        — find Ready-to-Book, unbooked, named traveller rows       │
// │ sendOne()         — build ONE traveller's booking payload + fire it.         │
// │                     ▶ PCC / BookingProfile is built here (search "PCC")      │
// │ bookRows()        — loop sendOne() over all eligible rows (batched)          │
// │ handler()         — entry point: routes SEND / Amgine webhook / SS webhook   │
// └─────────────────────────────────────────────────────────────────────────────┘

const MASTER = '8780932377956228';      // Traveller Profile MasterSheet
const GROUPS = '4820086761148292';      // LIVE GROUP MASTERSHEET

// Written to a row's "Amgine Status" the moment we claim it for a send, so a
// second overlapping scan (PA poll + Book-Now click) skips it → no double booking.
const SENDING = 'Sending...';
// How many travellers we fire at Amgine at once inside one batch (rest queue).
const CONCURRENCY = 5;
// Kensington's Amgine workspace GUID — constant for the tenant. Used to build the
// agent-app link immediately at send time, since Amgine's webhook doesn't always
// include a WorkspaceGuid. Override via env if the workspace ever changes.
const AMGINE_WORKSPACE_GUID = process.env.AMGINE_WORKSPACE_GUID || '963f7455-194e-4ecb-b92e-a5122730f18f';
const agentLink = (itinId) => `https://app.amgine.ai/agentapp/transaction/${AMGINE_WORKSPACE_GUID}/${itinId}`;

// ── helpers ────────────────────────────────────────────────────────────────
const ss = (token) => (path, opts = {}) =>
  fetch(`https://api.smartsheet.com/2.0${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...opts.headers },
  });

// Build {title->id} + a getter for a specific row's values by column title.
function indexSheet(sheet) {
  const idByTitle = {};
  for (const c of sheet.columns) idByTitle[c.title.trim().toLowerCase()] = c.id;
  const id = (title) => idByTitle[title.trim().toLowerCase()];
  const val = (row, title) => {
    const c = (row.cells || []).find(x => x.columnId === id(title));
    return c ? (c.value ?? c.displayValue ?? '') : '';
  };
  return { id, val, idByTitle };
}

const norm = (s) => String(s == null ? '' : s).trim();
const isTrue = (v) => v === true || v === 'true';

// "Male" -> "M", "Female" -> "F"
const toGender = (g) => {
  const s = norm(g).toLowerCase();
  if (s.startsWith('m')) return 'M';
  if (s.startsWith('f')) return 'F';
  return '';
};

// YYYY-MM-DD (or other common forms) -> DD-MM-YYYY  (Amgine wants DD-MM-YYYY)
const MONTH_ABBR = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, oct:10, nov:11, dec:12 };
const toDOB = (v) => {
  const s = norm(v);
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}-${y}`; }
  // Free-text "23Aug2015" / "23 Aug 2015" / "23-Aug-2015" style — found 2026-10-01
  // ("Guest DOB" is a TEXT_NUMBER column, not DATE like the principal's own
  // "Date of Birth" column, so it's whatever free text a human typed in —
  // this format silently passed through unconverted and Amgine rejected it).
  m = s.match(/^(\d{1,2})\s*[-\/]?\s*([A-Za-z]{3,9})\s*[-\/,]?\s*(\d{4})$/);
  if (m) {
    const mon = MONTH_ABBR[m[2].slice(0, 3).toLowerCase()];
    if (mon) return `${m[1].padStart(2, '0')}-${String(mon).padStart(2, '0')}-${m[3]}`;
  }
  return s;
};

// flight DepartureDate -> ISO (YYYY-MM-DDT00:00:00)
const toISODate = (v) => {
  const s = norm(v);
  let m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}T00:00:00`;
  m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[1].padStart(2,'0')}-${m[2].padStart(2,'0')}T00:00:00`; }
  // Month DD, YYYY
  const d = Date.parse(s);
  if (!isNaN(d)) { const dt = new Date(d); return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth()+1).padStart(2,'0')}-${String(dt.getUTCDate()).padStart(2,'0')}T00:00:00`; }
  return '';
};

// Pull a 3-letter IATA code. Uppercases first so "sna" works; prefers a (XXX)
// code, else a standalone 3-letter token. A clean "SNA" returns "SNA".
const toIATA = (v) => {
  const s = norm(v).toUpperCase();
  let m = s.match(/\(([A-Z]{3})\)/);
  if (m) return m[1];
  m = s.match(/\b([A-Z]{3})\b/);
  if (m) return m[1];
  return '';
};

// Map an Amgine webhook ItineraryState to a human-friendly status for the sheet.
// Any state not listed is a "Suspense" end state (per Amgine's spec) — surface it.
function amgineStatus(b) {
  const s = norm(b.ItineraryState);
  const map = {
    Ready: 'Ready — agent to action',
    Direct_Traveler: 'Sent to traveler',
    Agent_Approved: 'Sent to traveler (agent approved)',
    Agent_Declined: 'Agent declined — manual handling',
    Client_Declined: 'Traveler declined — reopen for changes',
    Client_Booking: 'Booking in progress',
    Agnet_Booking: 'Booking in progress',   // vendor's spelling, kept intentionally
    Agent_Booking: 'Booking in progress',
    Booked: 'Booked',
    Booking_Failed: 'Booking failed',
  };
  return map[s] || ('Suspense: ' + s);
}

// Build a clickable link from a webhook payload: a traveler approval link when an
// AccessHash is present (Direct_Traveler / Agent_Approved), else an Agent Experience
// link. Honours the Environment field (prod vs staging).
function amgineLink(b) {
  const base = norm(b.Environment).toLowerCase() === 'staging' ? 'https://staging.amgine.ai' : 'https://app.amgine.ai';
  const ws = norm(b.WorkspaceGuid) || AMGINE_WORKSPACE_GUID;  // fall back to tenant workspace
  const id = b.ItineraryId != null ? String(b.ItineraryId) : '';
  if (!ws || !id) return '';
  if (b.AccessHash) return `${base}/clienttool/approval/${ws}/${id}/${id}/${norm(b.AccessHash)}`;
  return `${base}/agentapp/transaction/${ws}/${id}`;
}

// Extract "what was booked" + "the amount" from Amgine's free-text
// itinerary.agentNotes (Vera, 2026-10-14/15 — "Consuming Info Request":
// travel intent needs to come back to Smartsheet for reference, and
// specifically what was booked + amount). There is NO structured price
// field anywhere in the GetRequest response for a booked itinerary — the
// only place the real, actually-ticketed fare and flight segments show up
// is this narrative log Amgine's own agent-booking workflow writes into
// agentNotes, e.g.:
//   "---Items:\n\tPNR: HGYVZI, ... Flight: MSY->DFW, DFW->MSY $398.8 USD,"
// Confirmed via a live probe of a real booked itinerary (286887) — the
// "Total Fare" lines under "Itinerary Recommendation Summary" are the
// ORIGINAL options presented (plural, pre-selection) and not reliable for
// "what was actually booked"; the "---Items:" line(s) reflect the real
// ticketed PNR, so that's the one this parses. Returns {} if the pattern
// isn't found (format not guessed beyond what was actually observed).
function parseBookedFromNotes(agentNotes) {
  const s = norm(agentNotes);
  if (!s) return {};
  const seen = new Set();
  const items = [];
  // Any 3-letter currency (CAD fares were being dropped when this was USD-only).
  const re = /Flight:\s*([^\n$]+?)\s*\$\s*([\d,]+(?:\.\d+)?)\s*([A-Z]{3})/g;
  let m;
  while ((m = re.exec(s))) {
    const key = `${m[1].trim()}|${m[2]}|${m[3]}`;
    if (seen.has(key)) continue; // Amgine's own log repeats the same Items line more than once
    seen.add(key);
    items.push({ details: m[1].trim(), amount: m[2], cur: m[3] });
  }
  if (!items.length) return {};
  return {
    bookedDetails: items.map(i => i.details).join('; '),
    bookedAmount: items.map(i => `$${i.amount} ${i.cur}`).join('; '),
  };
}

// PNR on its own — NOT dependent on flight/seat parsing. It used to live only
// inside parseFlightDetailsFromNotes(), which returns {} unless a seat
// selection exists, so any booking without one (or with a slightly different
// notes layout) lost its PNR. Prefers the "PNR: XXXXXX, SuperPNR" form, then
// any "PNR: XXXXXX" / "Record Locator: XXXXXX" (not the SuperPNR value).
function parsePnrFromNotes(agentNotes) {
  const s = norm(agentNotes);
  if (!s) return '';
  const m = s.match(/(?<![A-Za-z])PNR:\s*([A-Z0-9]{5,8})\b/)
    || s.match(/Record\s*Locator:?\s*([A-Z0-9]{5,8})\b/i);
  return m ? m[1].toUpperCase() : '';
}

// Airline / Flight Number(s) / Date(s) / Time(s) / PNR, broken into separate
// fields (Vera, 2026-10-16 — "can it give more details? like flight numbers
// and times and dates?" → "airline, flight numbers, dates, times... each a
// separate column"). Same agentNotes free-text as parseBookedFromNotes(),
// but a different section of it:
//   "Itinerary Recommendation Summary" lists ALL flight OPTIONS that were
//   ever presented (plural — e.g. two priced the same) — NOT reliable on
//   its own for "what was actually booked", confirmed on a real itinerary
//   where Option 1 (AA1684/AA2237) was shown but Option 2 (AA1650/AA842)
//   is what actually got ticketed.
//   "---Seat Selection Updated" lines name the ACTUAL flight numbers a seat
//   was assigned on — this is ground truth for which option was chosen.
// So: parse every option, parse the seat-selection flight numbers, keep
// only the options that cross-reference-match a seat-selection flight
// number. If there's no seat-selection match (not booked yet, or the format
// differs for a non-flight item), returns {} rather than guessing which of
// several same-priced options was the real one.
function parseFlightDetailsFromNotes(agentNotes) {
  const s = norm(agentNotes);
  if (!s) return {};
  const optionRe = /([A-Z0-9]{2})\s+(\d+)\s+\S\s+\S{3}\s+(\d{2}[A-Z]{3}\d{2})\s+(.+?)\s+to\s+(.+?)\s{2,}(\d{1,2}:\d{2})\s+(\d{1,2}:\d{2})/g;
  // Split into the presented options (each ends with its own "Total Fare").
  // 2026-12-18 (Vera: "how come only some are bringing back flight info" —
  // travellers were allowed to shop, and e.g. Southwest has NO seat selection,
  // so the old seat-only cross-reference matched nothing and left every flight
  // column blank): the chosen option is now found by
  //   1. seat-selection flight numbers (ground truth when present), else
  //   2. the option whose Total Fare equals the fare actually ticketed on the
  //      "---Items: ... Flight: X $N USD" line.
  const blocks = s.split(/\n\s*Option\s+\d+\s*\n/).slice(1);
  const options = [];
  blocks.forEach((blk, bi) => {
    const fare = (blk.match(/Total Fare\s+\$\s*([\d,]+(?:\.\d+)?)/) || [])[1];
    let mm; optionRe.lastIndex = 0;
    while ((mm = optionRe.exec(blk))) {
      options.push({ opt: bi + 1, fare: fare ? fare.replace(/,/g, '') : '', airline: mm[1], flightNum: mm[2], date: mm[3], from: mm[4].trim(), to: mm[5].trim(), depTime: mm[6], arrTime: mm[7] });
    }
  });
  if (!options.length) return {};

  const seatRe = /Seat\s+\S+\s+on\s+([A-Z0-9]{2})(\d+)\s+[A-Z]{3}-[A-Z]{3}/g;
  const bookedKeys = new Set();
  let m;
  while ((m = seatRe.exec(s))) bookedKeys.add(`${m[1]}${m[2]}`);

  let chosen = [];
  let approx = false;
  if (bookedKeys.size) chosen = options.filter(o => bookedKeys.has(`${o.airline}${o.flightNum}`));
  if (!chosen.length) {
    // distinct ticketed fare lines (Amgine repeats the same Items line; per-direction pricing gives 2 different ones)
    const items = new Map();
    const fre = /Flight:\s*([^\n$]+?)\s*\$\s*([\d,]+(?:\.\d+)?)\s*[A-Z]{3}/g;
    while ((m = fre.exec(s))) items.set(`${m[1].trim()}|${m[2]}`, Number(m[2].replace(/,/g, '')));
    const fares = [...items.values()];
    const total = fares.reduce((x, y) => x + y, 0);
    const eq = (x, y) => Math.abs(x - y) < 0.015;
    const optFare = o => Number(o.fare);
    // 1) an option priced exactly like one ticketed line, 2) exactly the sum of them
    chosen = options.filter(o => o.fare && fares.some(f => eq(f, optFare(o))));
    if (!chosen.length && fares.length > 1) chosen = options.filter(o => o.fare && eq(total, optFare(o)));
    // 3) fare drifted between quote and ticketing: closest option within 15%, flagged for Vera to confirm
    if (!chosen.length && total > 0) {
      const priced = options.filter(o => o.fare);
      const best = Math.min(...priced.map(o => Math.abs(optFare(o) - total)));
      if (priced.length && best / total <= 0.15) { chosen = priced.filter(o => Math.abs(Math.abs(optFare(o) - total) - best) < 0.015); approx = true; }
    }
  }
  if (!chosen.length) return {};
  const ambiguous = approx || new Set(chosen.map(o => o.opt)).size > 1;

  const seen = new Set();
  const matched = [];
  for (const o of chosen) {
    const key = `${o.opt}:${o.airline}${o.flightNum}:${o.date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(o);
  }

  // One-line summary of every booked flight for a single "Amgine Booking Info"
  // column (Vera, 2026-10-27 — the separate columns made the sheet too wide).
  const to12h = t => { const [h, mi] = t.split(':').map(Number); return `${h % 12 || 12}:${String(mi).padStart(2, '0')}${h < 12 ? 'AM' : 'PM'}`; };
  const city = x => x.split('/')[0].trim().toUpperCase();
  const pnrMatch = s.match(/PNR:\s*([A-Z0-9]+),\s*SuperPNR/);
  const info = matched.map(o => `${ambiguous ? `[Opt ${o.opt}] ` : ''}${o.airline}${o.flightNum} ${o.date.slice(0, 5)} ${city(o.from)} - ${city(o.to)} ${to12h(o.depTime)}-${to12h(o.arrTime)}`).join(' | ');
  return {
    bookingInfo: ambiguous ? `(${approx ? 'closest fare match' : 'same price as another option'} - confirm) ${info}` : info,
    airline: [...new Set(matched.map(o => o.airline))].join(', '),
    flightNumbers: matched.map(o => `${o.airline}${o.flightNum}`).join(', '),
    flightDates: matched.map(o => o.date).join(', '),
    flightTimes: matched.map(o => `${o.depTime}-${o.arrTime}`).join(', '),
    pnr: pnrMatch ? pnrMatch[1] : '',
  };
}

// 2026-09-21: Amgine deprecated the old user-based-credential login (grant_type
// password + username/password) in favor of a client-key-only flow
// (grant_type=client_credentials, just client_id+client_secret+scope, no user
// account at all — confirmed by Derek Hurren-Kelly). No more required
// maintenance/password-lifespan on a user account = no more surprise breakage.
async function getAmgineToken(mode) {
  const cid = process.env.AMGINE_CLIENT_ID;
  const secret = process.env.AMGINE_CLIENT_SECRET;
  const base = {
    grant_type: process.env.AMGINE_GRANT_TYPE,
    scope: process.env.AMGINE_SCOPE,
  };
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  let fields = { ...base };
  if (mode === 'basic') {
    // client_secret_basic: client creds in Authorization header
    headers['Authorization'] = 'Basic ' + Buffer.from(`${cid}:${secret}`).toString('base64');
  } else {
    // client_secret_post: client creds in the body
    fields = { client_id: cid, client_secret: secret, ...base };
  }
  const r = await fetch(process.env.AMGINE_TOKEN_URL, {
    method: 'POST', headers, body: new URLSearchParams(fields).toString(),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && !!j.access_token, token: j.access_token, status: r.status, detail: j };
}

// Which traveller rows are eligible for an automatic send: Ready to Book, has a
// name, not already sent (no itinerary id), and not currently mid-send (SENDING).
function scanRows(master, M) {
  return (master.rows || []).filter(r => {
    const named = norm(M.val(r, 'First Name')) || norm(M.val(r, 'Last Name'));
    if (!isTrue(M.val(r, 'Ready to Book')) || !named) return false;
    if (norm(M.val(r, 'Amgine Itinerary ID'))) return false;               // already sent
    if (norm(M.val(r, 'Amgine Status')).toLowerCase() === SENDING.toLowerCase()) return false; // in flight
    return true;
  });
}

// Build + fire a New Request for one traveller row, then write the itinerary id
// back. On any failure, write a visible "Booking failed: <reason>" onto the row
// so an agent sees it (instead of a silent blank). Never throws.
async function sendOne({ api, amgToken, mrow, M, groups, G, dryRun }) {
  const rowId = mrow.id;
  const setStatus = async (s) => {
    if (!M.id('Amgine Status')) return;
    await api(`/sheets/${MASTER}/rows`, { method: 'PUT', body: JSON.stringify([{ id: rowId, cells: [{ columnId: M.id('Amgine Status'), value: String(s).slice(0, 4000) }, ...(M.id('Amgine Status Updated') ? [{ columnId: M.id('Amgine Status Updated'), value: new Date().toISOString() }] : [])] }]) });
  };

  // Swoogo/CVENT registrants: the client wants their PERSONAL email on the
  // Amgine request / PNR (manager, 2026-12-17). The parser drops it into the
  // 'Personal Email' column if the sheet has one, else 'Alternate Email'
  // (cc_email_address). Only used for CVENT/Swoogo-sourced rows, and only when
  // it looks like an email; otherwise the normal Email column is sent.
  const looksEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
  const srcIsSwoogo = /cvent|swoogo/i.test(norm(M.val(mrow, 'Source')));
  const personalEmail = (() => {
    const p = norm(M.val(mrow, 'Personal Email')) || (srcIsSwoogo ? norm(M.val(mrow, 'Alternate Email')) : '');
    return looksEmail(p) ? p : '';
  })();

  const t = {
    first: norm(M.val(mrow, 'First Name')), middle: norm(M.val(mrow, 'Middle Name')),
    last: norm(M.val(mrow, 'Last Name')), gender: toGender(M.val(mrow, 'Gender')),
    dob: toDOB(M.val(mrow, 'Date of Birth')), email: personalEmail || norm(M.val(mrow, 'Email')) || norm(M.val(mrow, 'Email Address')),
    // 'Known Traveller Number' column never existed on the sheet — the real
    // column is 'Global Entry Number' (2026-09-15, Vera). Global Entry, TSA
    // PreCheck, and NEXUS are all DHS Trusted Traveler Programs and share the
    // same KnownTravelerNumber usage in GDS/Secure Flight, so one column
    // covers all of them — no separate Nexus field needed.
    phone: norm(M.val(mrow, 'Phone Number')), ktn: norm(M.val(mrow, 'Global Entry Number')) || norm(M.val(mrow, 'Known Traveller Number')),
    redress: norm(M.val(mrow, 'Redress Number')), country: norm(M.val(mrow, 'Pass Country of Issue')),
    groupId: norm(M.val(mrow, 'Group ID')),
    // ── Guest (Vera, 2026-10-01): a traveller can bring one guest, filled in on
    // the SAME row (no separate guest row). Only the fields that actually exist
    // as dedicated "Guest ..." columns on this sheet are sent — same restraint
    // as the principal traveller above (no Phone column for guests exists,
    // so that one is simply omitted, never guessed/invented).
    // First/Middle/Last split into their own columns (Vera, 2026-10-01, same
    // day) — replaced an earlier single "Guest Name" column that we naively
    // split on whitespace; this is exact, no guessing needed.
    guestFirst: norm(M.val(mrow, 'Guest First Name')),
    guestMiddle: norm(M.val(mrow, 'Guest Middle Name')),
    guestLast: norm(M.val(mrow, 'Guest Last Name')),
    guestEmail: norm(M.val(mrow, 'Guest Email Address')),
    guestDob: toDOB(M.val(mrow, 'Guest DOB')),
    // 'Guest Gender' added by Vera's manager 2026-10-01 — same conversion as
    // the principal's own 'Gender' column.
    guestGender: toGender(M.val(mrow, 'Guest Gender')),
    // 'Guest TSA Number' added by Vera 2026-10-01 — same single-field covers
    // Global Entry/TSA PreCheck/NEXUS/Redress as the principal's own KTN
    // column does (see note above on 'Global Entry Number'/'Known Traveller
    // Number'); mapped to the same KnownTravelerNumber field in the payload.
    guestKtn: norm(M.val(mrow, 'Guest TSA Number')),
    // Agents have been typing the actual date into 'Departure Time'/'Return
    // Time' instead of 'Departure Date'/'Return Date' (found 2026-09-01,
    // Vera) — fall back to the Time columns so Intent still builds either way.
    depDate: M.val(mrow, 'Departure Date') || M.val(mrow, 'Departure Time'),
    retDate: M.val(mrow, 'Return Date') || M.val(mrow, 'Return Time'),
    // 'Departure City' and 'Departure Airport (IATA)' merged into one column,
    // 'Departure Airport' (2026-08-27) — the old (IATA) column was always
    // empty in practice; all real data (IATA codes, city names, "X -> Y"
    // strings) lived in 'Departure City'.
    depIATA: norm(M.val(mrow, 'Departure Airport')),
    // 'Arrival Airport (IATA)' renamed to 'Arriving Airport' (2026-09-01) — had
    // 0 data on it, confirmed safe; this is now the clear "destination" field
    // agents fill in when Departure Airport holds only the origin (e.g. 'YYZ').
    arrIATA: norm(M.val(mrow, 'Arriving Airport')),
    depTrip: norm(M.val(mrow, 'Departure Trip')) || norm(M.val(mrow, 'Departure Airport')),
    retTrip: norm(M.val(mrow, 'Return Trip/City')),
  };
  const who = `${t.first} ${t.last}`.trim();
  if (!t.first && !t.last) { await setStatus('Booking failed: missing traveller name'); return { rowId, error: 'no name' }; }

  // A guest exists only if a name or email was actually entered for one — no-op
  // otherwise (every existing row with no guest data sends byte-for-byte the
  // same single-traveller payload as before this feature existed).
  const hasGuest = !!(t.guestFirst || t.guestLast || t.guestEmail);
  let guest = null;
  if (hasGuest) {
    guest = { first: t.guestFirst, middle: t.guestMiddle, last: t.guestLast, email: t.guestEmail, dob: t.guestDob, ktn: t.guestKtn, gender: t.guestGender };
  }

  const grow = (groups.rows || []).find(r => norm(G.val(r, 'GROUP ID')).toLowerCase() === t.groupId.toLowerCase());
  if (!grow) { await setStatus(`Booking failed: group "${t.groupId}" not found`); return { rowId, traveller: who, error: `group "${t.groupId}" not found` }; }
  const branchGuid = norm(G.val(grow, 'Amgine Branch GUID'));
  const policyGuid = norm(G.val(grow, 'Amgine Policy GUID'));
  if (!branchGuid) { await setStatus(`Booking failed: group "${t.groupId}" not onboarded`); return { rowId, traveller: who, error: `group "${t.groupId}" not onboarded` }; }

  // Per-group flow control (manager's new group columns). DirectToAgent must stay
  // TRUE: with Intent specified it bypasses Amgine's AI, and false makes the request
  // EXPIRE (per Amgine's API notes). Only BypassAgent toggles — "Direct to traveller"
  // checked => BypassAgent true (skip the agent, straight to Agent_Approved ->
  // traveller); unchecked => agent reviews first (Option 2 default / "Agent
  // internvention"). Column name "Direct to traveller" matched exactly.
  const truthy = (v) => v === true || v === 'true';
  const directToTraveller = truthy(G.val(grow, 'Direct to traveller'));
  const flow = { DirectToAgent: true, BypassAgent: directToTraveller };

  // ═══════════════════════════════════════════════════════════════════════════
  // ▶▶ PCC / GDS BOOKING PROFILES  (Ray's "BookingProfile" payload lives here) ◀◀
  //    Booking PCC  = group 'PCC' column      (where we book/ticket)
  //    Profile PCC  = group 'Profile PCC' col (where the GDS profile is found)
  //    Profile IDs  = 'Company Profile ID' / 'Group Profile ID' (numeric Sabre IDs)
  //    Type is 'Corporate' today — flip to 'Traveler' if Ray confirms.
  //    Output object `bookingProfile` is injected into the payload below (see ★).
  // ═══════════════════════════════════════════════════════════════════════════
  // GDS booking profiles (Vera 2026-07-08): a booking pulls TWO account-level Sabre
  // profiles — the COMPANY profile ID and the GROUP profile ID — plus the PCC.
  // (Individual traveller profiles are pulled by the traveller's email, which we
  // already send in GuestSettings.) Both are shared/account-level, so
  // GdsProfileType is "Corporate" (manager's call, 2026-07-07). Profiles are
  // optional — no checkbox/IDs/PCC = book as guest.
  const groupPcc = norm(G.val(grow, 'PCC'));
  // "Profile PCC" = the PCC where the GDS profile lives (Ray: "the PCC where the
  // profile is found"), which can differ from the branch/booking PCC. Falls back
  // to the booking PCC when the column is blank so existing groups keep working.
  const profilePcc = norm(G.val(grow, 'Profile PCC')) || groupPcc;
  const companyProfileId = norm(G.val(grow, 'Company Profile ID'));
  const groupProfileId = norm(G.val(grow, 'Group Profile ID')) || norm(G.val(grow, 'Sabre Profile ID'));
  let bookingProfile = null;
  if (profilePcc) {
    const profs = [];
    if (companyProfileId) profs.push({ Pcc: profilePcc, GdsProfileId: companyProfileId, GdsProfileType: 'Corporate', TravelerType: 'UnProfiled' });
    if (groupProfileId) profs.push({ Pcc: profilePcc, GdsProfileId: groupProfileId, GdsProfileType: 'Corporate' });
    if (profs.length) bookingProfile = profs;
  }

  // ── Negotiated rate codes / tour codes (Raymond, 2026-08-05; 3rd/4th slots
  // added 2026-10-07; refactored to a loop + 5th slot added 2026-10-08 per
  // Vera — "they can't add it on their end" meant the Smartsheet column
  // itself, not an Amgine-side limit, so same pattern as slot 4: create the
  // column ourselves, then wire it in) ─────────────────────────────────────
  // Sent at the ROOT of the booking payload as BranchInfo.AirConfig.NegotiatedRateCodes:
  //   { Airline, CorporateId }  = an airline snap code / contracted rate
  //   { Airline, TourCode }     = a tour code (same array, different key per entry)
  // Source: dedicated Airline column paired with its code column on the group
  // row (LIVE GROUP MASTERSHEET). Slots 1/2 predate this convention and use
  // their own historical column names; slots 3+ follow 'Airline N'/'Snap
  // code N'/'Tour Code N' (space before the number, lowercase "code") —
  // confirmed exact via a live column listing before ever wiring a new slot
  // in, never guessed (lesson from the §38 PE Emails saga). A slot is a
  // no-op unless BOTH its airline and code are filled in.
  const RATE_CODE_SLOTS = [
    { airlineCol: 'Airline1', snapCol: 'Snap Code/Contract Code', tourCol: 'Tour Code' },
    { airlineCol: 'Airline2', snapCol: 'Snap/Contract Code 2', tourCol: 'Tour Code2' },
    { airlineCol: 'Airline 3', snapCol: 'Snap code 3', tourCol: 'Tour Code 3' },
    { airlineCol: 'Airline 4', snapCol: 'Snap code 4', tourCol: 'Tour Code 4' },
    { airlineCol: 'Airline 5', snapCol: 'Snap code 5', tourCol: 'Tour Code 5' },
  ];
  const negotiatedRateCodes = RATE_CODE_SLOTS.flatMap(({ airlineCol, snapCol, tourCol }) => {
    const airline = norm(G.val(grow, airlineCol)).toUpperCase();
    if (!airline) return [];
    const snap = norm(G.val(grow, snapCol));
    const tour = norm(G.val(grow, tourCol));
    return [
      ...(snap ? [{ Airline: airline, CorporateId: snap }] : []),
      ...(tour ? [{ Airline: airline, TourCode: tour }] : []),
    ];
  });
  const hasNegotiatedRateCodes = negotiatedRateCodes.length > 0;

  // ── Email Country (Raymond, 2026-08-15) — controls which localized content
  // Amgine renders in the traveler-facing email. "cad" or "us", column can be
  // left blank; anything other than "cad" (including blank) defaults to "us".
  // Sent on every booking (unlike the no-op-by-default fields above).
  const emailCountry = norm(G.val(grow, 'Email Country')).toLowerCase() === 'cad' ? 'cad' : 'us';
  const branchInfo = {};
  if (hasNegotiatedRateCodes) branchInfo.AirConfig = { NegotiatedRateCodes: negotiatedRateCodes };
  branchInfo.Notifications = { CustomTripData: { Country: emailCountry } };

  const origin = toIATA(t.depIATA) || toIATA(t.depTrip.split(/->|→|—|-/)[0] || t.depTrip);
  const dest = toIATA(t.arrIATA) || toIATA(t.depTrip.split(/->|→|—|-/)[1] || '') || toIATA(t.retTrip);
  // 'stops' was hardcoded to ['NonStop'] on every leg, forcing nonstop-only
  // search results — removed per Vera 2026-10-14, she wants connections
  // allowed too, not restricted to direct flights only.
  const intentNodes = [];
  if (origin && dest && toISODate(t.depDate)) intentNodes.push({ Flight: { From: origin, To: dest, DepartureDate: toISODate(t.depDate) } });
  if (origin && dest && toISODate(t.retDate)) intentNodes.push({ Flight: { From: dest, To: origin, DepartureDate: toISODate(t.retDate) } });

  // ── Email settings (optional, per group row) ────────────────────────────
  // TODO(Ray / email session): confirm Amgine's exact field name + shape for
  // routing/CC/reply-to. These columns are BLANK on every group today, so
  // `emailSettings` stays empty and the payload is byte-for-byte unchanged —
  // this only activates once a group row has an email column filled in.
  const splitEmails = (s) => norm(s).split(/[;,]/).map((x) => x.trim()).filter(Boolean);
  const notifyEmails = splitEmails(G.val(grow, 'Notify Emails'));
  const ccEmails = splitEmails(G.val(grow, 'CC Emails'));
  const replyTo = norm(G.val(grow, 'Reply-To Email'));
  const emailSettings = {};
  if (notifyEmails.length) emailSettings.To = notifyEmails;
  if (ccEmails.length) emailSettings.Cc = ccEmails;
  if (replyTo) emailSettings.ReplyTo = replyTo;
  const hasEmailSettings = Object.keys(emailSettings).length > 0;

  // IntentOnly turned OFF (Raymond, 2026-09-01): now that every booking sends
  // real Intent.Nodes (Departure Airport/Date/Return Date or Time fallback —
  // see AMGINE_HANDOFF.md §26/§29), IntentOnly:true was still causing the
  // Agent-Experience timeout on some itineraries even with real intent
  // present. Setting it false makes Amgine actually use the Intent we send
  // (fetches content for it, still editable in Edit Mode) instead of
  // continuing to defer to the traveller building their own trip in JENi.
  const payload = {
    ExternalId: { Id: String(rowId), ThreadId: t.groupId || String(rowId) },
    TmcGuid: process.env.AMGINE_TMC_GUID, From: t.email || process.env.AMGINE_USERNAME, To: process.env.AMGINE_USERNAME,
    Subject: `(KCG) ${who} — ${t.groupId}`, Body: `Kensington group booking for ${who} (group ${t.groupId}).`,
    Hash: process.env.AMGINE_HASH,
    // ★ BranchInfo — merges NegotiatedRateCodes (Raymond, 2026-07-31, no-op unless
    //   a snap/tour code is set) with Notifications.CustomTripData.Country
    //   (Raymond, 2026-08-15, always sent — defaults to "us").
    BranchInfo: branchInfo,
    // ★ EmailSettings — field NAME is a best guess (confirm with Ray). Omitted
    //   entirely unless a group row has Notify/CC/Reply-To filled, so this is a
    //   no-op for every current booking. { To:[...], Cc:[...], ReplyTo:'...' }
    ...(hasEmailSettings ? { EmailSettings: emailSettings } : {}),
    // ★ Guest (Vera, 2026-10-01; per Derek Hurren-Kelly/Amgine, 2026-09-30):
    //   "for adding guests it is the same call as for individual travellers
    //   /publicapi/api/TravelRequest/new. The difference being when using for
    //   multi travellers, you would include the principal traveller, followed
    //   by their guest, in a single call." So a guest is just a second entry
    //   in BOTH TravelerRequested and TravelerInformation, appended after the
    //   principal's — no separate API call, no separate row needed.
    TravelerRequested: [
      { AmgineTravelerId: -1, AmgineServicedEntityBranchGuid: branchGuid, TravelerFirstName: t.first, TravelerLastName: t.last, ...(policyGuid ? { AmginePolicyGuid: policyGuid } : {}) },
      ...(guest ? [{ AmgineTravelerId: -1, AmgineServicedEntityBranchGuid: branchGuid, TravelerFirstName: guest.first, TravelerLastName: guest.last, ...(policyGuid ? { AmginePolicyGuid: policyGuid } : {}) }] : []),
    ],
    TravelerInformation: [
      { GuestSettings: { GuestFieldSnapshots: [
      { FieldName: 'FirstName', Data: t.first || null }, { FieldName: 'MiddleName', Data: t.middle || null },
      { FieldName: 'LastName', Data: t.last || null }, { FieldName: 'Gender', Data: t.gender || null },
      { FieldName: 'DateOfBirth', Data: t.dob || null }, { FieldName: 'Email', Data: t.email || null },
      { FieldName: 'Phone', Data: t.phone || null }, { FieldName: 'KnownTravelerNumber', Data: t.ktn || null },
      { FieldName: 'RedressNumber', Data: t.redress || null }, { FieldName: 'CountryOfIssue', Data: t.country || null },
      // ★ BookingProfile (PCC + GDS profile IDs) gets attached here, if set above.
      // Blank fields are OMITTED (not sent as null) — Raymond/Vera 2026-08-06:
      // an explicit null for DateOfBirth/Phone was blanking out those fields on
      // a traveler who resolves as an EXTERNAL match, instead of letting Amgine
      // fall back to the matched Sabre profile's own DOB/phone.
    ].filter((f) => f.Data != null) },
      // ★ PE Emails custom field (Raymond, 2026-08-26; format corrected
      // 2026-09-23 per Colin Braganza/Amgine): the traveler's email we send
      // above wasn't landing in the Sabre PNR's own "PE" (Passenger Email)
      // field, so Ray added a branch-level Custom Field named "PE Emails" that
      // we populate ourselves — Amgine's backend maps this into the actual PNR.
      // Went through two wrong guesses first: "PE\{email}\" (Ray's emailed
      // example rendered the delimiter as "¥", assumed mangled backslash), then
      // "PE/{email}/" (Colin's first answer) — a live test (Vera typed that
      // exact format straight into Amgine's own intake form, bypassing our
      // code) proved the email still never reached the PNR either way, so the
      // wrapper itself was never the issue. Colin's final answer: just the raw
      // email address, no "PE" prefix, no delimiter at all.
      ...(t.email ? { CustomFields: [{ Name: 'PE Emails', Data: t.email }] } : {}),
      ...(bookingProfile ? { BookingProfile: bookingProfile } : {}) },
      // ★ Guest entry — only the fields that have a dedicated "Guest ..."
      // column on the sheet today (First/Middle/Last Name, Email Address,
      // DOB, Gender, TSA Number — all added 2026-10-01). No Phone/
      // CountryOfIssue column exists for a guest, so those are simply never
      // sent — not guessed, not invented, same restraint as every other
      // field in this payload. 'Guest TSA Number' is ONE combined field
      // (Vera's own naming) mapped to KnownTravelerNumber — same
      // single-field convention as the principal's own Global Entry Number/
      // Known Traveller Number. No separate Guest Redress Number column
      // exists, so RedressNumber is never sent for a guest.
      ...(guest ? [{ GuestSettings: { GuestFieldSnapshots: [
        { FieldName: 'FirstName', Data: guest.first || null },
        { FieldName: 'MiddleName', Data: guest.middle || null },
        { FieldName: 'LastName', Data: guest.last || null },
        { FieldName: 'Gender', Data: guest.gender || null },
        { FieldName: 'DateOfBirth', Data: guest.dob || null },
        { FieldName: 'Email', Data: guest.email || null },
        { FieldName: 'KnownTravelerNumber', Data: guest.ktn || null },
      ].filter((f) => f.Data != null) },
        ...(guest.email ? { CustomFields: [{ Name: 'PE Emails', Data: guest.email }] } : {}) }] : []),
    ],
    Intent: { Nodes: intentNodes }, IntentOnly: false, ...flow,
  };

  // Preview mode (2026-10-07): return the exact payload that WOULD be sent,
  // without actually sending it or touching the row's status — lets us show
  // the real JSON for any row live (e.g. on a screenshare with Amgine)
  // without firing a real booking. Nothing below this point runs.
  if (dryRun) return { rowId, traveller: who, dryRun: true, payload };

  let amgRes, amgJson;
  try {
    amgRes = await fetch(process.env.AMGINE_API_URL, {
      method: 'POST', headers: { Authorization: `Bearer ${amgToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    amgJson = await amgRes.json().catch(() => ({}));
  } catch (err) {
    await setStatus(`Booking failed: ${norm(err.message) || 'network error'}`);
    return { rowId, traveller: who, error: 'Amgine request threw', detail: err.message };
  }
  if (!amgRes.ok) {
    const reason = norm(amgJson.message || amgJson.error || amgJson.title) || `HTTP ${amgRes.status}`;
    await setStatus(`Booking failed: ${reason}`);
    return { rowId, traveller: who, error: 'Amgine request failed', status: amgRes.status, detail: amgJson };
  }

  const itinId = amgJson.itineraryId ?? amgJson.ItineraryId ?? '';
  const cells = [];
  if (M.id('Amgine Itinerary ID') && itinId !== '') cells.push({ columnId: M.id('Amgine Itinerary ID'), value: String(itinId) });
  if (M.id('Amgine Link') && itinId !== '') cells.push({ columnId: M.id('Amgine Link'), value: agentLink(itinId) });
  if (M.id('Amgine Status')) cells.push({ columnId: M.id('Amgine Status'), value: guest ? `Sent (+ guest ${guest.first} ${guest.last})`.trim() : 'Sent' });
  // Status changed by us -> stamp "Amgine Status Updated" too (Vera 2026-10-16: the stamp updates whenever the status changes)
  if (M.id('Amgine Status') && M.id('Amgine Status Updated')) cells.push({ columnId: M.id('Amgine Status Updated'), value: new Date().toISOString() });
  if (cells.length) await api(`/sheets/${MASTER}/rows`, { method: 'PUT', body: JSON.stringify([{ id: rowId, cells }]) });

  return { rowId, traveller: who, ok: true, itineraryId: itinId, flightLegs: intentNodes.length, airports: { origin, dest }, guest: guest ? `${guest.first} ${guest.last}`.trim() : null };
}

// Claim the rows (dup guard) → get token + groups once → fire in small parallel
// batches so a big group doesn't run 40 calls back-to-back and time out.
async function bookRows({ api, rows, M }) {
  if (!rows.length) return { ok: true, processed: 0, results: [], note: 'no matching travellers to book' };

  // (#2) Stamp every selected row SENDING up front so an overlapping scan skips them.
  if (M.id('Amgine Status')) {
    await api(`/sheets/${MASTER}/rows`, {
      method: 'PUT',
      body: JSON.stringify(rows.map(r => ({ id: r.id, cells: [{ columnId: M.id('Amgine Status'), value: SENDING }, ...(M.id('Amgine Status Updated') ? [{ columnId: M.id('Amgine Status Updated'), value: new Date().toISOString() }] : [])] }))),
    });
  }

  let auth = await getAmgineToken('basic');
  if (!auth.ok) auth = await getAmgineToken('post');
  if (!auth.ok) {
    // Token failed — nothing was sent; clear the SENDING marks so the next scan retries.
    if (M.id('Amgine Status')) {
      await api(`/sheets/${MASTER}/rows`, {
        method: 'PUT',
        body: JSON.stringify(rows.map(r => ({ id: r.id, cells: [{ columnId: M.id('Amgine Status'), value: 'Booking failed: Amgine login failed' }, ...(M.id('Amgine Status Updated') ? [{ columnId: M.id('Amgine Status Updated'), value: new Date().toISOString() }] : [])] }))),
      });
    }
    return { ok: false, processed: 0, error: 'Amgine token failed', detail: auth.detail };
  }

  const groups = await (await api(`/sheets/${GROUPS}`)).json();
  const G = indexSheet(groups);

  // (#4) parallel batches of CONCURRENCY; sendOne never throws.
  const results = [];
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const chunk = rows.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(chunk.map(mrow => sendOne({ api, amgToken: auth.token, mrow, M, groups, G })));
    results.push(...settled);
  }
  return { ok: true, processed: results.length, results };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const TOKEN = process.env.SMARTSHEET_API_TOKEN;
  const api = ss(TOKEN);
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});


  // TEMP: scan whole CVENT sheet for rows missing from master (strict
  // email+first+last+group match). Read-only, no writes. Remove after use.
  if (norm(body.__scanMissing)) {
    const CVENT = '1658234917048196';
    const cvent = await (await api(`/sheets/${CVENT}`)).json();
    const CI = indexSheet(cvent);
    const master = await (await api(`/sheets/${MASTER}`)).json();
    const MI = indexSheet(master);
    const masterKeys = new Set((master.rows || []).map(r =>
      [norm(MI.val(r, 'Email')).toLowerCase(), norm(MI.val(r, 'First Name')).toLowerCase(),
       norm(MI.val(r, 'Last Name')).toLowerCase(), norm(MI.val(r, 'Group ID')).toLowerCase()].join('|')
    ));
    const titles = (cvent.columns || []).map(c => c.title);
    const missing = [];
    for (const r of cvent.rows || []) {
      const email = norm(CI.val(r, 'Email Address'));
      const first = norm(CI.val(r, 'First Name'));
      const last = norm(CI.val(r, 'Last Name'));
      const gid = norm(CI.val(r, 'Group ID'));
      if (!email || !first) continue; // skip junk/empty rows
      const key = [email.toLowerCase(), first.toLowerCase(), last.toLowerCase(), gid.toLowerCase()].join('|');
      if (!masterKeys.has(key)) {
        const vals = {};
        for (const t of titles) { const v = CI.val(r, t); if (v !== '' && v != null) vals[t] = v; }
        missing.push({ rowId: r.id, rowNumber: r.rowNumber, first, last, email, groupId: gid, values: vals });
      }
    }
    return res.status(200).json({ ok: true, cventTotal: (cvent.rows || []).length, masterTotal: (master.rows || []).length, missingCount: missing.length, missing });
  }






  // READ-ONLY debug: { __notes: '<itineraryId>' } → raw agentNotes for that itinerary.
  if (norm(body.__notes)) {
    let auth = await getAmgineToken('basic'); if (!auth.ok) auth = await getAmgineToken('post');
    if (!auth.ok) return res.status(200).json({ ok: false, error: 'Amgine token failed' });
    const r = await fetch(`https://app.amgine.ai/publicapi/api/AgentApp/requests/${AMGINE_WORKSPACE_GUID}/${norm(body.__notes)}`, { headers: { Authorization: `Bearer ${auth.token}` } });
    const full = await r.json().catch(() => null);
    return res.status(200).json({ ok: true, notes: norm(full?.itinerary?.agentNotes), user: full?.itineraryIntent?.userNodes?.[0]?.user || null, travellerKeys: full ? Object.keys(full).filter(k => /travel|guest|user|profile/i.test(k)) : [] });
  }

  // ── BACKFILL: { __backfillPnr: true[, dryRun:false][, limit:25][, force:true] } ──
  // Re-reads Amgine's agentNotes for master rows that have an itinerary id but
  // an empty PNR and fills PNR (+ Booked Details/Amount + flight columns where
  // blank). DRY RUN unless dryRun:false is passed explicitly. Rows whose notes
  // have no PNR yet are reported (with a notes snippet) and left untouched.
  if (isTrue(body.__backfillPnr)) {
    try {
      const master = await (await api(`/sheets/${MASTER}`)).json();
      const M = indexSheet(master);
      const dry = body.dryRun !== false;
      const limit = Math.min(Number(body.limit) || 25, 60);
      const todo = (master.rows || []).filter(r => norm(M.val(r, 'Amgine Itinerary ID')) && (!norm(M.val(r, 'PNR')) || (isTrue(body.force) && !norm(M.val(r, 'Flight Number(s)'))))).slice(Number(body.offset) || 0, (Number(body.offset) || 0) + limit);
      let auth = await getAmgineToken('basic');
      if (!auth.ok) auth = await getAmgineToken('post');
      if (!auth.ok) return res.status(200).json({ ok: false, error: 'Amgine token failed' });
      const out = { ok: true, dryRun: dry, candidates: todo.length, filled: 0, noPnrInNotes: 0, errors: 0, filledRows: [], unparsed: [] };
      for (let i = 0; i < todo.length; i += 5) {
        await Promise.all(todo.slice(i, i + 5).map(async (row) => {
          const itinId = norm(M.val(row, 'Amgine Itinerary ID'));
          try {
            const r = await fetch(`https://app.amgine.ai/publicapi/api/AgentApp/requests/${AMGINE_WORKSPACE_GUID}/${itinId}`, { headers: { Authorization: `Bearer ${auth.token}` } });
            const full = await r.json().catch(() => null);
            const notes = full?.itinerary?.agentNotes;
            const flight = parseFlightDetailsFromNotes(notes);
            const booked = parseBookedFromNotes(notes);
            const pnr = parsePnrFromNotes(notes);
            if (!pnr) {
              out.noPnrInNotes++;
              if (out.unparsed.length < 6) out.unparsed.push({ rowId: row.id, itinId, status: norm(M.val(row, 'Amgine Status')), notesLen: norm(notes).length, snippet: norm(notes).slice(0, 220) });
              return;
            }
            const cells = [{ columnId: M.id('PNR'), value: pnr }];
            const blank = (t) => M.id(t) && !norm(M.val(row, t));
            if (booked.bookedDetails && blank('Booked Details')) cells.push({ columnId: M.id('Booked Details'), value: booked.bookedDetails.slice(0, 4000) });
            if (booked.bookedAmount && blank('Booked Amount')) cells.push({ columnId: M.id('Booked Amount'), value: booked.bookedAmount.slice(0, 4000) });
            if (flight.airline && blank('Airline')) cells.push({ columnId: M.id('Airline'), value: flight.airline });
            if (flight.flightNumbers && blank('Flight Number(s)')) cells.push({ columnId: M.id('Flight Number(s)'), value: flight.flightNumbers });
            if (flight.flightDates && blank('Flight Date(s)')) cells.push({ columnId: M.id('Flight Date(s)'), value: flight.flightDates });
            if (flight.flightTimes && blank('Flight Time(s)')) cells.push({ columnId: M.id('Flight Time(s)'), value: flight.flightTimes });
            if (flight.bookingInfo && blank('Amgine Booking Info')) cells.push({ columnId: M.id('Amgine Booking Info'), value: flight.bookingInfo.slice(0, 4000) });
            if (!dry) await api(`/sheets/${MASTER}/rows`, { method: 'PUT', body: JSON.stringify([{ id: row.id, cells }]) });
            out.filled++;
            if (out.filledRows.length < 10) out.filledRows.push({ rowId: row.id, itinId, pnr, cols: cells.length });
          } catch (e) { out.errors++; }
        }));
      }
      return res.status(200).json(out);
    } catch (err) {
      return res.status(200).json({ ok: false, error: err.message });
    }
  }

  // ── SMARTSHEET webhook: verification challenge ──────────────────────────
  // When the webhook is enabled, Smartsheet POSTs a challenge header; echo it.
  const hookChallenge = req.headers['smartsheet-hook-challenge'];
  if (hookChallenge) {
    res.setHeader('Smartsheet-Hook-Response', hookChallenge);
    return res.status(200).json({ smartsheetHookResponse: hookChallenge });
  }

  // ── WEBHOOK half (Amgine -> us) ─────────────────────────────────────────
  // Amgine posts a lifecycle state change (identified by ItineraryState). Match
  // the traveller row by ExternalId (the row id we sent) or, as a fallback, by
  // ItineraryId, then write status + a clickable link + Note + PNR back.
  // Always answer 200 so Amgine doesn't retry on our bookkeeping hiccups.
  if (body.ItineraryState) {
    try {
      const master = await (await api(`/sheets/${MASTER}`)).json();
      const M = indexSheet(master);
      const rows = master.rows || [];
      const extId = norm(body.ExternalId);
      const itinId = body.ItineraryId != null ? String(body.ItineraryId) : '';

      let row = null;
      if (extId) row = rows.find(r => String(r.id) === extId);
      if (!row && itinId) row = rows.find(r => norm(M.val(r, 'Amgine Itinerary ID')) === itinId);
      if (!row) {
        // No matching row = this itinerary didn't originate from our own SEND
        // flow — most likely a White Label submission that went straight to
        // Amgine. Per Raymond (2026-09-15): on a "Ready" state with no match,
        // pull the full submitted request via his GetRequest endpoint and add
        // it to Smartsheet as a new traveller row instead of just dropping it.
        if (norm(body.ItineraryState) === 'Ready' && itinId && norm(body.WorkspaceGuid)) {
          try {
            let auth = await getAmgineToken('basic');
            if (!auth.ok) auth = await getAmgineToken('post');
            if (auth.ok) {
              const r = await fetch(`https://app.amgine.ai/publicapi/api/AgentApp/requests/${body.WorkspaceGuid}/${itinId}`, {
                headers: { Authorization: `Bearer ${auth.token}` },
              });
              const wl = await r.json().catch(() => null);
              const user = wl?.itineraryIntent?.userNodes?.[0]?.user;
              const elements = wl?.itineraryIntent?.userNodes?.[0]?.elements || [];
              const depLeg = elements[0]?.flightElement;
              const retLeg = elements[1]?.flightElement;
              const depAirport = depLeg ? `${depLeg.from?.airportCode || ''} -> ${depLeg.to?.airportCode || ''}` : '';
              // ★ Booked Details / Booked Amount (Vera, 2026-10-15 — "Consuming
              // Info Request": travel intent comes back to Smartsheets for
              // reference, specifically what was booked + amount). Usually
              // empty this early (Ready fires before a flight is selected),
              // but costs nothing to try — see parseBookedFromNotes() for why
              // this is the only place this data actually exists.
              const booked = parseBookedFromNotes(wl?.itinerary?.agentNotes);
              // ★ Airline/Flight Number(s)/Date(s)/Time(s)/PNR, as separate
              // columns (Vera, 2026-10-16 — see parseFlightDetailsFromNotes()).
              const flight = parseFlightDetailsFromNotes(wl?.itinerary?.agentNotes);
              const cells = [];
              if (M.id('Group ID') && wl?.servicedEntityBranchName) cells.push({ columnId: M.id('Group ID'), value: wl.servicedEntityBranchName });
              if (M.id('First Name') && user?.firstName) cells.push({ columnId: M.id('First Name'), value: user.firstName });
              if (M.id('Last Name') && user?.lastName) cells.push({ columnId: M.id('Last Name'), value: user.lastName });
              if (M.id('Email') && (wl?.travellerEmailAddress || user?.emailAddress)) cells.push({ columnId: M.id('Email'), value: wl.travellerEmailAddress || user.emailAddress });
              if (M.id('Phone Number') && user?.phoneNumber) cells.push({ columnId: M.id('Phone Number'), value: user.phoneNumber });
              if (M.id('Departure Airport') && depAirport.trim() !== '->') cells.push({ columnId: M.id('Departure Airport'), value: depAirport });
              if (M.id('Departure Date') && depLeg?.departureDate) cells.push({ columnId: M.id('Departure Date'), value: depLeg.departureDate.slice(0, 10) });
              if (M.id('Return Date') && retLeg?.departureDate) cells.push({ columnId: M.id('Return Date'), value: retLeg.departureDate.slice(0, 10) });
              if (M.id('Amgine Itinerary ID')) cells.push({ columnId: M.id('Amgine Itinerary ID'), value: itinId });
              if (M.id('Amgine Status')) cells.push({ columnId: M.id('Amgine Status'), value: amgineStatus(body) });
              // ★ Amgine Status Updated timestamp — a brand-new row has no
              // "previous" status to compare against, so always stamp it.
              if (M.id('Amgine Status Updated')) cells.push({ columnId: M.id('Amgine Status Updated'), value: new Date().toISOString() });
              const link = amgineLink(body);
              if (link && M.id('Amgine Link')) cells.push({ columnId: M.id('Amgine Link'), value: link });
              if (M.id('Source')) cells.push({ columnId: M.id('Source'), value: 'White Label' });
              if (booked.bookedDetails && M.id('Booked Details')) cells.push({ columnId: M.id('Booked Details'), value: booked.bookedDetails.slice(0, 4000) });
              if (booked.bookedAmount && M.id('Booked Amount')) cells.push({ columnId: M.id('Booked Amount'), value: booked.bookedAmount.slice(0, 4000) });
              if (flight.airline && M.id('Airline')) cells.push({ columnId: M.id('Airline'), value: flight.airline });
              if (flight.flightNumbers && M.id('Flight Number(s)')) cells.push({ columnId: M.id('Flight Number(s)'), value: flight.flightNumbers });
              if (flight.flightDates && M.id('Flight Date(s)')) cells.push({ columnId: M.id('Flight Date(s)'), value: flight.flightDates });
              if (flight.flightTimes && M.id('Flight Time(s)')) cells.push({ columnId: M.id('Flight Time(s)'), value: flight.flightTimes });
              if (flight.bookingInfo && M.id('Amgine Booking Info')) cells.push({ columnId: M.id('Amgine Booking Info'), value: flight.bookingInfo.slice(0, 4000) });
              const wlPnr = flight.pnr || parsePnrFromNotes(wl?.itinerary?.agentNotes);
              if (wlPnr && M.id('PNR')) cells.push({ columnId: M.id('PNR'), value: wlPnr });
              if (cells.length) {
                const created = await api(`/sheets/${MASTER}/rows`, { method: 'POST', body: JSON.stringify([{ toBottom: true, cells }]) });
                const cj = await created.json().catch(() => ({}));
                return res.status(200).json({ ok: true, matched: false, whiteLabelIngested: true, itinId, newRowId: cj?.result?.[0]?.id });
              }
            }
          } catch (wlErr) {
            console.log('White-label GetRequest ingestion failed:', wlErr.message);
          }
        }
        console.log('Amgine webhook: no matching row', JSON.stringify({ extId, itinId, state: body.ItineraryState }));
        return res.status(200).json({ ok: true, matched: false, note: 'no matching traveller row' });
      }

      const status = amgineStatus(body);
      const link = amgineLink(body);
      const note = norm(body.Note);
      const pnr = norm(body.Pnr || body.PNR || body.RecordLocator);

      // ★ Booked Details / Booked Amount / Airline / Flight Number(s) /
      // Date(s) / Time(s) / PNR fallback (Vera, 2026-10-15/16 — "Consuming
      // Info Request"): the webhook's own body.Note is just a thin status
      // string ("Send By Email" etc.) — the real flight-segments + fare only
      // exist in Amgine's itinerary.agentNotes, reachable via the same
      // GetRequest endpoint the White Label ingestion path already uses (see
      // parseBookedFromNotes() / parseFlightDetailsFromNotes()). Fetched on
      // every state change — cheap, and whichever state actually has it
      // populated just works; no special-casing which ItineraryState to
      // fetch on. Never blocks the normal status/link/note/pnr write-back
      // below if this fails or finds nothing.
      let booked = {};
      let flight = {};
      const wsGuid = norm(body.WorkspaceGuid) || AMGINE_WORKSPACE_GUID;
      if (itinId && wsGuid) {
        try {
          let auth = await getAmgineToken('basic');
          if (!auth.ok) auth = await getAmgineToken('post');
          if (auth.ok) {
            const r = await fetch(`https://app.amgine.ai/publicapi/api/AgentApp/requests/${wsGuid}/${itinId}`, {
              headers: { Authorization: `Bearer ${auth.token}` },
            });
            const full = await r.json().catch(() => null);
            booked = parseBookedFromNotes(full?.itinerary?.agentNotes);
            flight = parseFlightDetailsFromNotes(full?.itinerary?.agentNotes);
            if (!flight.pnr) flight.pnr = parsePnrFromNotes(full?.itinerary?.agentNotes);
          }
        } catch (bErr) {
          console.log('Booked-details GetRequest failed:', bErr.message);
        }
      }

      const cells = [];
      if (M.id('Amgine Status')) cells.push({ columnId: M.id('Amgine Status'), value: status });
      // ★ Amgine Status Updated timestamp (Vera, 2026-10-16: "can you also
      // make a time stamp column next to amgine status and whenever status
      // changes that updates?") — only stamp it when the status actually
      // changed from what's already stored, so a duplicate/retried webhook
      // for the same state doesn't bump the timestamp for no reason.
      if (M.id('Amgine Status Updated') && status !== norm(M.val(row, 'Amgine Status'))) {
        cells.push({ columnId: M.id('Amgine Status Updated'), value: new Date().toISOString() });
      }
      if (M.id('Amgine Itinerary ID') && itinId && !norm(M.val(row, 'Amgine Itinerary ID'))) cells.push({ columnId: M.id('Amgine Itinerary ID'), value: itinId });
      if (link && M.id('Amgine Link')) cells.push({ columnId: M.id('Amgine Link'), value: link });
      if (note && M.id('Amgine Note')) cells.push({ columnId: M.id('Amgine Note'), value: note });
      // PNR: prefer whatever the webhook itself sent; fall back to the one
      // parsed out of agentNotes if the webhook body didn't include one
      // (confirmed on a real row: the webhook's own Pnr/PNR/RecordLocator
      // fields were blank even on a fully "Booked" itinerary).
      if ((pnr || flight.pnr) && M.id('PNR')) cells.push({ columnId: M.id('PNR'), value: pnr || flight.pnr });
      if (booked.bookedDetails && M.id('Booked Details')) cells.push({ columnId: M.id('Booked Details'), value: booked.bookedDetails.slice(0, 4000) });
      if (booked.bookedAmount && M.id('Booked Amount')) cells.push({ columnId: M.id('Booked Amount'), value: booked.bookedAmount.slice(0, 4000) });
      if (flight.airline && M.id('Airline')) cells.push({ columnId: M.id('Airline'), value: flight.airline });
      if (flight.flightNumbers && M.id('Flight Number(s)')) cells.push({ columnId: M.id('Flight Number(s)'), value: flight.flightNumbers });
      if (flight.flightDates && M.id('Flight Date(s)')) cells.push({ columnId: M.id('Flight Date(s)'), value: flight.flightDates });
      if (flight.flightTimes && M.id('Flight Time(s)')) cells.push({ columnId: M.id('Flight Time(s)'), value: flight.flightTimes });
      if (flight.bookingInfo && M.id('Amgine Booking Info')) cells.push({ columnId: M.id('Amgine Booking Info'), value: flight.bookingInfo.slice(0, 4000) });
      if (cells.length) await api(`/sheets/${MASTER}/rows`, { method: 'PUT', body: JSON.stringify([{ id: row.id, cells }]) });

      return res.status(200).json({ ok: true, matched: true, rowId: row.id, state: body.ItineraryState, status });
    } catch (err) {
      console.log('Amgine webhook error:', err.message);
      return res.status(200).json({ ok: false, error: err.message });
    }
  }

  // ── SMARTSHEET webhook: change event (us <- Smartsheet) ──────────────────
  // Smartsheet POSTs { scope:'sheet', events:[...] } when the master changes.
  // If a "Ready to Book" cell changed (or a row was added), run the scan now —
  // this is what replaces the ~7-min Power Automate poll. (#3)
  if (Array.isArray(body.events) && body.scope === 'sheet') {
    try {
      const master = await (await api(`/sheets/${MASTER}`)).json();
      const M = indexSheet(master);
      const readyCol = M.id('Ready to Book');
      const relevant = body.events.some(e =>
        (readyCol && e.columnId === readyCol) ||
        (e.objectType === 'row' && e.eventType === 'created')
      );
      if (!relevant) return res.status(200).json({ ok: true, scanned: false, note: 'no Ready-to-Book change' });
      const result = await bookRows({ api, rows: scanRows(master, M), M });
      return res.status(200).json({ ok: true, scanned: true, ...result });
    } catch (err) {
      console.log('Smartsheet webhook error:', err.message);
      return res.status(200).json({ ok: false, error: err.message });
    }
  }

  // ── PREVIEW (read-only): { __previewPayload: true, rowId } → build and
  // return the exact booking payload for that row WITHOUT sending anything
  // or touching its status. For showing the real JSON live (e.g. to Amgine
  // on a screenshare) without firing a real booking each time.
  // Also accepts { __previewPayload: true, groupId[, email | firstName+lastName] }
  // (2026-11-13, Vera: "did the snap code go to Amgine for MLTIMONJAN27ASEU")
  // → previews the first matching traveller in that group. Still read-only.
  if (isTrue(body.__previewPayload) && (body.rowId || body.groupId)) {
    try {
      const master = await (await api(`/sheets/${MASTER}`)).json();
      const M = indexSheet(master);
      let mrow;
      if (body.rowId) {
        mrow = (master.rows || []).find(x => String(x.id) === String(body.rowId));
      } else {
        const wantGroup = norm(body.groupId).toLowerCase();
        const wantEmail = norm(body.email).toLowerCase();
        const wantFirst = norm(body.firstName).toLowerCase();
        const wantLast = norm(body.lastName).toLowerCase();
        mrow = (master.rows || []).find(x => {
          if (norm(M.val(x, 'Group ID')).toLowerCase() !== wantGroup) return false;
          if (wantEmail) return norm(M.val(x, 'Email Address')).toLowerCase() === wantEmail;
          if (wantFirst || wantLast) return norm(M.val(x, 'First Name')).toLowerCase() === wantFirst && norm(M.val(x, 'Last Name')).toLowerCase() === wantLast;
          return true;
        });
      }
      if (!mrow) return res.status(404).json({ ok: false, error: 'row not found' });
      const groups = await (await api(`/sheets/${GROUPS}`)).json();
      const G = indexSheet(groups);
      const result = await sendOne({ api, amgToken: 'preview-only', mrow, M, groups, G, dryRun: true });
      return res.status(200).json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  // ── SEND half (us -> Amgine) ────────────────────────────────────────────
  // Modes:
  //   { scan: true }                              → book every eligible traveller
  //   { rowId }                                   → book that one row (ignores skips → manual retry)
  //   { email } / { firstName,lastName, groupId } → book a looked-up row (testing/manual)
  try {
    const master = await (await api(`/sheets/${MASTER}`)).json();
    const M = indexSheet(master);
    const allRows = master.rows || [];

    let rows = [];
    if (isTrue(body.scan)) {
      rows = scanRows(master, M);
    } else if (body.rowId) {
      const r = allRows.find(x => String(x.id) === String(body.rowId));
      if (r) rows = [r];
    } else if (body.email || (body.firstName && body.lastName)) {
      const wantEmail = norm(body.email).toLowerCase();
      const wantFirst = norm(body.firstName).toLowerCase();
      const wantLast = norm(body.lastName).toLowerCase();
      const wantGroup = norm(body.groupId).toLowerCase();
      const r = allRows.find(x => {
        if (wantGroup && norm(M.val(x, 'Group ID')).toLowerCase() !== wantGroup) return false;
        if (wantEmail) return norm(M.val(x, 'Email Address')).toLowerCase() === wantEmail;
        return norm(M.val(x, 'First Name')).toLowerCase() === wantFirst && norm(M.val(x, 'Last Name')).toLowerCase() === wantLast;
      });
      if (r) rows = [r];
    } else {
      return res.status(400).json({ error: 'Provide scan:true, rowId, email, or firstName+lastName' });
    }

    const result = await bookRows({ api, rows, M });
    return res.status(result.ok === false ? 502 : 200).json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
