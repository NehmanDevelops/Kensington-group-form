// Fully-automatic Amgine branch onboarding — no email to Amgine required.
// Runs the 3-step Postman "OnBoarding" chain against the live API:
//   1. CreateBranch      (clones config from a source SEB) -> new branch GUID
//   2. CreatePolicyRule  (attaches a policy)               -> policy GUID
//   3. CreatePolicyGroup (wraps the policy)                -> policy-group GUID
// then writes the Branch GUID + Policy(-group) GUID onto the group's row in
// LIVE GROUP MASTERSHEET so bookings can use it immediately.
//
// THREE ways in:
//   A. Direct POST  { groupId?, name, address..., pcc?, companyProfileId?, groupProfileId?, ... }
//                   (the branch-request form / manual / Postman path).
//   B. Smartsheet webhook challenge (header Smartsheet-Hook-Challenge) -> echo it.
//   C. Smartsheet webhook change event { scope:'sheet', events:[...] } -> the
//      instant a "Create Amgine Branch" checkbox is ticked on the group sheet,
//      Smartsheet calls us; we read that row's inputs (Group ID, PCC, Company
//      Profile ID, Group Profile ID, address/policy fields), run the chain, and
//      write the GUIDs + Sabre linkage back onto the same row. Register the hook
//      once against LIVE GROUP MASTERSHEET pointing at /api/create-branch.
//
// Env: AMGINE_* (same auth as booking) + optional AMGINE_SOURCE_SEB / AMGINE_TMC_ID /
// AMGINE_SOURCE_SE (default to the known Kensington onboarding IDs) + SMARTSHEET_API_TOKEN.

const GROUPS = '4820086761148292'; // LIVE GROUP MASTERSHEET
const SRC_SEB = Number(process.env.AMGINE_SOURCE_SEB || 1687);
const TMC_ID  = Number(process.env.AMGINE_TMC_ID || 116);
const SRC_SE  = Number(process.env.AMGINE_SOURCE_SE || 918);

// Titles (lower-cased) that flag a row for onboarding. First match wins.
const TRIGGER_TITLES = ['create amgine branch', 'onboard to amgine', 'create branch'];
const WHITE_LABEL_TRIGGER_TITLE = 'enable white label'; // existing checkbox column, §36.2

const CREATE_BRANCH_URL = 'https://app.amgine.ai/publicapi/api/ClientOnboard/bulkUploadServicedEntityBranch?returnSuccess=true';
const policyUrl      = (guid) => `https://app.amgine.ai/publicapi/api/servicedEntity/0/Policy?servicedEntityBranchGuid=${guid}`;
const policyGroupUrl = (guid) => `https://app.amgine.ai/publicapi/api/servicedentity/0/TravelerGroup?servicedEntityBranchGuid=${guid}`;

// ── PCC / Queue / Connector endpoints (Raymond, 2026-08-13) ─────────────────
const getPCCsUrl  = () => `https://app.amgine.ai/publicapi/api/tmc/${TMC_ID}/TmcPcc?tmcId=${TMC_ID}&isActive=true`;
const pccByIdUrl  = (id) => `https://app.amgine.ai/publicapi/api/tmc/${TMC_ID}/TmcPcc/${id}?tmcId=${TMC_ID}&id=${id}`;
const connectorsUrl = () => `https://app.amgine.ai/publicapi/api/AccountDetails/fromTmc/${TMC_ID}/0?tmcId=${TMC_ID}&branchId=0`;
const connectorUrl  = (id) => `https://app.amgine.ai/publicapi/api/AccountDetails/${id}`;
const branchUrl = (id) => `https://app.amgine.ai/publicapi/api/ServicedEntityBranch/${id}?id=${id}`;
// Kensington's Sabre address defaults (matches CreatePCCs shape Raymond sent).
const PCC_DEFAULTS = {
  addressLine1: '2 Queen St E', cityName: 'Toronto', stateCode: 'ON', countryCode: 'CA', postalCode: 'M5C 3G7',
  agencyName: 'Kensington Corporate', agencyProfile: '', customerAppId: 'SWS1:SBR-CtntSerLgUI:1f06045fcf',
  domain: 'DEFAULT', itins: '200ITINS', provider: 'Sabre', gdsCode: 'Default', maxResults: 100, maxSessions: 50,
  maxProperties: 500, maxSearchRadius: 10, radiusMultiplier: 10,
  providerLoggingToElasticSearch: true, providerLoggingToFile: true, providerLoggingToFilePath: '/app/log-path',
};

async function getPCCs(amg) {
  const r = await amg(getPCCsUrl(), null, 'GET');
  return { ok: r.ok, list: await r.json().catch(() => []) };
}

// Creates a missing PCC (no queues attached — real Sabre queue numbers need to
// be set up manually by Amgine/GDS admin before SavePCCsInfoQueue can add
// them; we never invent queue numbers).
async function createPCC(amg, pcc, currency) {
  const body = { ...PCC_DEFAULTS, pcc, name: `${pcc}-Kensington-${currency}`, currency, isEnabled: false, tmcPccQueues: [] };
  const r = await amg(getPCCsUrl(), body, 'POST');
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, data: j };
}

async function getPCCQueueInfo(amg, id) {
  const r = await amg(pccByIdUrl(id), null, 'GET');
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, data: j };
}

// Adds queues to an existing PCC by re-sending the full record with an
// updated tmcPccQueues array (SavePCCsInfoQueue is a full-record PUT, not a
// partial patch — confirmed from Raymond's Postman example).
async function savePCCQueues(amg, pccRecord, queues) {
  const body = { ...pccRecord, tmcPccQueues: queues };
  const r = await amg(pccByIdUrl(pccRecord.id), body, 'PUT');
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, data: j };
}

async function getConnectors(amg) {
  const r = await amg(connectorsUrl(), null, 'GET');
  return { ok: r.ok, list: await r.json().catch(() => []) };
}

// Re-applies the correct Success/Fail queue ids to an already-created branch
// (2026-08-19): CreateBranch's own payload fields for these are silently
// ignored — every new branch inherits the generic template's queue (VQ9G's)
// regardless of what's sent at creation. Confirmed by reading the branch back
// right after creation: it showed VQ9G's queue ids even though we'd sent
// SY90's. A GET + full-record PUT to ServicedEntityBranch afterward is the
// only way that actually sticks. Required step for every branch now, not
// just a manual-override nicety.
async function fixBranchQueues(amg, branchId, successQueueId, failQueueId) {
  const getRes = await amg(branchUrl(branchId), null, 'GET');
  const branch = await getRes.json().catch(() => null);
  if (!getRes.ok || !branch) return { ok: false, error: 'could not read branch back' };
  const body = { ...branch, travelerPnrSuccessQueueId: successQueueId, travelerPnrFailQueueId: failQueueId };
  const putRes = await amg(branchUrl(branchId), body, 'PUT');
  const j = await putRes.json().catch(() => ({}));
  return { ok: putRes.ok, data: j };
}

// Resolve a branch's numeric internal id from its GUID (2026-09-18) — needed
// because branchUrl()/GET-PUT only accepts the numeric id, but Smartsheet only
// ever stores the GUID. GET /ServicedEntityBranch?tmcId=X is paginated (20/page,
// confirmed 7 pages ≈140 branches); walks pages until found or exhausted.
const listBranchesUrl = (page) => `https://app.amgine.ai/publicapi/api/ServicedEntityBranch?tmcId=${TMC_ID}&page=${page}`;
async function resolveBranchIdByGuid(amg, guid) {
  const wanted = norm(guid).toLowerCase();
  let page = 1, totalPageCount = 1;
  do {
    const r = await amg(listBranchesUrl(page), null, 'GET');
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return null;
    const hit = (j.items || []).find(it => norm(it.guid).toLowerCase() === wanted);
    if (hit) return hit.id;
    totalPageCount = (j.paging || {}).totalPageCount || 1;
    page++;
  } while (page <= totalPageCount);
  return null;
}

// Toggle "Enable White Label" on a branch (2026-09-18, per Raymond call
// 2026-09-17). Same GET-full-record-then-PUT pattern as fixBranchQueues —
// Amgine's branch endpoint takes the WHOLE record, not a partial patch.
async function setEnableWhiteLabel(amg, branchId, enabled) {
  const getRes = await amg(branchUrl(branchId), null, 'GET');
  const branch = await getRes.json().catch(() => null);
  if (!getRes.ok || !branch) return { ok: false, error: 'could not read branch back' };
  const body = { ...branch, enableWhiteLabel: enabled };
  const putRes = await amg(branchUrl(branchId), body, 'PUT');
  const j = await putRes.json().catch(() => ({}));
  return { ok: putRes.ok, whiteLabelTravelFormUrl: branch.whiteLabelTravelFormUrl, data: j };
}

// Appends a numeric branch id to a connector's branchIds and saves it back.
async function associateConnector(amg, connector, branchId) {
  if (connector.branchIds.includes(branchId)) return { ok: true, alreadyAssociated: true };
  const body = { ...connector, branchIds: [...connector.branchIds, branchId] };
  const r = await amg(connectorUrl(connector.accountDetailsId), body, 'PUT');
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, data: j };
}

// Removes a numeric branch id from a connector's branchIds and saves it back
// (2026-08-13: new branches auto-associate with a default connector — e.g.
// USA — at creation time regardless of the group's actual country, despite
// Raymond saying the generic template shouldn't associate with any email.
// We strip that default membership before associating the correct one, so
// the end result is right regardless of what Amgine's default turns out to be).
async function disassociateConnector(amg, connector, branchId) {
  if (!connector.branchIds.includes(branchId)) return { ok: true, alreadyAbsent: true };
  const body = { ...connector, branchIds: connector.branchIds.filter((id) => id !== branchId) };
  const r = await amg(connectorUrl(connector.accountDetailsId), body, 'PUT');
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, data: j };
}

const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s == null ? '' : s).trim();
const splitList = (v) => norm(v) ? norm(v).split(',').map(x => x.trim()).filter(Boolean) : [''];

// Smartsheet's API intermittently throws transient errorCode 4003 ("Access
// Denied") on otherwise-valid, correctly-authorized requests (confirmed
// 2026-08-26 pipeline test — same token/sheet succeeds on retry seconds
// later). Without a retry, a single blip during branch-onboarding write-back
// silently loses the Branch GUID: the row is left looking un-onboarded, stays
// "eligible" forever, and the next trigger re-runs onboarding and creates a
// SECOND branch. `ssRetry` retries transient failures with backoff before
// giving up; callers still get a clean thrown error after exhausting retries.
async function ssRetry(url, opts = {}, tries = 4, baseDelayMs = 1500) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const r = await fetch(url, opts);
      const j = await r.json().catch(() => null);
      if (r.ok && j && j.errorCode == null) return j;
      lastErr = new Error(`Smartsheet ${r.status}: ${j?.message || 'bad response'}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < tries) await sleep(baseDelayMs * attempt);
  }
  throw lastErr;
}

// Recursively hunt for the first value of `key` anywhere in a response.
function deepFind(obj, key) {
  if (obj == null || typeof obj !== 'object') return undefined;
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === key.toLowerCase() && obj[k]) return obj[k];
  }
  for (const k of Object.keys(obj)) {
    const found = deepFind(obj[k], key);
    if (found) return found;
  }
  return undefined;
}

// 2026-09-21: Amgine deprecated the old user-based-credential login (grant_type
// password + username/password) in favor of a client-key-only flow
// (grant_type=client_credentials, just client_id+client_secret+scope, no user
// account at all — confirmed by Derek Hurren-Kelly). See §37, AMGINE_HANDOFF.md.
async function getToken() {
  const cid = process.env.AMGINE_CLIENT_ID, secret = process.env.AMGINE_CLIENT_SECRET;
  const fields = {
    grant_type: process.env.AMGINE_GRANT_TYPE, scope: process.env.AMGINE_SCOPE,
  };
  const attempt = async (basic) => {
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    let body = { ...fields };
    if (basic) headers['Authorization'] = 'Basic ' + Buffer.from(`${cid}:${secret}`).toString('base64');
    else body = { client_id: cid, client_secret: secret, ...fields };
    const r = await fetch(process.env.AMGINE_TOKEN_URL, { method: 'POST', headers, body: new URLSearchParams(body).toString() });
    const j = await r.json().catch(() => ({}));
    return j.access_token;
  };
  return (await attempt(true)) || (await attempt(false));
}

// ── The 3-step onboarding chain ─────────────────────────────────────────────
// `inp` is a normalized input object (same shape whether it came from a POST
// body or a group-sheet row). Returns { ok:true, finalName, branchGuid,
// policyGuid, policyGroupGuid, policyLink } or { ok:false, step, status, error, raw }.
async function onboard(amg, inp) {
  // Manager's call (2026-07-07): the branch NAME is the Group ID itself (unique,
  // satisfies Amgine's unique-name requirement). Fall back to client name + ts.
  const groupIdIn = norm(inp.groupId);
  const uniqueName = groupIdIn ? groupIdIn : `${norm(inp.name) || 'Kensington'} ${Date.now()}`;

  const branchBody = [{
    name: uniqueName,
    sourceSEBIDForContentConfig: SRC_SEB,
    sourceSEBIDForNotificationRules: SRC_SEB,
    sourceSEBIDForGuestSetting: SRC_SEB,
    sourceSEBIDForCustomField: SRC_SEB,
    tmcId: TMC_ID,
    addressLine1: norm(inp.addressLine1) || PCC_DEFAULTS.addressLine1,
    postalCode: norm(inp.postalCode) || PCC_DEFAULTS.postalCode,
    provinceState: norm(inp.provinceState) || PCC_DEFAULTS.stateCode,
    servicedEntityId: SRC_SE,
    city: norm(inp.city) || PCC_DEFAULTS.cityName,
    country: norm(inp.country) || PCC_DEFAULTS.countryCode,
    emailDomainSync: splitList(inp.emailDomains),
    hotelFilterKeywords: splitList(inp.hotelKeywords),
    preferredCarVendors: splitList(inp.carVendors),
    preferredCars: [''],
    preferredAirlines: splitList(inp.preferredAirlines),
    excludeAirlines: norm(inp.excludeAirlines) ? splitList(inp.excludeAirlines) : ['NK', 'F9', 'SY'],
    preferredFlightFareBasisCode: [''],
    preferredAirports: splitList(inp.preferredAirports),
  }];

  // Sabre/GDS linkage (per Amgine: provided at branch creation).
  // The branch-level *PccId fields are INTEGER internal Amgine ids (a raw Sabre
  // PCC like "AB1C" is rejected with "Could not convert string to integer").
  // Only set them when a numeric internal id was provided; a raw PCC code is
  // still written to the group row below, where it drives the per-booking
  // BookingProfile (which is what actually pulls the Sabre profiles).
  const pccIn = norm(inp.pcc);
  const profilePccIn = norm(inp.profilePcc) || pccIn; // falls back to booking PCC when Profile PCC is blank
  // Raymond's PCC-code -> internal numeric id table (2026-08-05), for
  // Kensington's 8 onboarded PCCs. Lets every branch resolve its numeric ids
  // straight from the PCC code already on the group row — no manual numeric
  // entry needed for the common case.
  const KNOWN_PCC_IDS = { VQ9G: 492, SY90: 501, B3SG: 502, '1OEG': 503, W1AL: 504, VB6L: 505, I5BA: 506, B14G: 507 };
  const resolveId = (code) => KNOWN_PCC_IDS[code.toUpperCase()] != null ? String(KNOWN_PCC_IDS[code.toUpperCase()])
    : (/^\d+$/.test(code) ? code : '');

  // ── Live PCC validate/create + queue wiring (Raymond, 2026-08-13) ─────────
  // GetPCCs: confirm the group row's PCC(s) actually exist on Amgine's side —
  // catches a 9th client PCC we don't have in KNOWN_PCC_IDS yet. CreatePCCs:
  // create it if missing (queues left empty — real Sabre queue numbers need
  // Amgine/GDS admin setup first; we never invent them).
  const onboardNotes = [];
  const pccsResult = await getPCCs(amg);
  const pccList = pccsResult.ok && Array.isArray(pccsResult.list) ? pccsResult.list : [];
  // VQ9G has TWO entries sharing the same identifier — id 491 (isAuthenticator:
  // true, auth-only) and id 492 (the real booking PCC). Prefer the non-
  // authenticator match; only fall back to an auth-only one if that's all
  // there is (2026-08-13 bug: picking whichever came first silently grabbed
  // the auth-only PCC, which has no booking queues).
  const findPcc = (code) => {
    const matches = pccList.filter((p) => norm(p.identifier).toUpperCase() === code.toUpperCase());
    return matches.find((p) => !p.isAuthenticator) || matches[0];
  };
  const bookingCurrency = norm(inp.emailCountry).toLowerCase() === 'cad' ? 'CAD' : 'USD';
  async function resolvePccId(code) {
    if (!code) return '';
    const found = findPcc(code);
    if (found) return String(found.id);
    const known = resolveId(code); // GetPCCs call itself failed — fall back to the static table
    if (known) return known;
    const created = await createPCC(amg, code, bookingCurrency);
    const newId = deepFind(created.data, 'id');
    if (newId) { onboardNotes.push(`Created new PCC ${code} (id ${newId}) — no queues yet, needs manual Sabre queue setup.`); return String(newId); }
    onboardNotes.push(`Could not resolve or create PCC ${code}.`);
    return '';
  }
  const bookingFallback = await resolvePccId(pccIn);
  const profileFallback = profilePccIn === pccIn ? bookingFallback : await resolvePccId(profilePccIn);

  // Wire the booking PCC's Success/Fail queue ids onto the branch itself —
  // this (not a separate call) is what actually routes a booking's TAW line
  // to the right queue. A manual override on the group row (numeric queue id)
  // wins — for cases like duplicate-named queues where auto-matching by name
  // could grab the wrong one. Otherwise falls back to matching queues named
  // exactly "Success"/"Fail". Leaves OutOfPolicy fields alone (ambiguous
  // naming in the examples we've seen; confirm with Raymond before wiring).
  const successOverride = norm(inp.successQueueIdOverride);
  const failOverride = norm(inp.failQueueIdOverride);
  const resolvedQueueIds = {};
  if (bookingFallback) {
    const q = await getPCCQueueInfo(amg, bookingFallback);
    const queues = (q.ok && Array.isArray(q.data?.tmcPccQueues)) ? q.data.tmcPccQueues : [];
    const byName = (n) => queues.find((x) => norm(x.name).toLowerCase() === n);
    const success = successOverride && /^\d+$/.test(successOverride) ? { id: Number(successOverride) } : byName('success');
    const fail = failOverride && /^\d+$/.test(failOverride) ? { id: Number(failOverride) } : byName('fail');
    if (success) { branchBody[0].travelerPnrSuccessQueueId = success.id; resolvedQueueIds.successQueueIdOverride = success.id; }
    if (fail) { branchBody[0].travelerPnrFailQueueId = fail.id; resolvedQueueIds.failQueueIdOverride = fail.id; }
    if (!successOverride && !failOverride) {
      if (!queues.length) onboardNotes.push(`PCC ${pccIn} (id ${bookingFallback}) has no queues configured on Amgine's side yet.`);
      else if (!success || !fail) onboardNotes.push(`PCC ${pccIn} (id ${bookingFallback}) is missing a Success or Fail queue.`);
    }
  }
  // Per-function numeric PCC ids (Raymond, 2026-08-05): each Amgine function
  // can point at a DIFFERENT numeric PCC id. A per-field value on the group
  // row wins; otherwise PROFILE fields (where the traveler's GDS profile
  // actually lives) fall back to Profile PCC, and everything else (search/
  // booking/ticketing — where the trip is actually shopped/booked) falls
  // back to the booking PCC. Confirmed against Raymond's own example: he used
  // 506 (I5BA) for the profile fields and 501 (SY90) for the rest — mixing
  // them up is exactly what was pointing traveler-profile lookups at the
  // wrong PCC (2026-08-15 bug: all 10 fields wrongly fell back to booking PCC).
  // resolvedPccIds gets written back onto the group row below (buildWriteCells)
  // so the *PccId columns show the actual number sent, not just a blank slot —
  // no more guessing whether the lookup resolved without asking Amgine.
  const resolvedPccIds = {};
  const PROFILE_FIELDS = ['profilePccId', 'travelerProfilePccId', 'travelerProfileReadPccId'];
  const BOOKING_FIELDS = ['flightBookingPccId', 'hotelBookingPccId', 'carBookingPccId', 'ticketingPccId', 'flightSearchPccId', 'hotelSearchPccId', 'carSearchPccId'];
  for (const f of PROFILE_FIELDS) {
    const v = norm(inp[f]) || profileFallback;
    if (v && /^\d+$/.test(v)) { branchBody[0][f.charAt(0).toUpperCase() + f.slice(1)] = Number(v); resolvedPccIds[f] = Number(v); }
  }
  for (const f of BOOKING_FIELDS) {
    const v = norm(inp[f]) || bookingFallback;
    if (v && /^\d+$/.test(v)) { branchBody[0][f.charAt(0).toUpperCase() + f.slice(1)] = Number(v); resolvedPccIds[f] = Number(v); }
  }
  // Two account-level Sabre profiles (Vera 2026-07-08): the COMPANY profile ID and
  // the GROUP profile ID. sabreProfileId kept as a back-compat alias for the group
  // one. The branch-level gdsProfileIDNumber gets the company profile (falls back
  // to group). Individual traveller profiles are pulled by email.
  const companyIn = norm(inp.companyProfileId);
  const groupProfIn = norm(inp.groupProfileId) || norm(inp.sabreProfileId);
  if (companyIn || groupProfIn) branchBody[0].gdsProfileIDNumber = companyIn || groupProfIn;

  // 1) CreateBranch — try the clean name first. Amgine returns a zero-GUID when
  // it rejects the branch (bad Province/State or Country code, OR a duplicate
  // name). If the clean name collides, retry once with a unique suffix so
  // re-onboarding the same client never hard-fails.
  let finalName = uniqueName, branchGuid, branchJson, branchStatus;
  for (let attempt = 1; attempt <= 2; attempt++) {
    branchBody[0].name = finalName;
    const branchRes = await amg(CREATE_BRANCH_URL, branchBody);
    branchStatus = branchRes.status;
    branchJson = await branchRes.json().catch(() => ({}));
    branchGuid = deepFind(branchJson, 'guid');
    if (branchRes.ok && branchGuid && branchGuid !== ZERO_GUID) break;
    finalName = `${uniqueName} ${Date.now()}`;
    branchGuid = null;
  }
  if (!branchGuid) {
    return { ok: false, step: 'CreateBranch', status: branchStatus, branchGuid,
      error: 'Branch was not created by Amgine. Most likely the Province/State or Country isn\'t a 2-letter code (e.g. ON, NY, CA, US).',
      raw: branchJson };
  }
  // Numeric branch id (separate from the GUID) — needed for SetConnector's
  // branchIds array, which is numeric, not GUID-based.
  const branchId = deepFind(branchJson, 'id');

  // CreateBranch's own travelerPnrSuccessQueueId/FailQueueId fields are
  // silently ignored (2026-08-19 finding) — re-apply them now that the
  // branch actually exists, via GET + full-record PUT. Required, not optional.
  if (branchId && resolvedQueueIds.successQueueIdOverride && resolvedQueueIds.failQueueIdOverride) {
    const fix = await fixBranchQueues(amg, branchId, resolvedQueueIds.successQueueIdOverride, resolvedQueueIds.failQueueIdOverride);
    if (!fix.ok) onboardNotes.push(`Branch created, but re-applying the correct queue ids afterward failed — queue may still be wrong.`);
  }

  // 2) CreatePolicyRule (default: economy in-policy — refine once client rules are set)
  const policyBody = {
    policyName: finalName,
    policyElements: [{
      policyInputs: [{
        equalToNumeric: [2], equalToString: [], notEqualToNumeric: [], notEqualToString: [],
        equalToBool: [], notEqualToBool: [], attribute: 'FlightCabinClass', serviceType: 'FlightLeg',
      }],
      travelServiceType: 'FlightLeg', inPolicy: true,
    }],
  };
  // A brand-new branch can take several seconds to be ready for the policy call,
  // so retry with a generous window (function maxDuration is 60s).
  let policyGuid, polJson, polStatus;
  for (let attempt = 1; attempt <= 10; attempt++) {
    await sleep(attempt === 1 ? 2000 : 3000);
    const polRes = await amg(policyUrl(branchGuid), policyBody);
    polStatus = polRes.status;
    polJson = await polRes.json().catch(() => ({}));
    policyGuid = deepFind(polJson, 'policyGuid') || deepFind(polJson, 'guid');
    if (polRes.ok && policyGuid) break;
  }
  if (!policyGuid) {
    return { ok: false, step: 'CreatePolicyRule', status: polStatus, error: 'no policy guid', branchGuid, raw: polJson };
  }

  // 3) CreatePolicyGroup (retry likewise)
  const groupBody = { groupName: finalName, description: norm(inp.name) || finalName, policyGuid };
  let policyGroupGuid, pgJson, pgStatus, pgOk = false;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const pgRes = await amg(policyGroupUrl(branchGuid), groupBody);
    pgStatus = pgRes.status; pgOk = pgRes.ok;
    pgJson = await pgRes.json().catch(() => ({}));
    // The response's `groupGuid` is THE policy-group guid — it's what both the
    // booking payload's AmginePolicyGuid and the Policy Tool URL expect
    // (Raymond, 2026-07-09). NO FALLBACK on purpose: silently substituting the
    // policy-RULE guid is exactly the bug that broke Vera's test bookings — if
    // `groupGuid` is missing we fail loudly instead of storing a wrong value.
    policyGroupGuid = deepFind(pgJson, 'groupGuid');
    if (pgRes.ok && policyGroupGuid) break;
    await sleep(2500);
  }
  if (!pgOk || !policyGroupGuid) {
    return { ok: false, step: 'CreatePolicyGroup', status: pgStatus, branchGuid, policyGuid,
      error: pgOk ? 'response had no groupGuid — refusing to store a wrong value (contact Amgine)' : 'failed', raw: pgJson };
  }

  const policyLink = `https://app.amgine.ai/tmc-management/policy?policygroupguid=${policyGroupGuid}`;

  // 4) SetConnector — associate the branch with the correct sending email
  // (Raymond, 2026-08-13): every new branch clones the generic template's
  // connector (128, noreply@amgine.ai) by default. Explicitly re-associate it
  // with Kensington's real Canada/US connector based on the group's Email
  // Country, so notifications stop coming from Amgine's own address.
  if (branchId) {
    const emailCountry = norm(inp.emailCountry).toLowerCase() === 'cad' ? 'cad' : 'us';
    const conn = await getConnectors(amg);
    const list = conn.ok && Array.isArray(conn.list) ? conn.list : [];
    const wanted = emailCountry === 'cad' ? 'canada@kensingtoncorporate.com' : 'usa@kensingtoncorporate.com';
    const connector = list.find((c) => norm(c.description).toLowerCase().replace(/\s+/g, '') === wanted);
    // Strip the branch out of every OTHER email connector it landed in by
    // default (128/noreply, and whichever of Canada/USA isn't the right one)
    // before associating the correct one — the webhook connector (143) is
    // left alone, every branch needs that one regardless of country.
    for (const c of list) {
      if (c.notificationChannel !== 'Email' || c === connector) continue;
      if (c.branchIds.includes(branchId)) {
        const d = await disassociateConnector(amg, c, branchId);
        if (!d.ok) onboardNotes.push(`Failed to disassociate branch from ${norm(c.description)}.`);
      }
    }
    if (connector) {
      const assoc = await associateConnector(amg, connector, branchId);
      if (!assoc.ok) onboardNotes.push(`Failed to associate branch with ${wanted} connector.`);
    } else {
      onboardNotes.push(`Could not find the ${wanted} connector in GetConnectors — email not associated.`);
    }
  }

  // 5) Turn White Label ON automatically (2026-11-26, Vera): the travel-form link only works for a branch whose
  // "Enable White Label" is on, and nobody remembered to tick it, so links went out dead. Every new branch now
  // gets it at creation. A failure here never fails onboarding: it is noted and the checkbox/daily check cover it.
  let whiteLabelEnabled = false;
  if (branchId) {
    try {
      const wl = await setEnableWhiteLabel(amg, branchId, true);
      whiteLabelEnabled = !!wl.ok;
      if (!wl.ok) onboardNotes.push('Branch created, but turning on White Label failed: tick "Enable White Label" on the row to retry (the daily link check also retries).');
    } catch (err) {
      onboardNotes.push(`Branch created, but turning on White Label threw: ${err.message}`);
    }
  }

  // White-label travel-form URL (Raymond, 2026-09-17): deterministic from the
  // branch's own GUID — https://app.amgine.ai/travel-form/{branchGuid} — no
  // extra API call needed. Confirmed live on two separate branches. NOTE: the
  // URL exists/resolves regardless of whether "Enable White Label" has been
  // flipped on for that branch in Amgine's TMT — until it is, this link won't
  // actually work for a traveler. Writing it now saves a manual step once a
  // branch does get enabled; it is NOT itself proof white-labeling is live.
  const whiteLabelUrl = `https://app.amgine.ai/travel-form/${branchGuid}`;

  return { ok: true, finalName, branchGuid, branchId, policyGuid, policyGroupGuid, policyLink, whiteLabelUrl, whiteLabelEnabled,
    resolvedPccIds, resolvedQueueIds, ...(onboardNotes.length ? { notes: onboardNotes } : {}) };
}

// Build the group-row cells to write after onboarding. `colId(title)` returns a
// column id or undefined. Columns that don't exist are reported in `missing`
// (never a hard failure — a missing column costs that one field, not the row).
function buildWriteCells(colId, inp, r) {
  const cells = [];
  const missing = [];
  if (r.ok) {
    if (colId('amgine branch guid')) cells.push({ columnId: colId('amgine branch guid'), value: r.branchGuid });
    if (colId('amgine policy guid')) cells.push({ columnId: colId('amgine policy guid'), value: r.policyGroupGuid });
    if (colId('amgine policy link')) cells.push({ columnId: colId('amgine policy link'), value: r.policyLink });
    if (colId('amgine onboarded')) cells.push({ columnId: colId('amgine onboarded'), value: true });
    if (colId('white label url')) cells.push({ columnId: colId('white label url'), value: r.whiteLabelUrl });
    else missing.push('White Label URL');
    // Written in the same PUT as the status so the white-label checkbox pass (ticked + status empty) never re-runs it.
    if (r.whiteLabelEnabled) {
      if (colId('white label status')) cells.push({ columnId: colId('white label status'), value: `✓ White Label Enabled (automatic) — ${r.whiteLabelUrl}` });
      if (colId('enable white label')) cells.push({ columnId: colId('enable white label'), value: true });
    }
    // Sabre linkage: PCC + COMPANY profile ID + GROUP profile ID drive the
    // per-booking Corporate BookingProfiles in amgine.js. PCC + a profile = opt
    // the group into profiled travellers, so tick that flag too.
    const pccIn = norm(inp.pcc), companyIn = norm(inp.companyProfileId);
    const groupProfIn = norm(inp.groupProfileId) || norm(inp.sabreProfileId);
    if (pccIn) { if (colId('pcc')) cells.push({ columnId: colId('pcc'), value: pccIn }); else missing.push('PCC'); }
    if (companyIn) { if (colId('company profile id')) cells.push({ columnId: colId('company profile id'), value: companyIn }); else missing.push('Company Profile ID'); }
    if (groupProfIn) {
      const gp = colId('group profile id') || colId('sabre profile id');
      if (gp) cells.push({ columnId: gp, value: groupProfIn }); else missing.push('Group Profile ID');
    }
    if (pccIn && (companyIn || groupProfIn) && colId('profiled travellers')) cells.push({ columnId: colId('profiled travellers'), value: true });
    // Write back the resolved numeric ids so the *PccId columns show proof of
    // what was actually sent (not just a blank override slot) — no more
    // guessing whether the PCC-code lookup resolved without asking Amgine.
    for (const [f, v] of Object.entries(r.resolvedPccIds || {})) {
      if (colId(f)) cells.push({ columnId: colId(f), value: v });
    }
    // Same visibility write-back for the queue ids actually used (whether from
    // an override or auto-matched by name) — titles have spaces, unlike the
    // *PccId columns, so mapped explicitly rather than by direct colId(field).
    const queueCols = { successQueueIdOverride: 'success queue id override', failQueueIdOverride: 'fail queue id override' };
    for (const [f, title] of Object.entries(queueCols)) {
      const v = (r.resolvedQueueIds || {})[f];
      if (v != null && colId(title)) cells.push({ columnId: colId(title), value: v });
    }
  }
  // A human-readable outcome, if the sheet has a status column.
  const statusCol = colId('amgine onboard status');
  if (statusCol) {
    const msg = r.ok ? '✓ Onboarded' : `✗ ${r.step}: ${r.error}`;
    cells.push({ columnId: statusCol, value: msg.slice(0, 4000) });
  }
  return { cells, missing };
}

// ── Smartsheet webhook: a "Create Amgine Branch" checkbox was ticked ─────────
async function handleGroupWebhook(events, res) {
  const TOKEN = process.env.SMARTSHEET_API_TOKEN;
  if (!TOKEN) return res.status(200).json({ ok: false, error: 'no Smartsheet token' });
  const ss = (path, opts = {}) => fetch(`https://api.smartsheet.com/2.0${path}`, {
    ...opts, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...opts.headers },
  });

  const sheet = await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const idByTitle = {};
  for (const c of sheet.columns) idByTitle[c.title.trim().toLowerCase()] = c.id;
  const colId = (t) => idByTitle[t.trim().toLowerCase()];
  const val = (row, t) => {
    const c = (row.cells || []).find(x => x.columnId === colId(t));
    return c ? (c.value ?? c.displayValue ?? '') : '';
  };

  const triggerCol = TRIGGER_TITLES.map(colId).find(Boolean);
  const whiteLabelTriggerCol = colId(WHITE_LABEL_TRIGGER_TITLE);
  if (!triggerCol && !whiteLabelTriggerCol) return res.status(200).json({ ok: true, processed: 0, note: 'no trigger column on the group sheet' });

  // Only do work when a watched trigger column changed or a row was created —
  // mirrors amgine.js. Any other edit just returns fast.
  const relevant = events.some(e =>
    e.columnId === triggerCol || e.columnId === whiteLabelTriggerCol
    || (e.objectType === 'row' && e.eventType === 'created'));
  if (!relevant) return res.status(200).json({ ok: true, processed: 0, note: 'no trigger change' });

  // Eligible = trigger ticked AND not already onboarded (Branch GUID empty).
  // The Branch-GUID guard is the idempotency lock: a duplicate/re-fired webhook,
  // or leaving the box checked, never creates a second branch.
  const isCheckedCol = (row, col) => {
    const c = (row.cells || []).find(x => x.columnId === col);
    return !!(c && (c.value === true || c.value === 'true'));
  };
  const eligible = triggerCol ? (sheet.rows || []).filter(r => isCheckedCol(r, triggerCol) && !norm(val(r, 'amgine branch guid'))) : [];

  const token = await getToken();
  if (!token) return res.status(200).json({ ok: false, error: 'Amgine token failed' });
  const amg = (url, payload, method = 'POST') => fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(payload) }),
  });

  // Process sequentially. Each chain can take ~40s, so in practice this is one
  // row per tick; if several are queued at once the later ones may run in a
  // follow-up invocation (they stay eligible until their Branch GUID is set).
  const results = [];
  for (const row of eligible) {
    const inp = {
      groupId: norm(val(row, 'group id')),
      name: norm(val(row, 'client name')) || norm(val(row, 'client')) || norm(val(row, 'group name'))
        || norm(val(row, 'account name')) || norm(val(row, 'group id')),
      pcc: norm(val(row, 'pcc')),
      profilePcc: norm(val(row, 'profile pcc')),
      companyProfileId: norm(val(row, 'company profile id')),
      groupProfileId: norm(val(row, 'group profile id')) || norm(val(row, 'sabre profile id')),
      preferredAirlines: norm(val(row, 'preferred airlines')),
      excludeAirlines: norm(val(row, 'exclude airlines')),
      preferredAirports: norm(val(row, 'preferred airports')),
      addressLine1: norm(val(row, 'address line 1')) || norm(val(row, 'address')),
      city: norm(val(row, 'city')),
      provinceState: norm(val(row, 'province/state')) || norm(val(row, 'province')) || norm(val(row, 'state')),
      postalCode: norm(val(row, 'postal code')) || norm(val(row, 'zip')),
      country: norm(val(row, 'country')),
      flightBookingPccId: norm(val(row, 'flightbookingpccid')),
      hotelBookingPccId: norm(val(row, 'hotelbookingpccid')),
      carBookingPccId: norm(val(row, 'carbookingpccid')),
      ticketingPccId: norm(val(row, 'ticketingpccid')),
      profilePccId: norm(val(row, 'profilepccid')),
      flightSearchPccId: norm(val(row, 'flightsearchpccid')),
      hotelSearchPccId: norm(val(row, 'hotelsearchpccid')),
      carSearchPccId: norm(val(row, 'carsearchpccid')),
      travelerProfilePccId: norm(val(row, 'travelerprofilepccid')),
      travelerProfileReadPccId: norm(val(row, 'travelerprofilereadpccid')),
      emailCountry: norm(val(row, 'email country')),
      successQueueIdOverride: norm(val(row, 'success queue id override')),
      failQueueIdOverride: norm(val(row, 'fail queue id override')),
    };

    let r;
    try {
      r = await onboard(amg, inp);
    } catch (err) {
      r = { ok: false, step: 'exception', error: err.message };
    }

    // Write-back is the critical step when onboard() succeeded: losing it here
    // leaves the Branch GUID blank, so this row stays "eligible" and the next
    // trigger re-onboards it, creating a duplicate branch in Amgine. Retry hard,
    // and if it still fails, fall back to a minimal write (just the GUID + a
    // loud status note) so the row is never left silently un-onboarded.
    const { cells, missing } = buildWriteCells(colId, inp, r);
    let writeBackFailed = false;
    if (cells.length) {
      try {
        await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}/rows`, {
          method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify([{ id: row.id, cells }]),
        });
      } catch (err) {
        writeBackFailed = true;
        console.error(`Write-back FAILED for row ${row.id} (group ${inp.groupId}) after retries — branchGuid ${r.branchGuid || '(none)'} may be orphaned:`, err.message);
        if (r.ok && r.branchGuid && colId('amgine branch guid') && colId('amgine onboard status')) {
          try {
            await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}/rows`, {
              method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
              body: JSON.stringify([{ id: row.id, cells: [
                { columnId: colId('amgine branch guid'), value: r.branchGuid },
                { columnId: colId('amgine onboard status'), value: `⚠ Branch created (${r.branchGuid}) but full write-back failed after retries — check other PCC/queue/connector fields manually.` },
              ] }]),
            }, 3, 2000);
          } catch (err2) {
            console.error(`Minimal fallback write-back ALSO failed for row ${row.id} — branchGuid ${r.branchGuid} is orphaned, needs manual fix:`, err2.message);
          }
        }
      }
    }
    results.push({ rowId: row.id, groupId: inp.groupId, ok: r.ok, branchGuid: r.branchGuid || null,
      policyGroupGuid: r.policyGroupGuid || null, ...(r.ok ? {} : { step: r.step, error: r.error }),
      ...(writeBackFailed ? { writeBackFailed: true } : {}),
      ...(missing.length ? { missingColumns: missing } : {}), ...(r.notes ? { notes: r.notes } : {}) });
  }

  // ── White Label enable pass (2026-09-18, §36) ────────────────────────────
  // Eligible = "Enable White Label" ticked, has an onboarded branch (GUID
  // present), AND not already processed (guard: "White Label Status" empty —
  // same "own result column as idempotency lock" pattern as Branch GUID above).
  // Ticking it OFF, or leaving it checked after success, never re-runs this.
  const wlEligible = whiteLabelTriggerCol
    ? (sheet.rows || []).filter(r => isCheckedCol(r, whiteLabelTriggerCol)
        && norm(val(r, 'amgine branch guid')) && !norm(val(r, 'white label status')))
    : [];
  const wlResults = [];
  for (const row of wlEligible) {
    const guid = norm(val(row, 'amgine branch guid'));
    const groupId = norm(val(row, 'group id'));
    let outcome;
    try {
      const branchId = await resolveBranchIdByGuid(amg, guid);
      if (!branchId) {
        outcome = { ok: false, error: `could not resolve numeric branch id for guid ${guid}` };
      } else {
        const enableRes = await setEnableWhiteLabel(amg, branchId, true);
        outcome = enableRes.ok
          ? { ok: true, whiteLabelUrl: enableRes.whiteLabelTravelFormUrl || `https://app.amgine.ai/travel-form/${guid}` }
          : { ok: false, error: enableRes.error || 'PUT failed' };
      }
    } catch (err) {
      outcome = { ok: false, error: err.message };
    }
    const statusColId = colId('white label status');
    if (statusColId) {
      const msg = outcome.ok ? `✓ White Label Enabled — ${outcome.whiteLabelUrl}` : `✗ ${outcome.error}`;
      try {
        await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}/rows`, {
          method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify([{ id: row.id, cells: [{ columnId: statusColId, value: msg.slice(0, 4000) }] }]),
        });
      } catch (err) {
        console.error(`White Label status write-back failed for row ${row.id} (group ${groupId}):`, err.message);
      }
    }
    wlResults.push({ rowId: row.id, groupId, ...outcome });
  }

  return res.status(200).json({ ok: true, processed: results.length, results, whiteLabelProcessed: wlResults.length, whiteLabelResults: wlResults });
}

// ── Daily white-label link check + self-heal (2026-11-26, Vera) ──────────────
// Amgine's Nov 19 update left "Enable White Label" OFF on every branch, so each travel-form link on Live Groups
// answered 404 "Configuration not found or Travel Form not enabled" and nobody knew until a traveller hit it.
// For every live group with an onboarded branch this asks Amgine's PUBLIC form-config endpoint (no login) whether
// the link works. If it says "not enabled" it turns White Label back on (same call as the checkbox) and re-checks.
// The outcome goes in the row's "White Label Status" cell. Skipped: demo/test groups, trips that ended 14+ days ago,
// and any row whose White Label Status starts with "OFF" (type that to opt a group out on purpose).
// Dry run unless commit=1. GET /api/create-branch?linkcheck=1[&commit=1]. Runs daily from vercel.json.
const formConfigUrl = (guid) => `https://app.amgine.ai/publicapi/api/travel-form/config/${guid}`;
async function probeForm(guid) {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000);
    const r = await fetch(formConfigUrl(guid), { signal: ctl.signal });
    clearTimeout(timer);
    if (r.ok) return { state: 'ok' };
    const body = await r.text().catch(() => '');
    if (r.status === 404 && /not enabled|not found/i.test(body)) return { state: 'down', status: 404 };
    return { state: 'unknown', status: r.status };
  } catch (err) {
    return { state: 'unknown', error: err.message };
  }
}

async function whiteLabelLinkCheck(commit) {
  const TOKEN = process.env.SMARTSHEET_API_TOKEN;
  if (!TOKEN) return { ok: false, error: 'no Smartsheet token' };
  const sheet = await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const idByTitle = {};
  for (const c of sheet.columns) idByTitle[c.title.trim().toLowerCase()] = c.id;
  const colId = (t) => idByTitle[t.trim().toLowerCase()];
  const val = (row, t) => { const c = (row.cells || []).find(x => x.columnId === colId(t)); return c ? (c.value ?? c.displayValue ?? '') : ''; };
  const statusCol = colId('white label status');
  const day = new Date().toISOString().slice(0, 10);
  const cutoff = Date.now() - 14 * 86400000;

  const live = [], skipped = [];
  for (const row of sheet.rows || []) {
    const guid = norm(val(row, 'amgine branch guid'));
    if (!guid) continue;
    const gid = norm(val(row, 'group id'));
    if (!gid) { skipped.push({ groupId: '(blank)', why: 'row has a branch but no Group ID' }); continue; }
    if (/demo|test/i.test(gid)) { skipped.push({ groupId: gid, why: 'demo/test' }); continue; }
    if (/^off\b/i.test(norm(val(row, 'white label status')))) { skipped.push({ groupId: gid, why: 'opted out (status starts with OFF)' }); continue; }
    const end = Date.parse(norm(val(row, 'travel end date')));
    if (!Number.isNaN(end) && end < cutoff) { skipped.push({ groupId: gid, why: 'trip ended' }); continue; }
    live.push({ row, guid, gid, prevStatus: norm(val(row, 'white label status')) });
  }

  const probes = await Promise.all(live.map(x => probeForm(x.guid)));
  const report = { ok: true, dryRun: !commit, checked: live.length, working: [], down: [], healed: [], failed: [], unknown: [], skipped };
  const writes = [];   // [{ id, cells }]
  const note = (x, value) => { if (statusCol) writes.push({ id: x.row.id, cells: [{ columnId: statusCol, value: String(value).slice(0, 4000) }] }); };

  const downRows = [];
  live.forEach((x, i) => {
    const p = probes[i];
    if (p.state === 'ok') {
      report.working.push(x.gid);
      if (/^⚠/.test(x.prevStatus)) note(x, `✓ Link OK ${day}`);   // clear an old warning once it works again
    } else if (p.state === 'down') {
      report.down.push(x.gid); downRows.push(x);
    } else {
      report.unknown.push({ groupId: x.gid, ...p });             // network blip or an unexpected status: never "heal" on that
    }
  });

  if (commit && downRows.length) {
    const t0 = Date.now(), BUDGET_MS = 42000;   // stop starting new heals after ~42s so the run stays inside the 60s function limit
    const token = await getToken();
    if (!token) {
      report.ok = false; report.error = 'Amgine token failed';
    } else {
      const amg = (url, payload, method = 'POST') => fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(method === 'GET' ? {} : { body: JSON.stringify(payload) }),
      });
      // One pass over Amgine's branch list (guid -> numeric id) instead of one walk per group.
      const index = new Map();
      let page = 1, pages = 1;
      do {
        const r = await amg(listBranchesUrl(page), null, 'GET');
        const j = await r.json().catch(() => ({}));
        if (!r.ok) break;
        for (const it of (j.items || [])) index.set(norm(it.guid).toLowerCase(), it.id);
        pages = (j.paging || {}).totalPageCount || 1;
        page++;
      } while (page <= pages);

      const deferred = [];
      for (const x of downRows) {
        if (Date.now() - t0 > BUDGET_MS) { deferred.push(x); continue; }
        let why = '';
        try {
          const branchId = index.get(x.guid.toLowerCase());
          if (!branchId) {
            why = 'could not find the branch in Amgine';
          } else {
            const en = await setEnableWhiteLabel(amg, branchId, true);
            if (!en.ok) why = en.error || 'Amgine rejected the update';
            else {
              await sleep(1500);
              const again = await probeForm(x.guid);
              if (again.state === 'ok') { report.healed.push(x.gid); note(x, `✓ White Label re-enabled ${day} — https://app.amgine.ai/travel-form/${x.guid}`); continue; }
              why = 'turned on, but Amgine still says the form is not available';
            }
          }
        } catch (err) { why = err.message; }
        report.failed.push({ groupId: x.gid, why });
        note(x, `⚠ ${day}: white-label link is down and automatic re-enable failed (${why})`);
      }
      for (const x of deferred) report.unknown.push({ groupId: x.gid, state: 'down', note: 'ran out of time this run, will retry on the next run' });
    }
  }

  if (commit && writes.length) {
    try {
      await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}/rows`, {
        method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(writes),
      });
    } catch (err) { report.statusWriteFailed = err.message; }
  }
  return report;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // ── Smartsheet webhook verification challenge ───────────────────────────
  // On enable, Smartsheet sends a challenge header; echo it back or the hook
  // never activates. (Same handshake amgine.js uses.)
  const hookChallenge = req.headers['smartsheet-hook-challenge'];
  if (hookChallenge) {
    res.setHeader('Smartsheet-Hook-Response', hookChallenge);
    return res.status(200).json({ smartsheetHookResponse: hookChallenge });
  }

  // Daily white-label link check (also callable by hand; dry run unless commit=1).
  if (req.method === 'GET' && req.query?.linkcheck === '1') {
    try { return res.status(200).json(await whiteLabelLinkCheck(req.query.commit === '1')); }
    catch (err) { return res.status(200).json({ ok: false, error: err.message }); }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

  // ── Amgine Portal (2026-10-16) ───────────────────────────────────────────
  // A simple web editor (amgine-portal.html) so Vera can view/edit this repo
  // without needing GitHub/git knowledge, while IT sorts out moving the repo
  // to a company-owned account — see AMGINE_HANDOFF.md. Folded into this
  // existing function (rather than new api/portal-*.js files) because the
  // Vercel account is on the Hobby plan's 12-serverless-function cap, which
  // this project was already sitting at exactly.
  if (body.__portalAction) {
    if (!process.env.PORTAL_PASSWORD || body.password !== process.env.PORTAL_PASSWORD) return res.status(401).json({ ok: false, error: 'Wrong password' });
    // Repos the portal may touch (whitelist: repo name -> default branch).
    // Default is this repo; the Passenger Profile site lives in its own repo.
    const PORTAL_REPOS = { 'Kensington-group-form': 'main', 'Kensington-traveller-profile': 'master' };
    const PORTAL_REPO_OWNER = 'NehmanDevelops';
    const PORTAL_REPO_NAME = PORTAL_REPOS[body.repo] ? body.repo : 'Kensington-group-form';
    const PORTAL_REPO_BRANCH = PORTAL_REPOS[PORTAL_REPO_NAME];
    const ghToken = process.env.PORTAL_GITHUB_TOKEN;
    const ghHeaders = { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json' };

    if (body.__portalAction === 'list') {
      try {
        const r = await fetch(`https://api.github.com/repos/${PORTAL_REPO_OWNER}/${PORTAL_REPO_NAME}/git/trees/${PORTAL_REPO_BRANCH}?recursive=1`, { headers: ghHeaders });
        const j = await r.json();
        if (!r.ok) return res.status(200).json({ ok: false, error: j.message || 'GitHub list failed' });
        const files = (j.tree || []).filter((t) => t.type === 'blob').map((t) => ({ path: t.path, size: t.size })).sort((a, b) => a.path.localeCompare(b.path));
        return res.status(200).json({ ok: true, files });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message });
      }
    }

    if (body.__portalAction === 'file') {
      const path = String(body.path || '').replace(/^\/+/, '');
      if (!path) return res.status(200).json({ ok: false, error: 'path is required' });
      try {
        const r = await fetch(`https://api.github.com/repos/${PORTAL_REPO_OWNER}/${PORTAL_REPO_NAME}/contents/${encodeURIComponent(path).replace(/%2F/g, '/')}?ref=${PORTAL_REPO_BRANCH}`, { headers: ghHeaders });
        const j = await r.json();
        if (!r.ok) return res.status(200).json({ ok: false, error: j.message || 'GitHub read failed' });
        if (j.encoding !== 'base64') return res.status(200).json({ ok: false, error: 'Not a text file — cannot edit here' });
        const content = Buffer.from(j.content, 'base64').toString('utf8');
        return res.status(200).json({ ok: true, path, content, sha: j.sha });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message });
      }
    }

    if (body.__portalAction === 'save') {
      const path = String(body.path || '').replace(/^\/+/, '');
      const content = body.content;
      const sha = String(body.sha || '');
      const message = String(body.message || '').trim() || `Portal edit: ${path}`;
      if (!path || content == null || !sha) return res.status(200).json({ ok: false, error: 'path, content, and sha are required' });
      try {
        const r = await fetch(`https://api.github.com/repos/${PORTAL_REPO_OWNER}/${PORTAL_REPO_NAME}/contents/${encodeURIComponent(path).replace(/%2F/g, '/')}`, {
          method: 'PUT',
          headers: { ...ghHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: `${message}\n\nCo-Authored-By: Amgine Portal <portal@kensingtoncorporate.com>`,
            content: Buffer.from(String(content), 'utf8').toString('base64'),
            sha, branch: PORTAL_REPO_BRANCH,
          }),
        });
        const j = await r.json();
        if (!r.ok) {
          if (r.status === 409) return res.status(200).json({ ok: false, error: 'This file changed since you opened it — reload it and re-apply your edit.' });
          return res.status(200).json({ ok: false, error: j.message || 'GitHub save failed' });
        }
        return res.status(200).json({ ok: true, newSha: j.content?.sha, commitUrl: j.commit?.html_url });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message });
      }
    }

    return res.status(200).json({ ok: false, error: 'Unknown __portalAction' });
  }

  // ── Smartsheet webhook change event ─────────────────────────────────────
  // Always returns 200 (even on failure) so Smartsheet doesn't retry and double-
  // onboard; outcomes land in the row's status column + the JSON response.
  if (Array.isArray(body.events)) {
    try {
      return await handleGroupWebhook(body.events, res);
    } catch (err) {
      return res.status(200).json({ ok: false, error: err.message });
    }
  }

  // ── Direct POST (branch-request form / manual / Postman) ─────────────────
  const name = norm(body.name);
  if (!name) return res.status(400).json({ error: 'name is required (client / branch name)' });

  try {
    const token = await getToken();
    if (!token) return res.status(502).json({ error: 'Amgine token failed' });
    const amg = (url, payload, method = 'POST') => fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(method === 'GET' ? {} : { body: JSON.stringify(payload) }),
    });

    const inp = {
      groupId: body.groupId, name: body.name,
      addressLine1: body.addressLine1, city: body.city, provinceState: body.provinceState,
      postalCode: body.postalCode, country: body.country, emailDomains: body.emailDomains,
      preferredAirlines: body.preferredAirlines, excludeAirlines: body.excludeAirlines,
      preferredAirports: body.preferredAirports, hotelKeywords: body.hotelKeywords, carVendors: body.carVendors,
      pcc: body.pcc, profilePcc: body.profilePcc, companyProfileId: body.companyProfileId, groupProfileId: body.groupProfileId,
      sabreProfileId: body.sabreProfileId,
      flightBookingPccId: body.flightBookingPccId, hotelBookingPccId: body.hotelBookingPccId,
      carBookingPccId: body.carBookingPccId, ticketingPccId: body.ticketingPccId,
      profilePccId: body.profilePccId, flightSearchPccId: body.flightSearchPccId,
      hotelSearchPccId: body.hotelSearchPccId, carSearchPccId: body.carSearchPccId,
      travelerProfilePccId: body.travelerProfilePccId, travelerProfileReadPccId: body.travelerProfileReadPccId,
      emailCountry: body.emailCountry,
      successQueueIdOverride: body.successQueueIdOverride,
      failQueueIdOverride: body.failQueueIdOverride,
    };

    // Guard against re-onboarding an already-onboarded group (2026-08-26): the
    // webhook path has always checked "does this group already have a Branch
    // GUID?" before running onboard() — this direct-POST path never did. A
    // second form submission / duplicate API call for an already-onboarded
    // group silently created a SECOND branch (forced into a name collision,
    // hence the ugly timestamp-suffixed names like "VQ9GNTAOCT26PHX 178733...")
    // and overwrote the group row to point at the new one, orphaning the
    // original — the actual root cause of the recurring duplicate-branch
    // incidents. Mirror the webhook path's guard here.
    const groupIdForGuard = norm(body.groupId);
    if (groupIdForGuard) {
      const TOKEN_GUARD = process.env.SMARTSHEET_API_TOKEN;
      try {
        const sheet = await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}`, { headers: { Authorization: `Bearer ${TOKEN_GUARD}` } });
        const idByTitleGuard = {};
        for (const c of sheet.columns) idByTitleGuard[c.title.trim().toLowerCase()] = c.id;
        const gidColGuard = idByTitleGuard['group id'];
        const guidColGuard = idByTitleGuard['amgine branch guid'];
        const existingRow = (sheet.rows || []).find(rw => {
          const c = (rw.cells || []).find(x => x.columnId === gidColGuard);
          return c && norm(c.value ?? c.displayValue).toLowerCase() === groupIdForGuard.toLowerCase();
        });
        if (existingRow && guidColGuard) {
          const existingGuidCell = (existingRow.cells || []).find(x => x.columnId === guidColGuard);
          const existingGuid = norm(existingGuidCell?.value ?? existingGuidCell?.displayValue);
          if (existingGuid) {
            return res.status(409).json({
              error: `Group "${body.groupId}" is already onboarded (Branch GUID ${existingGuid} already set on its row) — refusing to create a duplicate branch.`,
              existingBranchGuid: existingGuid,
            });
          }
        }
      } catch (guardErr) {
        // If the guard check itself fails (e.g. transient Smartsheet error),
        // don't block onboarding entirely — log it and proceed, same as the
        // pre-existing behavior, rather than turn a blip into a hard failure.
        console.error(`Duplicate-onboard guard check failed for group ${groupIdForGuard} — proceeding without it:`, guardErr.message);
      }
    }

    const r = await onboard(amg, inp);
    if (!r.ok) return res.status(502).json(r);

    // Write GUIDs onto the group row (if a groupId was supplied). Retry the
    // lookup a few times — a group row added moments before may still be saving.
    let wroteToGroup = false;
    let missingColumns = [];
    const groupId = norm(body.groupId);
    if (groupId) {
      const TOKEN = process.env.SMARTSHEET_API_TOKEN;
      const ss = (path, opts = {}) => fetch(`https://api.smartsheet.com/2.0${path}`, {
        ...opts, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...opts.headers },
      });
      let gRow, colId;
      for (let attempt = 1; attempt <= 4 && !gRow; attempt++) {
        if (attempt > 1) await sleep(2000);
        // Smartsheet intermittently throws a transient errorCode (confirmed
        // 2026-08-26) even for valid requests — swallow it here and just retry,
        // rather than letting it throw and lose the already-created branch info.
        let sheet;
        try {
          sheet = await (await ss(`/sheets/${GROUPS}`)).json();
        } catch { continue; }
        if (!sheet || !Array.isArray(sheet.columns)) continue;
        const idByTitle = {};
        for (const c of sheet.columns) idByTitle[c.title.trim().toLowerCase()] = c.id;
        colId = (t) => idByTitle[t.trim().toLowerCase()];
        const gidCol = colId('group id');
        gRow = (sheet.rows || []).find(rw => {
          const c = (rw.cells || []).find(x => x.columnId === gidCol);
          return c && norm(c.value ?? c.displayValue).toLowerCase() === groupId.toLowerCase();
        });
      }
      if (gRow) {
        const built = buildWriteCells(colId, inp, r);
        missingColumns = built.missing;
        if (built.cells.length) {
          try {
            await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}/rows`, {
              method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
              body: JSON.stringify([{ id: gRow.id, cells: built.cells }]),
            });
            wroteToGroup = true;
          } catch (err) {
            console.error(`Direct-POST write-back FAILED for group ${groupId} after retries — branchGuid ${r.branchGuid} may be orphaned:`, err.message);
            if (colId('amgine branch guid') && colId('amgine onboard status')) {
              try {
                await ssRetry(`https://api.smartsheet.com/2.0/sheets/${GROUPS}/rows`, {
                  method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
                  body: JSON.stringify([{ id: gRow.id, cells: [
                    { columnId: colId('amgine branch guid'), value: r.branchGuid },
                    { columnId: colId('amgine onboard status'), value: `⚠ Branch created (${r.branchGuid}) but full write-back failed after retries — check other PCC/queue/connector fields manually.` },
                  ] }]),
                }, 3, 2000);
                wroteToGroup = true;
              } catch (err2) {
                console.error(`Minimal fallback write-back ALSO failed for group ${groupId} — branchGuid ${r.branchGuid} is orphaned, needs manual fix:`, err2.message);
              }
            }
          }
        }
      }
    }

    return res.status(200).json({ ok: true, branchName: r.finalName, branchGuid: r.branchGuid, branchId: r.branchId,
      policyGuid: r.policyGuid, policyGroupGuid: r.policyGroupGuid, policyLink: r.policyLink,
      wroteToGroup, ...(missingColumns.length ? { missingColumns } : {}), ...(r.notes ? { notes: r.notes } : {}) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
