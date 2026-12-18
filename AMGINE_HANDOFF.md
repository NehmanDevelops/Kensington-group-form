# 🧳 AMGINE INTEGRATION — MASTER HANDOFF

_Last updated: 2026-10-16 — **Shipped Airline/Flight Number(s)/Date(s)/Time(s) columns + status-change timestamp (§41.1):** flight details broken into separate columns, cross-referenced against "Seat Selection" lines so it reflects what was ACTUALLY ticketed (a real itinerary had 2 same-priced unselected options — picking "the first one" would've been wrong). `PNR` column now also falls back to agentNotes-parsed value when the webhook's own field is blank (common). New `Amgine Status Updated` column stamps a timestamp only on a genuine status change, confirmed not to bump on a duplicate webhook. **Shipped "Booked Details"/"Booked Amount" columns (§41):** what was actually booked + the real fare now flows back into Traveller Profile MasterSheet, per Vera's "Consuming Info Request." The real booked-item/price data turned out to exist ONLY as free text inside Amgine's `agentNotes` (no structured price field anywhere) — built a parser for it, wired into both webhook paths. Verified against a real production booking (itinerary `286887`, `$398.8 USD` matched exactly). Not yet confirmed for hotel/car bookings (only flight format was available to probe). **Shipped 5th Airline/Snap/Tour code slot + refactored to a loop (§40.2):** `Airline 5`/`Snap code 5`/`Tour Code 5` created and wired in; the 4 previously-hardcoded slots are now a `RATE_CODE_SLOTS` array + one loop, so a future 6th slot is a one-line addition instead of a hand-copied block. Verified with a real booking using an OLD slot (1) and the NEW slot (5) together (itinerary `306720`) to confirm the refactor didn't break anything. Shipped 3rd AND 4th slots the day before (§40/§40.1, itineraries `305977`/`306285`). **Shipped guest-info support (§39):** booking a traveller with a guest (same row — `Guest First/Middle/Last Name`, `Guest Email Address`, `Guest DOB`, `Guest Gender`, `Guest TSA Number`) now sends the guest as a second entry alongside the principal in one Amgine call, per Derek's spec. Found + fixed a real bug same-day: `Guest DOB` is free-text (e.g. `"23Aug2015"`), which the old date parser didn't recognize and silently dropped — added a fallback parser, re-verified with the exact real value. Verified across 4 real test rounds (latest itinerary `303013`). No code changes needed on the Smartsheet side going forward — just fill in the Guest columns and book normally. Built for a large group launching 2026-10-07. **§37 RESOLVED:** the login-broken-sitewide incident is fixed — Amgine migrated to a client-credentials-only auth flow (~6 weeks ago; our account's old user-based login finally expired 2026-09-21), both token functions updated and verified returning a real token. **🟡 OPEN, likely on an upcoming call (§38): "PE Emails" custom field never syncs into the Sabre PNR.** Tried 3 formats, proved via 2 code-bypassing manual tests that this is Amgine's own sync failing, not our formatting — §38 has full call-prep notes. Shipped auto-enable White Label from Smartsheet (§36.6) and the White Label URL column (§36.5) on 2026-09-18 — uses the same auth fixed in §37, not independently re-tested since. §31.4 (whether IntentOnly:false actually fixes the Agent-Experience timeout) still unconfirmed from before that.

**To read this on your work laptop:** `git pull` in the repo, open this file + the latest `CHANGELOG-*.md`.

**🔐 Credentials:** Every secret (Smartsheet API token, all `AMGINE_*` values) lives ONLY in Vercel's environment variables (marked Sensitive — write-only, can't be viewed again once set). They are deliberately **not** written anywhere in this repo, including this file. To run any of the manual `node -e "fetch(...)"` one-off scripts referenced below from a fresh machine, you need the Smartsheet token pasted to you directly (ask Nehman) — never commit it to a file.

> **Current pipeline:** group row → **"Create Amgine Branch" checkbox** (Smartsheet webhook → `/api/create-branch` runs CreateBranch → CreatePolicyRule → CreatePolicyGroup → **PCC validate/create → queue fix → email connector fix**, all automatic, §13-§15) → travellers in Traveller MasterSheet → **Ready to Book** → instant webhook booking (auto-attaches GDS BookingProfile + PE Emails custom field, §22, + real Intent flight legs when Departure Airport/Date/Return Date are filled, §26) → statuses flow back.
> **Open with Amgine:** why booking (`CreatePNR`) intermittently shows `PSGR SECURITY DATA REQUIRED` retries (§32); whether "PCC Target for Authentication" always correctly shows the shared VQ9G-AUTH entry (expected, not a bug — confirmed §14); white-labeling JENi — spec not yet received (§32).
> **Branch address is FIXED and confirmed Toronto/ON/CA** on every branch created since 2026-08-24 (§15.4 closed) — do not re-flag this.
> **Duplicate-branch bug is FIXED** as of 2026-08-26 (§19) — any new duplicate would be a NEW bug, not a recurrence of the old one.
> **Traveller MasterSheet column rename**: `Departure City` is now called **`Departure Airport`** (§25) — the old `Departure Airport (IATA)` column no longer exists. Update any external references/reports accordingly.
> **The "AI timer" / Agent-Experience timeout bug**: real Intent data required (3 fields, §29.4) — SHIPPED. `IntentOnly` also set to `false` (§31) after the timeout recurred even with real Intent present — **NOT yet confirmed this actually fixes it** (§31.4/§32.13), needs a few more real bookings to observe.
> **Cleaning up a test itinerary needs TWO steps**: delete the Smartsheet row AND click "Decline Itinerary" in Agent Experience (§29.5) — deleting only the row leaves it live/client-visible in Amgine. Itineraries `289098` and `289151` still need this done.
> **We have NO API visibility into Amgine's email-delivery logs** (§33.4) — can't confirm client emails actually sent; only the Agent Experience "Request History" tab (manual, per itinerary) can answer that.

---

## 0. TL;DR — what this is
Automated **Smartsheet → Amgine** travel-booking pipeline. Onboard a client from one form; then agents just check a box and the trip is created in Amgine, curated, and its status/link flow back to the sheet automatically.

**Repo:** `NehmanDevelops/Kensington-group-form` (deployed on Vercel)
**Local dir:** `C:\Users\owner\AppData\Local\Temp\kensington-group-form-3`
**Live base URL:** `https://kensington-group-form.vercel.app`
**Amgine contacts:** Raymond Sobaram (engineer) raymond@amgine.ai · Anna Spina (account mgr) · internal: Vera Perisic, Joselynn Alderson.

---

## 1. THE FULL PIPELINE (how it works)

**A. Onboard a client (one-time per group)**
1. Group must exist in LIVE GROUP MASTERSHEET (auto-created by the Group Travel Request form, or added manually — Group ID + company).
2. Fill the **Branch Request form** → it runs Amgine CreateBranch → CreatePolicyRule → CreatePolicyGroup automatically and writes the **Branch GUID + Policy GUID** onto that group's row.

**B. Every booking (automatic)**
3. Traveller lands in Traveller MasterSheet (profile form / CVENT-Swoogo parser / Excel upload).
4. Agent checks **Ready to Book**.
5. **Power Automate** ("Amgine, Auto Book" flow) polls Smartsheet, sees the change, POSTs `{"scan":true}` to `/api/amgine`.
6. `/api/amgine` finds Ready-to-Book + unbooked + named rows, looks up the group's Branch/Policy GUIDs, sends the New Request to Amgine, gets an **Itinerary ID**, writes it + status "Sent" back.
7. Amgine curates → fires a **webhook** to `/api/amgine` → handler writes **Amgine Status** + **Amgine Link** back.
8. Trip lands in the agent's Amgine queue as **"Ready"** (Option 2). Agent reviews, promotes to traveller, traveller approves, it books. Each status flows back.

**Key roles:** Power Automate = trigger/messenger only. `/api/amgine` = does the actual booking + write-back. Amgine webhook = status updates.

---

## 2. KEY DECISIONS (locked in)
- **Option 2 — agent reviews first.** Payload: `DirectToAgent: true, BypassAgent: false`. Trips go to the agent ("Ready"), agent promotes to traveller. (Vera's choice, 2026-07-02.)
- **Intent-only mode.** Payload includes `IntentOnly: true` → traveller fills their own trip in JENi; **airports/dates are optional** on the traveller row. (Raymond's recipe, 2026-07-06.)
- **Entity = Kensington.** `servicedEntityId = 918` is correct (Raymond renamed it from "Generic Entity" to Kensington). One entity covers all branches.
- **Self-serve branches work** — the full 3-step onboarding via `/api/create-branch` produces curating branches. No need to email Amgine per client. (White-label form was the alternative but needs every traveller's email registered — we chose Intent-only.)
- **Branch naming:** `Company (Group ID)`; auto-appends a timestamp only if that name already exists.

---

## 3. FORMS / PAGES (all at the live base URL)
| Page | Purpose |
|---|---|
| `branch-request.html` | **Create a branch** (onboard a client). Calls `/api/create-branch`. Required: client name, Group ID, address (Province/Country auto-convert to 2-letter), 1 cabin class. Air/Hotel/Car fields optional. |
| `book-now.html` | **Demo/manual "Book Now" button** — fires `{scan:true}` instantly, bypassing Power Automate's polling delay. Shows itinerary IDs. |
| `index.html` | Group Travel Request form (auto-creates group row + reporting email fields: mandatory Confirmation CC + conditional Reporting Recipient). |
| `customer-success-templates.html` (was reporting-request.html, redirects) | Corporate Reporting Request (Vera/Jos). Has Destination field + repeatable **UDID # / Client data** list → renders as a table in the email to corporate.reporting@traveledge.com. |
| `finance-request.html` | Finance Request (Jos). Dropdown: General / ADM (routes BSP vs ARC) / Payment Change / Payout / Refund. mailto to finance inboxes. |
| `udid-update.html` | UDID finance form (mailto to finance.support@traveledge.com). |
| `upload-excel.html` | Bulk group Excel upload (fixed dropzone rendering). |
| `traveller-profile.html`, `agentform.html`, `register.html` | Traveller/agent intake. |

## 4. API ENDPOINTS (`api/`, Vercel — 12-function cap, currently AT 12)
| File | Purpose |
|---|---|
| `amgine.js` | The integration. SEND: `{scan:true}` / `{rowId}` / `{email}` / `{firstName,lastName,groupId}`. WEBHOOK: handles `ItineraryState` → writes Status/Link/Note. |
| `create-branch.js` | Full 3-step branch onboarding + writes GUIDs to group row. `maxDuration: 60s`. |
| `submit.js` | Group Travel Request form intake. |
| `submit-profile.js`, `submit-udid.js` | Profile / UDID intake. |
| `parse-email.py` | CVENT/Swoogo email parser. |
| `sync-groups.js`, `sync-travellers.js`, `reconcile-groups.js` (daily cron), `upload-groups.js`, `hotel-dedup.js`, `agentform.js` | Supporting sync/util. |

**⚠️ At the 12-function cap.** Adding another api file breaks deploys — remove one or upgrade to Vercel Pro. (Static .html pages do NOT count.)

---

## 5. SHEET IDs
- Traveller MasterSheet: `8780932377956228`
- LIVE GROUP MASTERSHEET: `4820086761148292`
- KCG Agent traveller copy: `7213505705889668` · CVENT parser: `1658234917048196`
- Advisor Summary: `4629439471112068` · Numbers By Advisor report: `2981953635569540`

## 6. AMGINE CONFIG
- **servicedEntityId = 918** (Kensington). tmcId = 116. sourceSEB = 1687 (branch config template). All hardcoded in `create-branch.js` with env overrides (`AMGINE_SOURCE_SEB/TMC_ID/SOURCE_SE`).
- **Auth:** `client_secret_basic` (client_id:secret in Basic header). Token endpoint (Keycloak): `login-app.amgine.ai/identity/auth/realms/amgine-realm/protocol/openid-connect/token`.
- **Env vars (Vercel, all Sensitive):** AMGINE_TOKEN_URL, AMGINE_CLIENT_ID, AMGINE_CLIENT_SECRET, AMGINE_GRANT_TYPE, AMGINE_SCOPE, AMGINE_USERNAME, AMGINE_PASSWORD, AMGINE_API_URL, AMGINE_TMC_GUID, AMGINE_HASH, SMARTSHEET_API_TOKEN. (Secrets live only in Vercel.)
- **Onboarding API URLs:** CreateBranch `app.amgine.ai/publicapi/api/ClientOnboard/bulkUploadServicedEntityBranch?returnSuccess=true` · CreatePolicyRule `.../servicedEntity/0/Policy?servicedEntityBranchGuid={guid}` · CreatePolicyGroup `.../servicedentity/0/TravelerGroup?servicedEntityBranchGuid={guid}`.
- **Webhook** points at `https://kensington-group-form.vercel.app/api/amgine`.
- **Agent App:** `app.amgine.ai/agentapp` (you have a login).

---

## 7. GOTCHAS / KNOWN BEHAVIOR
- **Booking is a few seconds; the lag is Power Automate polling** (was ~7 min). Fix: lower the PA trigger poll interval to 1 min, or use `book-now.html` for instant.
- **A traveller row needs a NAME** (First or Last) to be picked up — no name = "nothing to book."
- **Airports/dates are now OPTIONAL** (Intent-only). But the group must be onboarded (branch GUIDs present).
- **Province/State + Country must be 2-letter codes** (ON, CA) — the branch form auto-converts full names.
- **Branch form: add the group row FIRST and let it save**, then run the form (endpoint retries the group lookup, but still).
- **Duplicate branch name** auto-retries with a timestamp suffix. **Suspense** historically = wrong/unconfigured branch; resolved by using properly-onboarded branches.

## 8. PENDING (not dev work)
- **Vera:** real per-client travel-policy rules (branches use a default now). Client-communication email examples for template setup.
- **Amgine/Raymond:** staging environment; clear junk test branches/itineraries.
- **Team:** pick pilot group(s); write the agent SOP (what to do at each status).
- **Discuss:** white-label form (vs Intent-only).

---

## 9. DEMO
- **Runbook (visual one-pager):** https://claude.ai/code/artifact/e2129260-bf6a-4af2-b2fc-5e5c4b4a6948
- **Flow:** onboard via branch form → add traveller (name + onboarded Group ID) → Ready to Book → **use book-now.html for instant** → show status/link + Agent App trip.
- **Pre-run one booking ~10 min before** so you have a completed row to show while the live one processes.
- **Framing line:** "Our automation gets the trip to Amgine and tracks it. The agent takes it from there."

### Likely Q&A (short)
- *Built with?* Smartsheet + a Vercel service + Power Automate + Amgine API/webhook.
- *Onboard a client?* One form creates the branch automatically.
- *Agent's job?* Check a box, then review + send in Amgine.
- *Travellers come from?* Forms / parser / Excel upload — auto.
- *Traveller builds own trip?* Yes, Intent-only in JENi.
- *Why the delay?* Power Automate polling + Amgine curation, not our code.
- *Booking fails?* State comes back on the row; re-bookable.
- *Policy per client?* Default now; real rules plug in (waiting on Vera).
- *Secure?* Keys only in the server env.
- *Staging / white-label / GDS availability?* Punt to Amgine.

---

## 10. SESSION LOG — 2026-07-20 (Amgine call w/ Anna + Raymond)

### 10.1 PCC / GDS BookingProfile — implemented Raymond's spec
Raymond confirmed a GDS profile can live in a **different PCC** than the one you book/ticket in, and gave the exact payload shape:
```json
"BookingProfile": [
  { "Pcc": "3H4J", "GdsProfileId": "302503490", "GdsProfileType": "Traveler" },
  { "Pcc": "J7RJ", "GdsProfileId": "302503490", "GdsProfileType": "Corporate" }
]
```
- Added a **`Profile PCC`** column to the LIVE GROUP MASTERSHEET (positioned right next to `PCC` for visibility). Falls back to the booking `PCC` when left blank, so existing groups are unaffected.
- `api/amgine.js` (`sendOne`, search **"PCC"** — there's a banner comment) now builds `BookingProfile` from: `Profile PCC` (or `PCC`) + `Company Profile ID` + `Group Profile ID`.
- **⚠️ Open question for Raymond:** we currently send `GdsProfileType: "Corporate"` for BOTH ids. His example shows `"Traveler"` for one of them — confirm which type Kensington's profiles actually are and flip if needed (1-line change).
- **⚠️ Profile IDs must be the numeric Sabre GDS profile ID** (like `302503490`), not a profile name — verify what's loaded in `Company Profile ID` / `Group Profile ID` on each group row is numeric.

### 10.2 Removed the "Profiled Travellers" checkbox gate (deliberate, no safety switch)
- **Old behavior:** BookingProfile only sent `if (Profiled Travellers checkbox checked) && PCC`. This silently blocked profile data even when PCC + both profile IDs were fully populated (found on `VQ9GPANOCT26DFW` — Anna/Vera saw `BookingProfile`/PCC/profile id all null on Amgine's side despite the sheet being filled in correctly).
- **New behavior (as of commit `7fea2a6`):** BookingProfile sends automatically **whenever a PCC is present** — no checkbox required. Ready to Book is the only trigger needed now; nothing else to remember.
- **Decision:** deliberately no safety switch was re-added. Any group with a PCC filled in will always attempt to send a BookingProfile. If this ever causes an unwanted profile attach on a group that shouldn't have one, flag it — a gate can be re-added, but this time paired with a visible status note (not silent) so it's never a repeat surprise.

### 10.3 CreatePNR failure — isolated to specific branches (not our code)
Confirmed side-by-side in the Amgine queue: identical automation, same client (Kensington), same booking flow —
| Branch | Result |
|---|---|
| `VQ9GTESTDEC26` | **Books fine** — real PNRs (KNGMWP, KTJXYL, KAZMAX, ICHJHR, DZZQGE, GTQTBG, OQESIZ, …) |
| `VQ9GTEST2DEC26` | **Booking Failed** every time |
| `AMGINETEST` | GDS **search succeeds** (40 results returned) but **`CreatePNR` fails** — log shows `CreatePNRResponse: Failed to Create PNR` with an empty PNR, `Messages: None`, workflow ends in Suspense |
- **Conclusion:** the failure is at the GDS/PNR-commit layer — search/availability works, write (CreatePNR) doesn't. Same automation on a properly-provisioned branch (`VQ9GTESTDEC26`) succeeds every time. **This points to the booking PCC/ticketing config on the failing branches not being fully provisioned on Amgine's side**, not a payload/code issue.
- **Ask Amgine:** confirm the booking PCC on `AMGINETEST` / `VQ9GTEST2DEC26` (and whatever branch the real launch group uses) is provisioned for booking/ticketing, not just GDS shopping.
- **Go/no-go test before any real launch:** a test booking on the launch branch must return a **populated PNR** — not just reach "Ready" in the queue.

### 10.4 Traveller shows as "Guest user" — asked Raymond about "External"
- Every traveller currently shows as **"(guest user)"** in the Amgine Agent App, because our payload sends `AmgineTravelerId: -1` plus a `GuestSettings` block (`api/amgine.js`, `sendOne`, ~line 237–244) — that combination is literally what tells Amgine "this is a guest, not a registered traveller record."
- Raised with Raymond: is there a different field/traveller type that would show as **"external"** instead of "guest"? Waiting on his answer — once we know the field, it's a small payload change to wire in.

### 10.5 Fixed: traveller email was never sent (silent column-name bug)
- Root cause: `api/amgine.js` was reading a column literally named **`Email Address`** — but the Traveller MasterSheet's actual column is named **`Email`**. `Email Address` doesn't exist on the sheet, so every booking sent a blank email regardless of what agents typed in.
- **Fixed** (commit `b6df37f`): now reads `Email` first, falls back to `Email Address` if that column is ever added.
- **Note found while auditing other fields:** the sheet also has no column matching `Known Traveller Number` (KTN) — that field has never been populated in any booking payload. Low priority (optional loyalty/TSA field), but flagging in case KTN data needs to be collected somewhere and mapped later.

### 10.6 NEXT SESSION (upcoming, not yet scheduled) — "customizing emails"
Anna/Raymond mentioned the next walkthrough will cover **customizing emails**. No details given yet, but based on what's already in the payload, this is most likely one or both of:
1. **The Subject/Body we already send** in the New Request (`api/amgine.js` `sendOne`, ~line 235): `Subject: (KCG) ${who} — ${t.groupId}`, `Body: Kensington group booking for ${who} (group ${t.groupId})`. This text is what shows in the Agent App's "Original Email" panel — Raymond may want to walk through customizing this content/branding (Kensington logo, footer, wording) per client.
2. **Amgine's own traveller-facing transactional emails** — the approval-request email / booking-confirmation email Amgine sends to travellers (we saw an "Approval Form" link generated in a booking log earlier). These are likely templated at the branch/serviced-entity level on Amgine's side (similar to how Policy Tool config works) — from-address, logo, footer copy, wording — probably configured through the same TMC/branch admin area, not something we send in our payload.
- **Before that session:** have `api/amgine.js` open to the `Subject`/`Body` lines so you can show what we currently send if he asks, and ask directly: *"Is this about the Subject/Body we send in the request, or Amgine's own templated traveller emails? Where do we configure that — is it per-branch or per-entity?"*
- Once Raymond specifies where the config lives (a new API field we need to send, vs. a setting in their admin UI), that becomes the next implementation task here.

---

## 11. AMGINE CALL PREP — 2026-07-22 (read this before the call)

**Where things stand (from the 07-21 email thread):**
- Vera confirmed we will use Amgine's **email-address resolution** for traveller profiles (we do NOT store per-traveller GDS profile IDs; we send the traveller's email, which the pipeline already does).
- Open with Raymond: (a) what, if anything, WE send to tell Amgine to resolve by email so the traveller comes through as **external** instead of **guest**; (b) why the profile was not pulling before.
- **Deadline:** the client that was mid-implementation launched today (Amgine not used again this round). **2 more groups launch next week — goal is to have Amgine working by then.**

### 11.1 Topic — Guest → External (traveller type)
- **Why it shows as "guest" now:** payload sends `AmgineTravelerId: -1` + a `GuestSettings` block. The traveller's email is already sent inside GuestSettings (`{ FieldName: 'Email', Data: t.email }`).
- **Where in code:** `api/amgine.js` → function `sendOne` → search **`GuestSettings`** (or `AmgineTravelerId`). It's inside `const payload = { … }`, in `TravelerRequested` and `TravelerInformation`.
- **What to do on the call:** show Raymond those lines + the Email field, ask EXACTLY what to send so Amgine resolves by email and marks the traveller external (does `AmgineTravelerId` stay `-1` or change? a new flag? a different block instead of `GuestSettings`?). **Write his answer down verbatim.**
- **Likely change shapes (educated guesses — do NOT pre-apply, wait for Ray's exact word):**
  1. Change the ID: `AmgineTravelerId: -1` -> `0` / `null` / omit (so it looks up instead of guesting).
  2. Drop/replace the `GuestSettings` block (it may be what forces guest mode).
  3. Add a flag: e.g. `TravelerType:"External"` / `ResolveByEmail:true` / `LookupProfile:true`.
  4. Move the email up to the `TravelerRequested` level so the matcher sees it.
- **The nuance that may BE the answer:** email resolution only works if a traveller profile with that email ALREADY EXISTS in the GDS. Our group travellers are often one-off with no stored profile, so there may be nothing to resolve — that could be why it was not pulling, and "guest" may be correct for them. ASK: does a profile need to exist first, and how is one created?

### 11.2 Topic — Email settings (Notify / CC / Reply-To)
- **What's already built:** optional `EmailSettings` object in the payload, fed by three group-row columns — **Notify Emails / CC Emails / Reply-To Email**. It is omitted entirely unless a column is filled, so it is a no-op for every current booking. The field NAME `EmailSettings` and its shape are a best guess.
- **Where in code:** `api/amgine.js` → search **`EmailSettings`** (two spots: the block that reads the columns ~line 246, and where it attaches to the payload ~line 269).
- **What to confirm with Raymond:** the exact field name + shape Amgine expects, and whether this is about the subject/body WE send vs. Amgine's own traveller-facing emails.

### 11.3 THE GOLDEN RULE
Do NOT hand-edit `api/amgine.js` live during the call — a bad edit to the payload breaks every booking. Show Raymond the spot, capture his exact wording, then wire it afterward + syntax-check (`node --check api/amgine.js`) before pushing. Same pattern used for the PCC and email work.

### 11.4 Questions to make sure we ask
1. Email → external: what field/value do we send? (does `AmgineTravelerId` stay `-1`?)
2. Why was the traveller profile not pulling before?
3. `EmailSettings`: exact field name + shape? Our subject/body or Amgine's emails?
4. Can we get it fully working before next week (2 groups launching)?
5. Snap codes / test-pricing: our manager can't get a snap code to test-price. §12.3 already shows Raymond said placeholder codes never price out because a code has to be **programmed against a real client on Amgine's side** first — confirm: does a snap code need to be provisioned against a specific **airline account** on Amgine's end (separate from what we send in `NegotiatedRateCodes`) before it'll ever return a rate, even with a real client? If so, what does Ray need from us (airline, client name, code) to provision one for a real test?

### 11.5 Deploy reminder
All Amgine code lives in `api/amgine.js` (Vercel). Commit email must be `nehmanmain@gmail.com` or Vercel blocks the deploy. Secrets only in Vercel env vars.

---

## 12. AIR SNAP CODES / NEGOTIATED RATE CODES / TOUR CODES (live — 2026-07-31 to 2026-08-05)

### 12.1 What Raymond gave us
Sent at the **ROOT** of the booking payload (sibling of `ExternalId`, `TravelerRequested`, etc.), NOT nested under traveller info:
```json
{
  "BranchInfo": {
    "AirConfig": {
      "NegotiatedRateCodes": [
        { "Airline": "AA", "CorporateId": "DIS01" },
        { "Airline": "DL", "CorporateId": "DIS02" },
        { "Airline": "DL", "TourCode": "YYZNYC" }
      ]
    }
  }
}
```
- `CorporateId` = a contracted/negotiated rate (airline snap code).
- `TourCode` = a tour code — same array, just swap `CorporateId` for `TourCode` on that entry.
- Confirmed by Raymond these can mix in the same `NegotiatedRateCodes` array.

### 12.2 What we built (LIVE in `api/amgine.js`)
- **Where in code:** `api/amgine.js` → function `sendOne` → search **`NegotiatedRateCodes`** (or `Snap Code`). Comment header: `// ── Negotiated rate codes / tour codes (Raymond, 2026-07-31) ──`.
- **Source: two columns on the LIVE GROUP MASTERSHEET (group row)** —
  - **`Snap Code/Contract Code`** → becomes `CorporateId` entries.
  - **`Tour Code`** → becomes `TourCode` entries.
- **Format (per column):** `"AA:DIS01, DL:DIS02"` — `AIRLINE:CODE` pairs, comma **or** semicolon separated. Parsed by `parseAirlineCodePairs()`.
- **No-op by default:** if both columns are blank on a group row, `BranchInfo` is omitted entirely from the payload — zero effect on any group that doesn't use this. Same safe pattern as `EmailSettings` / `BookingProfile`.
- **Attached at:** `const payload = { ... ...(hasNegotiatedRateCodes ? { BranchInfo: { AirConfig: { NegotiatedRateCodes: negotiatedRateCodes } } } : {}), ... }` — confirmed at the payload ROOT, matching Raymond's spec exactly.

### 12.3 Test result (2026-08-05)
- Test itinerary **276617** on branch **SNAPCODETEST01** sent AA/DIS01, DL/DIS02, DL tour code YYZNYC per Raymond's payload shape.
- JFK→LAX search showed **Corp Rate = N/A across the board.**
- **Raymond confirmed this is EXPECTED**, not a bug: placeholder/fake codes never price out — a real code has to be programmed against a real client on Amgine's side to actually show a rate or book. As long as the codes are visibly **coming through** on his end, that's sufficient for now.
- **Vera confirmed:** "As long as Ray sees them coming through then that should be good! For now." She'll program a real code with a real client later to verify actual pricing/booking behavior.
- **⚠️ Open note:** the SNAPCODETEST01 / itinerary 276617 test does not correspond to any group row in the LIVE GROUP MASTERSHEET (checked 2026-08-05 — `Snap Code/Contract Code` and `Tour Code` are blank on every row, no group ID contains "SNAP"). That test was likely fired directly against Amgine (Postman or similar), not through our Smartsheet pipeline. **Our code path itself has not yet been proven end-to-end with real data in a group row** — worth a real test (enter codes on an actual group row, fire a booking, confirm Raymond sees `NegotiatedRateCodes` on that itinerary) next time it's convenient.

### 12.3a Checking what a group sends (2026-11-13)
Read-only preview, nothing is booked: `POST /api/amgine {"__previewPayload": true, "groupId": "<GROUP ID>"}` (optionally `email` or `firstName`+`lastName`; `rowId` still works). Returns the exact payload, including `BranchInfo.AirConfig.NegotiatedRateCodes`. First real-data proof: MLTIMONJAN27ASEU (Monster X Games) sends AA CorporateId MON11 + TourCode N*IN7483US for slot 1, and slots 2-5 (UA/DL/AS/WN) the same way.

### 12.4 How to use it going forward
On any group's row in the LIVE GROUP MASTERSHEET, fill in:
- **`Snap Code/Contract Code`**: e.g. `AA:DIS01, DL:DIS02`
- **`Tour Code`**: e.g. `DL:YYZNYC`

Next booking sent for that group will automatically include `BranchInfo.AirConfig.NegotiatedRateCodes` built from those columns. No code change needed per client — just fill the columns.

---

## 13. PCC-CODE → NUMERIC-ID MAPPING (2026-08-05 to 2026-08-13)

### 13.1 The problem
Every `*PccId` field on a branch (FlightBookingPccId, TicketingPccId, etc. — see §14) is an **integer internal Amgine id**, not the PCC code itself. Raymond originally sent a Postman example with values `506`/`501` and no explanation of which PCC each belonged to.

### 13.2 Resolved via Amgine's own `GetPCCs` endpoint (confirmed 2026-08-13)
`GET https://app.amgine.ai/publicapi/api/tmc/116/TmcPcc?tmcId=116&isActive=true` returns every PCC's real numeric id. Confirmed mapping for Kensington's 8 PCCs:

| Code | Numeric id | Currency |
|---|---|---|
| VQ9G | 492 (booking) / **491 = VQ9G-Kensington-AUTH, a separate auth-only entry — see §13.3** | USD |
| SY90 | 501 | CAD |
| B3SG | 502 | USD |
| 1OEG | 503 | USD |
| W1AL | 504 | CAD |
| VB6L | 505 | USD |
| I5BA | 506 | CAD |
| B14G | 507 | USD |

Hardcoded as `KNOWN_PCC_IDS` in `api/create-branch.js` (search that exact string) — used as the fallback when `GetPCCs` itself can't be reached.

### 13.3 Bug found: VQ9G has TWO entries sharing the same identifier
`GetPCCs` returns id `491` (`VQ9G-Kensington-AUTH`, `isAuthenticator:true`, no booking queues) **and** id `492` (`VQ9G-Kensington-US`, the real booking PCC) — both with `identifier: "VQ9G"`. Naive `Array.find()` by identifier silently grabbed whichever came first (491, the auth-only one), which has no Success/Fail queues — this broke every VQ9G branch's queue setup until fixed.
**Fix (commit, 2026-08-13):** `findPcc()` in `create-branch.js` explicitly filters out `isAuthenticator:true` entries unless that's the only match.

---

## 14. FULL PCC / QUEUE / CONNECTOR ONBOARDING AUTOMATION (live since 2026-08-13)

Raymond's meeting summary (email to Vera, 2026-08-13) described three capabilities to build:
1. Retrieve/select PCCs configured in Amgine for profile read/shop/book.
2. Retrieve/select PCC/Queue numbers for PNR pass/fail.
3. Send air snap codes with each request (already done, §12).

All three are now wired automatically into `api/create-branch.js`'s `onboard()` function, running right after the existing `CreateBranch → CreatePolicyRule → CreatePolicyGroup` chain, no extra checkbox/step for the agent:

| Step | Endpoint | What it does |
|---|---|---|
| 1 | `GET /publicapi/api/tmc/116/TmcPcc?tmcId=116&isActive=true` (`GetPCCs`) | Validates the group's PCC(s) exist |
| 2 | `POST` same URL (`CreatePCCs`) | Creates a missing PCC (full record body — see `PCC_DEFAULTS` in code). **Queues left empty** — real Sabre queue numbers need Amgine/GDS admin setup first; we never invent them. |
| 3 | `GET /publicapi/api/tmc/116/TmcPcc/{id}?tmcId=116&id={id}` (`GetPCCsInfoQueue`) | Gets that PCC's `tmcPccQueues` array (queue `id`, `number`, `name`) |
| 4 | `PUT` same URL (`SavePCCsInfoQueue`) | Adds queues to an existing PCC — full-record PUT, not a partial patch. Rarely triggers; all 8 known PCCs already have queues. |
| 5 | `GET /publicapi/api/AccountDetails/fromTmc/116/0?tmcId=116&branchId=0` (`GetConnectors`) | Lists the 5 email connectors (see §15.2) |
| 6 | `PUT /publicapi/api/AccountDetails/{accountDetailsId}` (`SetConnector`) | Associates/disassociates a branch (by **numeric** branch id, not GUID) with a connector, via its `branchIds` array |

### 14.1 Where in the code
`api/create-branch.js`:
- Endpoint URL builders + `PCC_DEFAULTS`: search `getPCCsUrl`.
- Helper functions `getPCCs`, `createPCC`, `getPCCQueueInfo`, `savePCCQueues`, `getConnectors`, `associateConnector`, `disassociateConnector`, `fixBranchQueues`: all defined near the top of the file, right after `deepFind`.
- Wired into `onboard()`: search `Live PCC validate/create + queue wiring` for the PCC/queue block; search `SetConnector — associate the branch` for the connector block.

### 14.2 New Smartsheet columns (LIVE GROUP MASTERSHEET)
- **`PCC`** — converted from free text to a validated **picklist** (the 8 codes in §13.2 table).
- **`Email Country`** — picklist, `us` / `cad`. Drives which connector a branch uses (§15.2) AND (separately) the `BranchInfo.Notifications.CustomTripData.Country` field sent on every booking (§14.3).
- **`TravelerProfilePccId`, `TravelerProfileReadPccId`, `ProfilePccId`, `FlightSearchPccId`, `HotelSearchPccId`, `CarSearchPccId`, `FlightBookingPccId`, `HotelBookingPccId`, `CarBookingPccId`, `TicketingPccId`** — the 10 branch-level `*PccId` fields. Normally left blank (manual override only); auto-filled with the resolved number after onboarding, for visibility/proof of what was actually sent. **Profile-related** fields (`ProfilePccId`, `TravelerProfilePccId`, `TravelerProfileReadPccId`) resolve from `Profile PCC`; everything else resolves from `PCC` (mixing these up was a real bug, fixed 2026-08-15 — see commit history on `create-branch.js`).
- **`Success Queue ID Override`, `Fail Queue ID Override`** — TEXT_NUMBER, normally blank. Auto-filled with the actual queue id used. Type a specific numeric queue id here to force a specific queue instead of the automatic Success/Fail name-match (e.g. if a PCC ever has duplicate-named queues).

### 14.3 Email Country content flag (separate from the connector — don't confuse the two)
`BranchInfo.Notifications.CustomTripData.Country` (`"cad"` or `"us"`, defaults `"us"`) is sent on **every booking** — per Raymond, this controls **email content/wording**, not which address it's sent from. Built in `api/amgine.js` (search `CustomTripData`), merged into the same `BranchInfo` object as `NegotiatedRateCodes` so neither spread clobbers the other.

### 14.4 There is no true two-dropdown UI (and why)
Raymond originally described "two dropdowns — pick the PCC, then pick the queue for that PCC." Smartsheet **cannot** do a dropdown whose options dynamically change based on another column's value on the same row (no per-cell scripting layer, unlike Google Sheets Apps Script). What's built instead achieves the same real-world result: `PCC` is a real (static) dropdown; the queue is resolved automatically and shown via the override columns (§14.2), which double as a manual force-a-specific-queue mechanism. Confirmed with Raymond this is acceptable.

---

## 15. BUGS FOUND *AFTER* THE §14 IMPLEMENTATION SHIPPED (2026-08-19 to 2026-08-21) — important, read before assuming anything from §14 "just works"

### 15.1 `CreateBranch` silently ignores the queue-id fields — the real queue bug
Setting `travelerPnrSuccessQueueId`/`travelerPnrFailQueueId` directly in the `CreateBranch` payload (what §14 originally shipped with) **does not stick.** Confirmed by creating a branch with `PCC: SY90` (whose queue ids are 349/350) and immediately reading the branch back (`GET /publicapi/api/ServicedEntityBranch/{id}?id={id}`) — it showed **VQ9G's** queue ids (333/334) instead, i.e. the branch silently inherited the generic template's (`sourceSEBIDForNotificationRules` = branch 1687, VQ9G-based) default queue, regardless of what was sent at creation.
- This was initially misdiagnosed as "just a display label bug" (the Content Config page showed `[VQ9G-Kensington-US] Success (151-)` on an SY90 branch) — **it was not cosmetic; the underlying id really was wrong.**
- **Fix:** `fixBranchQueues()` — a required (not optional) step that runs right after every `CreateBranch` call succeeds: `GET` the branch back, then `PUT` the full record with the correct `travelerPnrSuccessQueueId`/`travelerPnrFailQueueId` forced in. Confirmed this actually sticks (re-read after the PUT shows the corrected ids), and confirmed on Amgine's own Content Config page the label corrects too (not just the number).
- **Any branch created between 2026-08-13 (when §14 first shipped) and 2026-08-21 (when this fix landed) may have the wrong queue baked in** and needs the same correction manually applied (see §16 for the pattern).

### 15.2 New branches auto-associate with the wrong email connector by default
Contradicts what Raymond said ("I've updated the generic branch so it is not associated to any email address") — empirically, every new branch was landing in the **USA** connector's `branchIds` list by default at creation, regardless of the group's actual `Email Country`. The 5 connectors (from `GetConnectors`):

| accountDetailsId | Address | Notes |
|---|---|---|
| 128 | `noreply@amgine.ai` | The old wrong default (before the fix below) |
| 139 | `canada@kensingtoncorporate.com` | |
| 140 | `usa@kensingtoncorporate.com` | The *new* default every branch was landing in |
| 141 | `concierge@kensingtoncorporate.com` | Not used by our automation |
| 143 | our own webhook (`/api/amgine`) | Every real branch should be in this one — separate from Email |

**Fix:** before associating the correct connector, the code now explicitly loops through every OTHER `notificationChannel: 'Email'` connector and disassociates the branch from it first (search `Strip the branch out of every OTHER email connector` in `create-branch.js`). Confirmed clean on both a CAD and a US test branch (branch shows up in exactly one connector's `branchIds`, never two).

### 15.3 There is no way to fix the queue/connector on an already-existing branch from Smartsheet
Both fixes above (§15.1, §15.2) only run at **branch creation time**. Nothing re-triggers them for a branch that already exists — the "already onboarded" guard prevents re-running the whole chain (which would also create a *second* duplicate branch, not fix the first). **Not yet built:** a lightweight, Smartsheet-triggerable "re-apply queue+connector fix to this existing branch" action. Today, fixing an old branch requires a manual one-off script (see §16 for the exact pattern used).

### 15.4 Branch address defaults to a US placeholder, not Kensington's real Toronto address
`api/create-branch.js` (~line 180-184, search `225 W 34th Street`) falls back to `225 W 34th Street, New York, NY, US` whenever a group row doesn't explicitly provide address fields — which is every real group, since address should be Kensington's own, not something staff types per client. **This is why every branch shows "New York" instead of Toronto/YTO like the manually-configured "Generic Branch."** Flagged by Colin Braganza (Amgine) 2026-08-24 (question E). **Not yet fixed** — the fix is simply swapping the fallback to Kensington's real address (`2 Queen St E, Toronto, ON, M5C 3G7, CA` — already used correctly in `PCC_DEFAULTS` for PCC creation, just not for branch creation).

---

## 16. REAL (PRE-FIX) BRANCHES MANUALLY CORRECTED — 2026-08-21

The §15.1/§15.2 bugs affected any branch created 2026-08-13 to 2026-08-21. Found by auditing every branch in connector 128's/140's `branchIds` list against real (non-test) group names in the LIVE GROUP MASTERSHEET.

- **`VQ9GPANOCT26DFW`** (numeric branch id **1965**, guid `ce1b98ba-d3de-4a0a-b9af-8332e53ce131`) — a real client (Pancreatic Cancer Action Network) booking (Cheryl Day, itinerary 284517) was confirmed sent from `noreply@amgine.ai` instead of Kensington's address. **Manually corrected**: disassociated from connector 128, associated with connector 140 (USA); queue confirmed already correct (VQ9G's own 333/334 — coincidentally right since this branch's actual PCC is VQ9G).
- **`SY90WOLSEP26LAX`** (Wolseley, real client) — flagged as needing the same check/fix; **not yet confirmed fixed** at last check.
- **`VQ9GPANOCT26DFW` id 1964** — a second, separate, older branch sharing the same name (duplicate-creation leftover). **Not the one actually in use** — the group row's `Amgine Branch GUID` points at 1965, not 1964. Left alone; likely safe to ignore or eventually clean up.
- **How to find a branch's numeric id from its GUID/name** (needed for any manual connector/queue fix — there is no Amgine admin UI page that shows this, only the API): `GET https://app.amgine.ai/publicapi/api/ServicedEntityBranch?tmcId=116&page={n}&pageNumber={n}&pageSize=100` is a **paginated** list of every branch (`{ items: [...], paging: {...} }`) — scan pages for a matching `guid` or `name`. (This was built as a temp debug endpoint each time, then removed — search the git log for `testFindBranch`/`testFindByGuid` to see the exact pattern if you need to rebuild it.)

**⚠️ Not yet done: a full sweep.** Only the branches surfaced by an actual real booking or by spot-checking were fixed. A systematic audit (list every connector-128/140-stuck branch, cross-reference against real Group IDs in the master sheet, fix each) has not been completed — the one-off audit in this session found 92 stuck branches, all but 2-3 of which were obvious test/demo junk.

**⚠️ CORRECTION (2026-08-26) — the "id 1965 is the plain-name one" claim above was wrong.** Re-checked directly against Amgine: id **1964** has the plain name `VQ9GPANOCT26DFW` and has **zero queues configured** (`travelerPnrSuccessQueueId`/`FailQueueId` both `null`) — it's the broken leftover. Id **1965** is actually named `VQ9GPANOCT26DFW 1784230830229` (WITH the timestamp suffix) and has VQ9G's real working queues (333/334) — it's the one the group row is correctly linked to (guid `ce1b98ba-d3de-4a0a-b9af-8332e53ce131`) and the one actually in use. The naming convention ("plain name = keep, numbered = disable") that Vera assumed is **not a reliable rule** — see §19 for why duplicates happen and §21 for the full re-investigation. Always check queue config + `isActive`, never just the name shape.

---

## 17. OTHER BUGS FOUND & FIXED THIS SESSION (unrelated to §13-§16, found while investigating adjacent issues)

### 17.1 Every form submission silently failed to mirror to the LIVE GROUP MASTERSHEET
`api/submit.js`'s hardcoded `MASTER.completed` column id (`4048986209292164`) no longer matched a real column (it was recreated at some point, getting a new id). Smartsheet rejects the **entire row** if any single column id in the payload is invalid — so this one stale id silently broke the mirror-to-master step for **every** group-form submission, for an unknown period of time. The intake row still saved fine (that's a separate write), so nobody noticed anything was wrong except that the master sheet and its Group ID auto-assignment/notification pipeline never saw those submissions.
- **Fixed:** updated to the correct current id (`7249103084097412`), including the matching key in the `MASTER_TO_AGENT` mirror map (KC Agent Groups sheet).
- **Real-world impact found:** at least two genuinely-missed real client submissions (Subaru Canada — Danielle Trottier, Jennifer Wedley) were stuck on the intake sheet with no Group ID and no master row. Manually created their master rows (blank Group ID, same pattern the automatic mirror would have used) — someone still needs to assign them real Group IDs.
- **Root lesson:** `submit.js`, `create-branch.js`, and any other file with a hardcoded Smartsheet column id map should have those ids spot-checked occasionally — Smartsheet columns silently deleted/recreated (even by intent, e.g. converting a column type) get a new id with no warning, and any hardcoded old id just silently drops that one field (or, worse, breaks the whole write) from then on.

### 17.2 Stale hardcoded Amgine workspace GUID
`api/amgine.js`'s `AMGINE_WORKSPACE_GUID` fallback constant (used to build the Agent Experience link when Amgine's webhook doesn't supply its own `WorkspaceGuid`) was outdated (`8f4a9dd8-d0c9-49cd-aded-000485f5deae`), producing wrong agent-app links. **Fixed** — updated to the correct value (`963f7455-194e-4ecb-b92e-a5122730f18f`). Confirmed nothing overrides this via a Vercel env var of the same name (checked — not present), so the code fallback is what's actually in effect.

### 17.3 Smartsheet "duplicate branch" symptom — usually just test-session residue, not a pipeline bug
If you see two branches for the same Group ID (one plain name, one with a timestamp suffix), check whether it's really a pipeline bug first: the normal "Create Amgine Branch" checkbox flow has a guard that blocks re-onboarding an already-onboarded group (Branch GUID must be blank), so duplicates from that path shouldn't happen. Duplicates usually come from someone (often Nehman, testing) calling `/api/create-branch` **directly** multiple times for the same Group ID, bypassing that guard — each call that finds the name already taken auto-retries with a timestamp suffix (intentional collision-avoidance, not a bug). Always check the group row's `Amgine Branch GUID` to see which one is actually linked/in-use before assuming both matter.

---

## 18a. FULL PIPELINE TEST — 2026-08-24 (confirms §14/§15 fixes work end-to-end)

Ran a complete real test: new group → onboard via the **actual checkbox-webhook path** (not the manual form) → traveller added → Ready to Book → instant booking. All confirmed working:
- Branch created, PCC `VQ9G` resolved to numeric `492`, queues auto-corrected to `333`/`334` (the §15.1 fix holds).
- Traveller booked automatically the instant "Ready to Book" was checked — itinerary created, status "Ready — agent to action", Agent App link generated. No Power Automate polling delay involved (this is the instant-webhook path, separate from PA).
- **Email Country → connector routing confirmed correct on the real pipeline**: a group with `Email Country = cad`, onboarded via the checkbox (simulated the exact webhook event Smartsheet sends), landed in the `canada@kensingtoncorporate.com` connector — the §15.2 fix holds for the path that actually matters.

**New finding — low priority, explicitly not worth fixing per Nehman (2026-08-24):** the *manual* `/api/create-branch` direct-POST path (what `branch-request.html`'s form uses, also reachable via Postman/manual testing) has **no way to set Email Country at all** — it only reads `body.emailCountry`, which the form never sends and which has no row-lookup fallback (unlike the checkbox path, which reads `Email Country` off the group row via `handleGroupWebhook`'s `val()` helper). Any branch onboarded through the manual form always defaults to the USA connector, regardless of the group's actual `Email Country` setting. **Not a real-world problem** — the checkbox path is the one actually used for real client onboarding — but worth knowing this if `branch-request.html` is ever relied on for a real Canadian client instead of the checkbox.

Test artifacts (`PIPETEST0824`, `PIPETEST0824CAD`, `PIPETEST0824CAD2` group rows + traveller row) were cleaned up from Smartsheet after. The 3 Amgine test branches created (ids `2257`, `2258`, `2259`) still exist on Amgine's side — no delete capability built, same as the existing test-branch junk noted in §16.

---

## 18. OPEN ITEMS (as of 2026-08-24)

1. ~~**Branch address defaults to NYC instead of Toronto** (§15.4)~~ — **FIXED 2026-08-24.** Address fallback in `create-branch.js` now reuses `PCC_DEFAULTS` (Kensington's real Toronto address) instead of the hardcoded `225 W 34th Street` placeholder. Verified live: a fresh branch onboarded via the real checkbox path, no address supplied, correctly came back `city: Toronto, country: CA`.
2. **No way to re-apply the queue/connector fix to an existing branch from Smartsheet** (§15.3) — would need a small dedicated trigger; currently manual one-off scripts only.
3. **Full sweep of pre-2026-08-21 branches not completed** (§16) — only spot-checked ones are confirmed fixed.
4. **`PSGR SECURITY DATA REQUIRED PLEASE UPDATE AND RETRY`** — appeared multiple times in a real booking's request history (Cheryl Day, itinerary 284517) during `EndTransaction`, retried automatically and the booking ultimately completed successfully (`PNR WGAMQS`, `Flight Booking Process Completed!`). Not yet understood whether this is expected noise or worth asking Raymond about if it ever blocks a booking outright instead of just retrying.
5. **Colin Braganza's question F** (2026-08-24): whether Kensington's own team can self-serve edit/delete/clean up branches directly in Amgine's admin UI without needing Amgine's help each time — purely a question about Amgine's tool/permissions, not something in our code. Unanswered as of this writing.
6. **CreatePNR failures on specific branches** (§10.3, from July) — never fully resolved; last known conclusion was a GDS/PCC provisioning issue on Amgine's side, not our payload. Not retested recently.
7. **`SY90WOLSEP26LAX` (Wolseley)** — flagged in §16 as needing the same connector check as `VQ9GPANOCT26DFW`; confirm and fix if needed.

---

## 19. ROOT CAUSE OF RECURRING DUPLICATE BRANCHES — FOUND AND FIXED (2026-08-26)

### 19.1 The mechanism
The **webhook** onboarding path (`handleGroupWebhook` in `create-branch.js`) has always correctly guarded against re-onboarding: it only processes a row if its `Amgine Branch GUID` is blank. The **direct-POST** path (`branch-request.html` / manual API calls / Postman) had **no such guard at all** — it would run the full `CreateBranch` chain regardless of whether that `groupId` was already onboarded.

Consequence: any duplicate submission for an already-onboarded group (double-click on the form, a resubmit "just in case," a retried call) silently:
1. Created a **second branch** in Amgine with the same intended name → CreateBranch's own name-collision handling forced a retry with a `Date.now()` timestamp suffix appended (hence names like `VQ9GNTAOCT26PHX 1787339826356`)
2. **Overwrote the group row's `Amgine Branch GUID`** to point at this brand-new duplicate, silently orphaning the original — with no warning, no error, nothing in the response to flag it happened

This is the real explanation for the recurring "why do these branches keep doubling up" pattern (previously misdiagnosed in §17.3 as just manual test residue) — two real incidents hit this in the same week (§21).

### 19.2 The fix (commit `f8be65a`)
Added the same guard to the direct-POST path: before calling `onboard()`, look up the group row by `groupId`; if it already has a non-blank `Amgine Branch GUID`, refuse with `409` and return the existing GUID instead of creating anything:
```json
{"error":"Group \"X\" is already onboarded (Branch GUID ... already set on its row) — refusing to create a duplicate branch.","existingBranchGuid":"..."}
```
**Verified live**: re-tested against `VQ9GNTAOCT26PHX` (already onboarded) — correctly blocked, no duplicate created. (First verification attempt raced the Vercel deploy and hit stale code, creating one more accidental stray branch — id `2305` — which was found and deactivated immediately after; not a flaw in the fix itself, just a timing mistake in how it was tested.)

### 19.3 Also fixed the same day: silent write-back failures (commit `779e8ae`)
Separately, Smartsheet was observed throwing **transient `errorCode 4003` ("Access Denied")** on otherwise-valid, correctly-authorized requests — confirmed reproducible (same call fails then succeeds seconds later with zero changes). If this hit *during* the write-back step right after a branch was created, the branch existed in Amgine but the GUID never made it onto the sheet — leaving that row looking "not yet onboarded" and eligible to be re-onboarded on the next trigger, which is a second way to get a duplicate.
- **Fix**: added `ssRetry()` — retries the sheet fetch/write with backoff (up to 4 attempts) before giving up. If the full write-back still fails after retries, falls back to a minimal write (just the Branch GUID + a loud `⚠` warning in the status column) so the row is never left silently un-onboarded.
- Applied to both the webhook path and the direct-POST path's group-row lookup/write-back.
- **Verified live**: re-ran a full onboarding test after this shipped — completed with zero manual intervention (previously required a manual fix after hitting the transient error mid-test).

### 19.4 Also removed: a duplicate webhook registration
Two separate Smartsheet webhooks named "Amgine branch onboarding" were both registered against the LIVE GROUP MASTERSHEET, both pointing at `/api/create-branch` (ids `395926712936324` and `6201348107593604`). Both fired on a single checkbox tick, doubling Amgine API load per trigger and doubling the odds of hitting the §19.3 race. Deleted the older/unmaintained one (`395926712936324`); kept `6201348107593604`.

---

## 20. REAL BRANCHES FOUND AND REPAIRED — 2026-08-26/27

### 20.1 `VQ9GPANOCT26DFW` (Pancreatic Cancer Action Network) — re-investigated, see correction in §16
Group row confirmed correctly linked to branch **1965** (guid `ce1b98ba-...`, the one with working queues 333/334) — **no relink needed**, the original 2026-08-21 fix held. What actually needed fixing was two travellers whose bookings had no `BookingProfile` attached (flagged by Raymond: itineraries `286185`/`286186`/`286187` — "Does not contain a profile"):
- **Connie Stegora** (row `5136058717175684`): old itinerary `286186` (broken) → resent → new itinerary **`286815`**
- **Kimberly McMullen** (row `138653714218884`): old itinerary `286185` (broken, and its Itinerary-ID column was stale/mismatched vs its own Link column — a minor but harmless leftover from Raymond's own manual resend) → resent → new itinerary **`286817`**
- Group row confirmed to already have real `Company Profile ID` (`213953538`) and `Group Profile ID` (`946172509`) set, so `BookingProfile` should now build correctly on resend — **not independently confirmed on the real PNR**, just confirmed the payload shape is right and the resend succeeded end-to-end.

### 20.2 `VQ9GNTAOCT26PHX` (National Tactical Officers Association) — real disabled-branch incident
Justin Marshall's booking (itinerary `286900`) went to **Suspense**. Investigation found the group row was linked to branch **2250** (`VQ9GNTAOCT26PHX 1787339826356`) which was **`isActive: false`** — disabled on Amgine's side. The actually-active, correctly-configured branch (**2249**, plain name `VQ9GNTAOCT26PHX`, same PCC/queues) existed but wasn't linked to anything.
- **Fix**: repointed the group row's `Amgine Branch GUID` to `1e05aa73-b9e5-49b5-aae2-b108e7b8d537` (branch `2249`).
- **Resent** Justin Marshall's booking (row `7534718708481924`): old itinerary `286900` (suspended) → new itinerary **`286911`**.
- This branch pair was created **2026-08-26 at 19:33 UTC** — well after the §19 guard fix went live (~13:36 UTC same day) — so this specific incident predates the fix or was created by a different path than the one patched. Worth checking Vercel logs around that timestamp if it recurs, to confirm whether it was direct-POST (should now be blocked) or something else.

### 20.3 The real lesson from both incidents
**"Plain name vs numbered suffix" is not a reliable signal for which branch is correct.** In the PAN case, the *suffixed* branch was the good one. In the NTA case, the *plain* one was. The only reliable check is: **is it `isActive`, and does it have real queue ids set?** Both incidents were diagnosed the same way — pull all branches matching the group name, compare `isActive`/queues/PCC/connector side by side, cross-reference against what the Smartsheet group row's `Amgine Branch GUID` actually points to.

---

## 21. PE EMAILS CUSTOM FIELD — SABRE PNR EMAIL FIX (Raymond, 2026-08-26/27)

### 21.1 The problem
Vera reported: the traveller's email reaches Amgine fine (confirmed — `GuestFieldSnapshots` has sent `{FieldName:'Email', Data:t.email}` correctly since the 2026-07 fix, §10.5) but **doesn't end up written into the actual Sabre PNR's native "PE" (Passenger Email) field** once the reservation books. Real consequence: airline/GDS-side systems and anyone pulling the raw PNR directly have no traveller contact info on the actual reservation.

### 21.2 The fix
Raymond added a branch-level **Custom Field** named `"PE Emails"` and asked us to populate it ourselves; his backend maps it into the real PNR. Format (his example): `"PE" + delimiter + email + delimiter`, multiple travellers tethered with `[|]` (not used in practice — we only ever send one traveller per request).

**Shipped in `api/amgine.js` (commit `8d6e4f1`)**, inside `TravelerInformation[0]`, sibling to `GuestSettings`/`BookingProfile`:
```js
...(t.email ? { CustomFields: [{ Name: 'PE Emails', Data: `PE\\${t.email}\\` }] } : {}),
```
Produces e.g. `"PE\nehman.rahimi@kensingtoncorporate.com\"`.

**⚠️ Delimiter note**: Raymond's emailed example rendered the delimiter as **`¥`** (yen sign) — judged to almost certainly be a `\` (backslash) mangled by font/locale rendering, not literal. **Confirmed correct** — verified via a live test (itinerary `287048`, row `8676367404760964`, kept intentionally for reference): the Custom Fields panel in Agent Experience shows exactly `PE\nehman.rahimi@kensingtoncorporate.com\`, matching what we sent byte-for-byte.

### 21.3 What's still unconfirmed
The Custom Field is confirmed **received and stored correctly** by Amgine. Whether it actually propagates into the real Sabre PNR's native PE field once a booking completes has **not** been independently verified (no visibility into the raw GDS record from our side) — ask Raymond to confirm on a completed booking, or check via whatever tool shows the actual PNR.

### 21.4 No new Smartsheet column needed
The field is built entirely from the traveller's existing `Email` column — fully automatic, nothing for agents to fill in separately.

---

## 22. NOTIFICATIONS-NOT-RECEIVED — NOT OUR SIDE (2026-08-26)

Vera also reported two other things in the same round of feedback:
1. **PNR-creation notification not reaching Kensington's inbox** — nothing in our payload triggers or configures this at all; it's entirely Amgine's internal notification engine. Raymond's own response ("I think it's already set up that way") didn't resolve it — still open, not actionable on our side until he investigates further.
2. Separately, Raymond asked Vera for **the list of branches + their configured `Email Country`** so he could consider hardcoding email routing manually per branch instead of relying on our dynamic country-driven connector logic — see §23 for what that pull revealed.

---

## 23. DATA FINDING: `Email Country` IS BLANK ON MOST REAL GROUPS (2026-08-26)

Pulled the full LIVE GROUP MASTERSHEET to answer Raymond's request above. Finding: **only ~5 of ~28 real groups have `Email Country` filled in at all** — everything else is blank. The code defaults blank/unrecognized values to `"us"`:
```js
const emailCountry = norm(inp.emailCountry).toLowerCase() === 'cad' ? 'cad' : 'us';
```
This is defensible logic, but it means **every group where nobody filled in the field silently got the USA connector at onboarding**, regardless of the client's actual country. If any of those blank groups are genuinely Canadian, they've been sending from the wrong address the whole time — not because the connector logic is broken, but because the *input* driving it was never set. This is a workflow/data-entry gap, not a code bug.

Also found a typo: `VQ9GNTAOCT26PHX` had `Email Country = "usd"` (should be `"us"`) — harmless functionally (still defaults to `us` either way) but noted.

**Decision (Nehman, 2026-08-26): not being retroactively fixed.** The logic is already correct for every *future* group — as long as the Email Country dropdown is set to `us`/`cad` at onboarding time, routing works correctly automatically. No further action needed unless someone chooses to audit the existing blank groups later.

---

## 24. (superseded — see §28 for the current open-items list)

Kept for history: as of 2026-08-27 the open items were the same white-labeling/PE-field/notification/PSGR/Colin's-question/Wolseley items now listed in §28, plus the duplicate-branch-timing question (resolved — see §27.3) and the Email-Country data gap (§23, still deliberately not retro-fixed).

---

## 25. TRAVELLER MASTERSHEET COLUMN CLEANUP — DEPARTURE AIRPORT MERGE (2026-09-01)

### 25.1 What was found
The Traveller MasterSheet had **three separate departure-related columns**, only one of which was actually used:
- `Departure City` — 288 real values across the sheet (IATA codes, city names, and `"X -> Y"` round-trip strings) — this is what the code actually read from (`depTrip` fallback) and what agents had been typing into.
- `Departure Airport (IATA)` — **completely empty**, 0 rows, across the whole sheet.
- `Departure Airport` — a second, separately-added column, also **completely empty**. (A `Return Airport` column exists too, also empty — not touched, flagged in §28.)

### 25.2 What was done
1. Deleted `Departure Airport (IATA)` (empty, no data lost).
2. Deleted the other unused empty `Departure Airport` (empty, no data lost).
3. Renamed `Departure City` → **`Departure Airport`** (kept all 288 existing values).
4. Updated `api/amgine.js` (commit `97a68ec`) so both `depIATA` and the `depTrip` fallback read from the single merged `Departure Airport` column instead of two separate ones.

**Verified live**: booked a test traveller with `Departure Airport = "YYZ -> LAX"` → correctly parsed to `origin: YYZ, dest: LAX` (itinerary `288973`).

### 25.3 Column reference update
Anywhere that used to say `Departure City` or `Departure Airport (IATA)` — including in Smartsheet reports, filters, or automations outside this repo — now needs to reference **`Departure Airport`** instead. The column ID itself (`4882088347340676`) did NOT change, only the title — so anything referencing it by ID (not title) is unaffected.

---

## 26. AGENT-EXPERIENCE "AI TIMER" / EDIT-MODE TIMEOUT — SOLVED WITHOUT A CODE CHANGE (2026-08-28/09-01)

### 26.1 The symptom (Vera, 2026-08-28)
Loading several bookings in quickly, by about the 3rd one Vera could no longer get into **Edit mode** in Agent Experience. Also asked Raymond to re-enable/unlock itineraries `287645`/`287646`.

### 26.2 Raymond's diagnosis and suggested fix
Traced it to **empty `Intent.Nodes`** — when a booking has no flight intent at all, something on Amgine's side (an "AI timer") eventually times out and locks the itinerary out of Edit mode. His suggested fix: when there's no real intent, send a **hardcoded placeholder** flight node so the system "has something":
```json
"Intent": { "Nodes": [{ "Flight": { "From": "YYZ", "To": "JFK", "DepartureDate": "2027-02-10T00:00:00" } }] }
```

### 26.3 Kensington's actual decision — use real data instead of a placeholder
Rather than send fake placeholder data, the call was made to instead **always send real Intent data** by ensuring three existing traveller-row fields are filled in before booking:
1. **Departure Airport** (the merged column from §25 — supports a single code or an `"X -> Y"` round-trip string)
2. **Departure Date**
3. **Return Date**

**This required zero code changes** — `sendOne()` in `api/amgine.js` already builds real `Intent.Nodes` from exactly these three fields (has since the Intent-only feature was built):
```js
const origin = toIATA(t.depIATA) || toIATA(t.depTrip.split(/->|→|—|-/)[0] || t.depTrip);
const dest = toIATA(t.arrIATA) || toIATA(t.depTrip.split(/->|→|—|-/)[1] || '') || toIATA(t.retTrip);
if (origin && dest && toISODate(t.depDate)) intentNodes.push({ Flight: { From: origin, To: dest, DepartureDate: toISODate(t.depDate), stops: ['NonStop'] } });
if (origin && dest && toISODate(t.retDate)) intentNodes.push({ Flight: { From: dest, To: origin, DepartureDate: toISODate(t.retDate), stops: ['NonStop'] } });
```
**Verified live end-to-end** (itinerary `288974`): filled `Departure Airport = "YYZ -> JFK"`, `Departure Date`, `Return Date` on a test row → response came back `flightLegs: 2` — confirming BOTH the outbound and return legs built correctly as real `Intent.Nodes`, matching Raymond's example shape exactly but with genuine trip data instead of a placeholder.

**Why this is better than Raymond's suggestion**: it solves the same timeout problem while sending Amgine an accurate itinerary instead of fake YYZ→JFK data on every booking that happens to lack intent.

---

## 27. ROOT CAUSE OF "INTENT NOT GOING THROUGH" (Vera, 2026-09-01)

### 27.1 The report
After being told about §26's fix, Vera tried it and reported back "intent not going through."

### 27.2 What was actually found
Checked her most recently-modified real traveller rows directly (e.g. Marcel Maiolo / `VQ9GMONSEP26YVR`, Virgil & Amie Nelson / `VQ9GMONFEB27CUN`). **`Departure Airport` was filled in correctly** (`YYZ -> YVR`, `DFW`) — but **`Departure Date` and `Return Date` were both completely blank** on every one of them.

Since `intentNodes.push()` requires `origin && dest && toISODate(depDate)` to be truthy, a blank date means `toISODate('')` returns nothing usable (confirmed in code — no regex matches an empty string, and `Date.parse('')` is `NaN`), so **zero Intent nodes get built** even with a perfectly good airport value. This is not a bug — it's the three-fields requirement from §26.3 not being fully met; only 1 of 3 fields was filled in.

### 27.3 What to tell Vera / the team
**All 3 fields need to be filled in, not just Departure Airport** — Departure Date and Return Date are required too, or Intent stays empty and the original Agent-Experience timeout risk (§26) comes right back. This is a data-entry habit to build, not something for us to fix in code — the code has been correctly requiring real dates all along (by design — blank dates were the intentional signal for "let the traveller build their own trip in JENi" before this timeout issue came up).

---

## 29. DEPARTURE/RETURN TIME FALLBACK — REAL FIX FOR "INTENT NOT GOING THROUGH" (2026-09-01)

### 29.1 The actual root cause (not what §27 first assumed)
§27 diagnosed the symptom (blank dates → no Intent) but the deeper cause is: **agents have been typing the real date into `Departure Time` / `Return Time` instead of `Departure Date` / `Return Date`** — confirmed directly from a Teams conversation with Vera ("why is it going under departure time and return time the dates"). The column names are genuinely confusing (`Departure Time` sounds like it should hold a time-of-day, not a date), so this is a natural mistake, not carelessness.

### 29.2 The fix (commit `ec42056`)
Rather than force a data-entry habit change, the code now falls back to the Time columns automatically:
```js
depDate: M.val(mrow, 'Departure Date') || M.val(mrow, 'Departure Time'),
retDate: M.val(mrow, 'Return Date') || M.val(mrow, 'Return Time'),
```
Whichever column actually has the date in it gets used — no more "wrong column" failure mode.

### 29.3 Bonus: "morning/afternoon/evening" text doesn't break anything
Vera asked whether the system could detect and strip words like "morning"/"afternoon"/"evening" that get typed alongside the date in the Time columns (e.g. `"2027-03-01 morning"`). **No change needed** — `toISODate()`'s regex already searches for a date pattern anywhere in the string and ignores everything else, so trailing time-of-day words are automatically harmless. **Verified live**: booked a test row with `"2027-03-01 morning"` / `"2027-03-08 evening"` in the Time columns → correctly built both flight legs (itinerary `289098`).

### 29.4 The 3 fields required for Intent to send (final, simple answer)
1. **Departure Airport** (single code or `"X -> Y"` round-trip string)
2. **Departure Date** (or **Departure Time** — either column works now)
3. **Return Date** (or **Return Time** — either column works now)

If any of the 3 (accounting for the fallback) is blank, `Intent.Nodes` stays empty and the Agent-Experience timeout risk from §26 applies.

### 29.5 ⚠️ Process lesson: cleaning up a test itinerary requires TWO steps, not one
Deleting a test row from Smartsheet does **not** remove the itinerary from Amgine — the itinerary already exists independently once a booking request has been sent. Itinerary `289098` (the test above) was left visible in Agent Experience — potentially client-visible — because only the Smartsheet row was deleted, not the itinerary itself.
- **We have no API-based way to cancel/decline an itinerary** — nothing in `amgine.js` calls a cancel/decline endpoint; the only itinerary-state changes we've ever built are *receiving* status via webhook, not *sending* a cancel.
- **Correct cleanup for any future test booking**: delete the Smartsheet row AND manually click **"Decline Itinerary"** in Agent Experience for that itinerary. Going forward, always do both.
- **Not yet built, worth considering**: an actual "cancel/decline itinerary" API call, if Amgine's public API exposes one — would need to ask Raymond whether such an endpoint exists before assuming it does.

---

## 31. IntentOnly SET TO FALSE — TIMEOUT STILL RECURRING WITH REAL INTENT (2026-09-01)

### 31.1 The report
Even after §29's fix (real Intent.Nodes being sent via the Departure/Return Time fallback), Vera reported a booking **still timed out** in Agent Experience.

### 31.2 Raymond's fix
`IntentOnly` had been hardcoded `true` since the original Intent-only decision (§2, 2026-07-06) — meant "traveller builds their own trip in JENi, don't rely on what we send." Raymond's diagnosis: even with real `Intent.Nodes` present, `IntentOnly: true` was still causing the timeout on some itineraries. His fix: **set `IntentOnly` to `false`** so Amgine actually fetches/uses the Intent we send (still editable afterward in Edit Mode) instead of continuing to defer to the traveller.

### 31.3 Shipped (commit `7a88c14`)
```js
Intent: { Nodes: intentNodes }, IntentOnly: false, ...flow,
```
**Tested live**: booked with real airport + dates → itinerary `289151`, `flightLegs: 2`, no errors, `IntentOnly: false` in the payload.

### 31.4 ⚠️ Not yet confirmed to actually fix the timeout
A single successful test booking does **not** prove the timeout is gone — Vera's original reports describe it happening after several bookings accumulate, or after some elapsed time, not on the very first request. **Needs real-world observation over the next batch of real bookings** before calling this closed. If it recurs even with `IntentOnly: false` and real Intent data both in place, that's a genuinely new, deeper issue on Amgine's side that would need to go back to Raymond.

### 31.5 Test-cleanup lesson applied (per §29.5) — but not finished
Itinerary `289151` had its Smartsheet row deleted, but per §29.5 it **still needs a manual "Decline Itinerary" click in Agent Experience** — not yet confirmed done. Same outstanding action as itinerary `289098`.

---

## 32. OPEN ITEMS (as of 2026-09-01, updated again)

1. **White-labeling JENi** — training call happened 2026-08-26. Real per-branch fields exist in Amgine's schema already (`EnableWhiteLabel`, `WhiteLabelMode`, `WhiteLabelTravelFormUrl`, `WhiteLabelWelcomeMessage`) plus a dedicated **"White Label Config"** page in the branch admin sidebar. **Not yet spec'd**: whether `WhiteLabelTravelFormUrl` needs to be a page *we* host (a real, small build — a Kensington-branded landing page on Vercel) or something Amgine hosts and just skins with our branding. Also unclear whether it goes on the generic template branch (`1687`) so all future branches inherit it automatically, or needs setting per-branch. **Waiting on Raymond's answer before any code is written.**
2. **PE Emails field** — confirmed received correctly by Amgine (§21.3); NOT yet confirmed to actually populate the real Sabre PNR. Needs Raymond or a completed-booking check.
3. **PNR-creation notification to inbox** — still not reaching Kensington's inbox; Raymond hasn't resolved it, not actionable on our side (§22).
4. **`PSGR SECURITY DATA REQUIRED PLEASE UPDATE AND RETRY`** — still unexplained (carried over from §18, no new information).
5. **Colin Braganza's question F** (self-serve branch editing in Amgine's UI) — still unanswered, purely Amgine's side.
6. **`SY90WOLSEP26LAX` (Wolseley)** — still flagged from §16, never explicitly reconfirmed.
7. **Email Country blank on ~23 real groups** (§23) — deliberately not being retroactively fixed per Nehman's call; flagged here only so it isn't rediscovered as "new" later.
8. **Empty, unused `Return Airport` column on the Traveller MasterSheet** (§25.1) — not touched during the §25 cleanup since it wasn't explicitly in scope; may be worth folding into `Return Trip/City` the same way if it's confirmed to be dead the same way the departure duplicates were.
9. **Whether the 2026-08-26 19:33 UTC `VQ9GNTAOCT26PHX` duplicate (§20.2) predates the §19 guard fix or slipped through a different path** — no recurrence since, treat as resolved unless it happens again.
10. **Test itineraries `289098` AND `289151`** — both need manual "Decline Itinerary" in Agent Experience (§29.5/§31.5), potentially client-visible. Not yet confirmed done.
11. **No cancel/decline API exists in our code** (§29.5) — worth asking Raymond if one exists on Amgine's side so future test cleanup can be done in one step instead of two.
12. **Real audit finding (2026-09-01, not yet acted on)**: pulled every traveller row for `VQ9GNTAOCT26PHX` — most (Patrick Doering, Brandyn Barrowcliff, Michael Clyde, Morgan Krumeich, Hunter Pollock, Andrea Potter, Shane Rogers, Trenton Roth, Cornelia Anna Maria Langeveld, Kameron Evans) are missing Airport/Dep-date/Ret-date entirely (never booked yet) — expected, they're not ready. But **Aaron Bowles** (itinerary `287518`, already "Sent to traveler (agent approved)") and **Justin Marshall** (itinerary `286911`, already "Booked") are ALSO currently missing this data on the sheet despite having gone through — meaning either they booked successfully via agent-built options without needing Intent (normal, pre-Intent-only-style booking) or their Intent was empty when sent. Not urgent (both already booked), but worth a quick check if either shows Edit-mode lockup (§26) later.
13. **§31.4 — IntentOnly:false is NOT yet confirmed to fix the recurring timeout.** This is the single most important open item right now — needs Vera/the team to report back after several more real bookings whether the Edit-mode lockup still happens. If it does, escalate back to Raymond; this may be a deeper issue than either the missing-Intent or IntentOnly settings alone.

---

## 33. STUCK "PROCESSING"/"SUSPENSE" ON A HEALTHY BRANCH — LIKELY AMGINE-SIDE (2026-09-01)

### 33.1 The report
Vera: sent 11 real quotes to clients for approval, none had come back yet, got paranoid and ran her own test booking to confirm emails were actually going out. That test itinerary (`289546`) got stuck on **"Processing"** and wouldn't change. A second one (`289527`) showed **"Suspense"**. Both belong to group `VQ9GMONFEB27CUN`. Her own read: "I think Amgine is down."

### 33.2 What was checked
Pulled the branch (`VQ9GMONFEB27CUN`, guid `3a71d5a4-16c7-446f-99d2-5425c38b4cac`, Amgine id `2314`) directly:
```json
{"isActive":true,"travelerPnrSuccessQueueId":333,"travelerPnrFailQueueId":334,"flightBookingPcc":"VQ9G","currentConnector":"Usa@kensingtoncorporate.com"}
```
**Completely healthy** — active, correct VQ9G queues, correct connector. This rules out the "wrong/disabled branch" class of bug that hit VQ9GPANOCT26DFW (§20.1) and VQ9GNTAOCT26PHX (§20.2) — nothing misconfigured on our side for this branch.

### 33.3 Conclusion
With branch config confirmed clean, a itinerary stuck indefinitely on "Processing" (never resolving) or landing in "Suspense" points to something on **Amgine's own processing/GDS side** — their system load, a GDS outage, or an internal queue backup — not our payload or branch setup. Matches Vera's own suspicion.

### 33.4 What we can't check — email delivery to real clients
Vera separately asked us to confirm whether emails actually went out for the 11 real "Agent Approved" quotes. **We have no way to check this** — there's no API access to Amgine's email-delivery logs from our side. The only way to confirm is the **"Request History"** tab in Agent Experience, checked manually per itinerary, by someone with Agent Experience access (same limitation as §22's PNR-notification issue). The actual list of 11 itinerary IDs wasn't available to check individually (referenced in a table that didn't come through) — if this recurs, get the itinerary IDs directly so branch/queue health can at least be spot-checked per one (though that still won't confirm email delivery itself).

---

## 34. GOT A NEW COLUMN: KNOWN TRAVELER NUMBER FIXED (2026-09-15)

Task-list item ("format for known traveller/nexus to go into Amgine") turned out to be a one-line fix, no Raymond needed. `api/amgine.js` has sent a `KnownTravelerNumber` field in every booking payload for months — but it was reading a column called **`Known Traveller Number`**, which never existed on the Traveller MasterSheet. Confirmed with Vera the real column is **`Global Entry Number`**.

**Fix (commit `fc31ecc`)**:
```js
ktn: norm(M.val(mrow, 'Global Entry Number')) || norm(M.val(mrow, 'Known Traveller Number')),
```
**One column now covers TSA PreCheck, Global Entry, AND Nexus** — all three are DHS Trusted Traveler Programs and share the same `KnownTravelerNumber` usage in GDS/Secure Flight, so no separate Nexus field is needed. Verified live: booked with a Global Entry number filled in, no errors (itinerary `294919`).

---

## 35. WHITE LABEL — SUBMISSIONS NOW AUTO-INGESTED INTO SMARTSHEET (Raymond, 2026-09-15)

### 35.1 The problem this closes
Raymond finally sent the long-requested "API Docs for Whitelabel" — via a screen-recorded video (`GetRequest.mp4`), not written docs. It showed a new endpoint (`GetRequest`) that returns the full data of any trip submitted directly through the white-label form — something that, until now, landed in Amgine with **no path back into our Smartsheet at all**, since white-label bookings never go through our own `/api/amgine` SEND flow.

### 35.2 The endpoint (extracted from the video + confirmed by a real call)
```
GET https://app.amgine.ai/publicapi/api/AgentApp/requests/{workspaceGuid}/{itineraryId}
Authorization: Bearer <token>   ← same OAuth token/creds we already use everywhere (getAmgineToken())
```
Real example: `.../requests/6bc04e42-c3bb-4061-a635-c105db14c8dd/294573`. No new credentials, no new env vars.

### 35.3 What the response contains (confirmed via a real call, not just the video)
A large payload (~130KB, full GDS pricing/fare detail) — the useful subset:
- `servicedEntityBranchName` — the branch/Group ID (e.g. `VQ9GMONFEB27CUN`)
- `travellerEmailAddress`
- `itineraryIntent.userNodes[0].user.{firstName,lastName,emailAddress,phoneNumber,dateOfBirth}`
- `itineraryIntent.userNodes[0].elements[].flightElement.{from.airportCode, to.airportCode, departureDate}` — one element per flight leg, same shape as our own `Intent.Nodes`
- `itinerary.id`, `itinerary.itineraryState`

### 35.4 How it's wired in (commit `2606845`, `api/amgine.js`)
Inside the existing webhook handler (`if (body.ItineraryState)`), when **no matching Smartsheet row is found** (the existing fallback for "this itinerary isn't one we sent") **and** `body.ItineraryState === 'Ready'` **and** `body.WorkspaceGuid` is present (both already arrive on every real Amgine webhook — confirmed, no guesswork), it now:
1. Calls `GetRequest` with the webhook's own `WorkspaceGuid` + `ItineraryId`
2. Builds a new traveller row from the response and **creates it in the Traveller MasterSheet** (`POST .../rows`, `toBottom: true`)
3. Tags it `Source = White Label` so these are easy to filter/identify apart from our own pipeline's rows

Fields written: Group ID, First/Last Name, Email, Phone, Departure Airport (`"FROM -> TO"` format, same as our merged column from §25), Departure Date, Return Date, Amgine Itinerary ID, Amgine Status, Amgine Link.

### 35.5 Verified live end-to-end
Simulated a "Ready" webhook using the real example itinerary (`294573`) with no matching row on purpose — confirmed a new row was created with every field correct:

| Field | Value |
|---|---|
| Group ID | `VQ9GMONFEB27CUN` |
| Name | Vera Perisic |
| Email | vera.perisic@kensingtoncorporate.com |
| Departure Airport | `YYZ -> CDG` |
| Departure Date | 2027-02-07 |
| Return Date | 2027-02-25 |
| Status | Ready — agent to action |
| Source | White Label |

Test row deleted after (it was a duplicate of real data already tracked elsewhere — the test only proved the mechanism, no new data was actually created).

### 35.6 What's NOT yet handled
- **Only the "Ready" state triggers ingestion**, per Raymond's exact instruction. If a white-label itinerary's *first* webhook hit us in some other state, it would still fall through to "no matching row" and be silently dropped — not yet confirmed whether "Ready" is always the first state a fresh white-label submission produces.
- **Multi-traveller submissions**: the code only reads `userNodes[0]` — a white-label request with more than one traveller would only capture the first. Not yet confirmed whether white-label ever produces multi-traveller requests.
- **Duplicate-row risk**: if the SAME white-label itinerary somehow gets its "Ready" webhook fired more than once (e.g. a retry), it would create a **second** duplicate row — there's no idempotency guard here yet, unlike the onboarding guard built in §19. Worth adding if this turns out to be a real occurrence.

---

## 36. WHITE LABEL — "ENABLE WHITE LABEL" CHECKBOX ADDED (2026-09-15/18)

### 36.1 Context from the live call with Raymond
On the call, Raymond said white-labeling will be turned on **per branch**, via a checkbox — and that it'll be built into the generic template so it's easier to apply across branches going forward (exact mechanics not yet confirmed — see §36.3).

### 36.2 What was done
Added a new column, **"Enable White Label"** (`CHECKBOX` type), to the **LIVE GROUP MASTERSHEET**, positioned immediately after the existing **"Create Amgine Branch"** column (index 36, column id `1305038372507524`). Placed there deliberately — this is a branch-level setting, same category as PCC/queue/connector, not a per-traveller thing, so it belongs on the group row next to the other branch-onboarding controls.

**⚠️ Column exists, but nothing is wired to it yet.** No code currently reads this checkbox or calls Amgine when it's ticked. The intended behavior (once confirmed) is to call the branch-update mechanism already used for queues/connectors (`fixBranchQueues`-style GET-then-PUT) and set `EnableWhiteLabel: true` on that branch — but this has NOT been built, pending Raymond's answers below.

### 36.3 What's blocking the actual wiring — sent to Raymond 2026-09-15, ANSWERED 2026-09-17

**Raymond's answer (both questions resolved):**
1. **Enabling happens in Amgine's own TMT (Travel Management Tool), not via our Smartsheet checkbox.** URL: `https://app.amgine.ai/tmc-management/tmcs/{tmcId}/seb-list/{sebId}/seb-white-label-config` — a per-branch "White Label Config" page with an **"Enable White Label"** toggle. We (Kensington) have direct access to this UI ourselves.
2. **Once enabled there, Amgine auto-generates the URL** — shown as **"White Label Generated URL"** on that same config page (e.g. `http://localhost/travel-form/cfbbf7b9-2f6d-4eeb-8ab0-a6cc024a431d`). Dynamic, per-branch, generated automatically the moment it's enabled — not something we construct.
3. **Amgine never sends this link to travelers.** Raymond, verbatim: *"We do not send the link to travelers. You would create an email that you send to the travelers that include the link."* — fetching/distributing it is entirely on us.
4. **Raymond also flagged:** as of 2026-09-17, checking our real branches, **none currently have white label enabled** — confirming our Smartsheet checkbox column (§36.2) has done nothing on Amgine's side so far, exactly as documented. Nothing will show a generated URL until a branch is actually enabled in TMT itself.

**Revised plan now that this is unblocked:**
- Enabling a branch is a **manual TMT action** (by us, in Amgine's UI) — not something our Smartsheet checkbox needs to trigger via API, unless we later decide to automate that too.
- The three lower-priority §35.6 confirmation questions (Ready-always-first-state, multi-traveller, webhook redelivery) remain unasked — still fine to defer.

### 36.5 SHIPPED: White Label URL column (2026-09-18, commit `5b0561c`)
While investigating, discovered the actual field on Amgine's `ServicedEntityBranch` record: **`whiteLabelTravelFormUrl`** — and it's **deterministic from the branch's own GUID**: `https://app.amgine.ai/travel-form/{branchGuid}`. Confirmed by reading two real branches (`VQ9GMONFEB27CUN` guid `3a71d5a4-...` and a fresh test branch guid `a509aa62-...`) — the URL field matched the pattern exactly both times, no extra API call needed since we already store every branch's GUID.

**⚠️ Important caveat:** this URL resolves/exists regardless of whether `enableWhiteLabel` is true for that branch (confirmed both test branches had `enableWhiteLabel: false` yet a populated URL). **Having the URL written is NOT the same as white-labeling being live** — until someone flips "Enable White Label" on for that branch in TMT, the link likely won't actually function for a traveler. Don't tell Vera/a client a branch's white-label form is ready just because this column has a value.

**What shipped:**
- New column **"White Label URL"** on LIVE GROUP MASTERSHEET (constructed 2026-09-18, id `3699638651359108`).
- `onboard()` in `api/create-branch.js` now computes and writes this URL for every **future** branch onboarding (both the checkbox-webhook path and the direct-POST path) — no code change needed elsewhere.
- **Backfilled all 12 already-onboarded branches** from their existing stored GUID, via a one-shot admin (run once, then removed — same pattern as every other one-shot column/backfill in this file).

**Still open:** once a branch is actually enabled in TMT for real, worth doing one live check that a traveler visiting the URL actually sees a working form — that's the real confirmation this feature is fully correct, not just that the URL pattern matches.

### 36.6 SHIPPED: Auto-enable White Label from Smartsheet (2026-09-18, commit `2b3d012`)
Revisited the "manual TMT action" conclusion from §36.3 — built real automation instead: ticking the existing **"Enable White Label"** checkbox on a group row now calls Amgine's API directly and flips `enableWhiteLabel: true` on that branch, no manual TMT click needed.

**Mechanism:**
- `resolveBranchIdByGuid(amg, guid)` — Smartsheet only ever stores a branch's GUID, but Amgine's branch GET/PUT endpoint (`ServicedEntityBranch/{id}`) requires the **numeric internal id**. Resolves it by walking the paginated branch-list endpoint (`GET /ServicedEntityBranch?tmcId={tmcId}`, 20/page, ~140 branches ≈ 7 pages) until the GUID matches.
- `setEnableWhiteLabel(amg, branchId, true)` — same GET-full-record-then-PUT pattern as `fixBranchQueues`: Amgine's PUT requires the whole record, not a partial patch.
- `handleGroupWebhook` now runs a second pass after the existing branch-onboarding pass: rows with "Enable White Label" checked + an onboarded branch GUID + no "White Label Status" yet (idempotency guard — same pattern as the "Branch GUID empty" guard on onboarding) get processed once. Result written back to a new **"White Label Status"** column (`6348238833356676`), e.g. `"✓ White Label Enabled — https://app.amgine.ai/travel-form/{guid}"` or `"✗ {error}"`.
- Widened the webhook's `relevant`/`eligible` gating so a change to *either* trigger column (branch-creation or white-label) is recognized independently — previously only the branch-creation column was checked, which would have silently ignored the white-label checkbox entirely.

**Verified end-to-end for real (not just simulated):**
1. Created a fresh test branch (`WLAUTOTEST01`, guid `3ec2ab67-c713-4eec-ad75-d0b7d5bdf5ac`, numeric id `2437`) — confirmed `enableWhiteLabel: false` on Amgine's side beforehand.
2. Created a matching group row on the real sheet and ticked "Enable White Label" as a genuine Smartsheet cell edit (not a direct call to our own backend).
3. The already-registered Smartsheet webhook fired automatically; "White Label Status" populated with `"✓ White Label Enabled — https://app.amgine.ai/travel-form/3ec2ab67-c713-4eec-ad75-d0b7d5bdf5ac"`.
4. **Re-probed branch `2437` directly against Amgine's API afterward** (not trusting our own sheet's claim) — confirmed `enableWhiteLabel: true` genuinely set on Amgine's own record. This closes the caveat from §36.5 for this specific branch.

**Still open:** haven't yet loaded the travel-form URL itself in a browser to see a real working form (vs. the earlier config-error screenshot for a disabled branch) — worth doing once convenient. Test artifacts (`WLAUTOTEST01`/`WLURLTEST01` branches, test group row `3333481871966084`) have not been cleaned up from Amgine/Smartsheet yet — low priority, flag if they should be removed.

### 36.4 Also still outstanding from §35.6 (lower priority, not blocking, but should still be asked eventually)
The three GetRequest confirmation questions (Ready-always-first-state, multi-traveller support, webhook redelivery/retries) were deliberately left out of the 2026-09-15 email to keep it focused — worth a follow-up once §36.3 is resolved.

## 37. INCIDENT (2026-09-21): Amgine login broken sitewide — root cause found, fix pending Amgine's reply

**Symptom:** every real booking send failed: `Booking failed: Amgine login failed`, every row stuck on "Sending...". Not a Smartsheet issue, not our booking-payload logic — the token/login call itself was failing before any booking code ran.

**What we ruled out:**
- Not our code — no commits touched anything auth-related before this started; `api/amgine.js`'s `getAmgineToken()` and `api/create-branch.js`'s `getToken()` are unchanged.
- Not a full Amgine outage — Raymond confirmed via Postman that *his own* login/token works fine.
- Not something recoverable on our end — confirmed no copy of the real `AMGINE_USERNAME`/`AMGINE_PASSWORD` exists anywhere reachable: not in this repo (code, git history, any branch), not in the pulled Vercel dev/production env files (they're `Sensitive` — write-only, unrecoverable once saved), not in the shared Postman workspace's `Production` environment (only `client_id`/`client_secret`/`grant_type`/`scope` are saved there — no username/password ever stored).

**Root cause (confirmed by Derek Hurren-Kelly, Amgine, covering for Raymond who's on leave for 2 weeks):** Amgine has rolled out a **new auth flow that only uses the client key** (`client_id`+`client_secret`, `client_credentials`-style) — **no username/password at all**. Our integration is still on the **old flow**: both `getAmgineToken()` (`api/amgine.js`, used for bookings) and `getToken()` (`api/create-branch.js`, used for branch onboarding/white-label) currently send `grant_type=password` plus `username`/`password` alongside the client key. Amgine appears to be sunsetting/blocking the old user-based-credential flow, which is why this broke now with **no code change on our side** — and why `AMGINE_USERNAME`/`AMGINE_PASSWORD` return `invalid_grant: "Account is not fully set up"` no matter what.

**Important:** branch-creation/white-label (§36.5/§36.6) were only verified working through 2026-09-18, *before* this broke. Don't assume that path is still fine — it uses the same old-style token call and hasn't been re-tested since.

**Sent to Derek (2026-09-21):** confirmed we're still sending username/password + client key, asked for the exact spec of the new client-key-only flow (grant_type, required fields, whether the token endpoint URL changes).

**Derek's answer (2026-09-21):** sent a separate file (not email, to avoid secret exposure in the client thread) with:
```
OnBoarding.client_id:Kensington Client
OnBoarding.client_secret:hoqkaNMQVH4M07QqnA4GxWRbsnSskYt4
OnBoarding.grant_type:client_credentials
OnBoarding.scope:IApi
Remove user and password
```

**✅ RESOLVED (2026-09-21):**
1. Removed `username`/`password` entirely from both token functions:
   - `getAmgineToken()` in `api/amgine.js` (~line 133)
   - `getToken()` in `api/create-branch.js` (~line 203)
   Both now build `{ grant_type, scope }` only, plus `client_id`/`client_secret` (body or Basic header, same dual-attempt pattern as before).
2. Updated Vercel env vars (Production + Preview) to the new values above: `AMGINE_CLIENT_ID`, `AMGINE_CLIENT_SECRET`, `AMGINE_GRANT_TYPE=client_credentials`, `AMGINE_SCOPE=IApi`. (Vercel CLI can't edit a `Sensitive` var in place — had to `env rm` then `env add` for each.)
3. **Verified live**: `getAmgineToken()` returns a real access token (HTTP 200, both basic and post modes) — confirmed via a temp probe, since removed.
4. `AMGINE_USERNAME`/`AMGINE_PASSWORD` env vars are now dead/unused — left in Vercel (harmless), not deleted.

**⚠️ Still not re-verified:** a full real booking send end-to-end (only the token step was confirmed) and branch-creation/white-label under the new auth. Worth doing before assuming those are 100% solid, though the token-level fix should cover both since they share the same fix.

**Why this happened at all (Derek's follow-up to Vera, 2026-09-21):** this was a planned Amgine-side migration rolled out **~6 weeks ago** (~mid-August), deprecating the original username+password flow in favor of client-key-only. The old flow required a **user account with a scheduled password lifespan** needing periodic maintenance — Derek was unsure if that maintenance had been scheduled for our account, which is consistent with why it suddenly expired now instead of at rollout time. Derek said he'd get Nehman the new-auth requirements (which he did, above) "to prevent this from happening going forward." **Vera's ask, still open:** who at Amgine is responsible for proactively communicating breaking changes like this before they hit production, especially with JENi coming — worth revisiting if this comes up on the call.

---

## 38. "PE Emails" custom field → Sabre PNR sync — escalated to Amgine, root cause is on THEIR side (2026-09-23)

**Symptom (Vera, urgent, reported 2026-09-23):** passenger emails aren't appearing in the Sabre PNR. Everything else (DOB, name, etc.) syncs from the Amgine guest profile into the PNR fine — only email doesn't. Been open in her "working document" for weeks, marked Urgent.

**Background:** there are two separate email-related fields in play:
1. The plain traveler **`Email`** field we've always sent — feeds the Amgine guest profile (name/DOB/email display). This was never broken.
2. A branch-level **custom field named "PE Emails"** (added by Raymond back on 2026-08-26 specifically so a value we send maps into the Sabre PNR's own "PE" / Passenger Email remark). This is the one that's never worked.

**Three formats tried, in order, on `CustomFields: [{ Name: 'PE Emails', Data: ... }]` in `api/amgine.js`'s `sendOne()` (~line 342):**
1. `PE\{email}\` (backslash) — original guess from 2026-08-26, based on Raymond's emailed example rendering its delimiter as "¥" (assumed a mangled backslash). Never confirmed. Root cause of weeks of silent failure.
2. `PE/{email}/` (forward slash) — Colin Braganza (Amgine, covering while Raymond's on 2-week leave) confirmed this format directly on 2026-09-23 (commit `f20d057`).
3. Raw email, **no prefix, no delimiter at all** — Colin's corrected answer after format #2 also failed: *"Please just put the email address only, no PE or \."* (commit `7709753`). **This is the current live version.**

**🔑 Critical finding — this is NOT a formatting bug, it's Amgine's own sync:** for both format #2 and #3, Vera didn't just wait for our code to re-send a booking — she **typed the value directly into Amgine's own traveler intake form's PE Emails field**, completely bypassing our API/payload. Then checked the real Sabre PNR in the agent terminal. **Both times, the email was still not in the PNR** — the `EMAIL ADDRESS` remarks section showed unrelated emails (`BRIAN.CMIEL@MONSTERENERGY.COM`, `MONSTERSUPPORT@MONSTERENERGY.COM` — a different traveler/company entirely, left over from whatever real booking that branch last had). Since our code was never involved in either of these two tests, **the format we send has never been the actual problem** — Amgine's own PE-Emails-field-to-PNR sync doesn't work, period, regardless of what's typed into it, by their own UI or by us.

**Current state:** format #3 (raw email) is live in our code, per Colin's direction, but **this fix on our end is necessary, not sufficient** — it won't matter until Amgine fixes their own sync. Told Colin this directly (2026-09-23) and asked him to look at the sync/backend, not the field format.

**⏳ NEXT STEP — likely the subject of an upcoming Amgine call:**
- Don't accept a 4th format suggestion as the next step — two live, code-bypassing tests already prove format isn't it. Redirect to: *"look at the guest-profile-to-PNR sync itself."*
- Bring the 3 screenshots (PE Emails field correctly filled + Sabre terminal showing it's still not in the PNR) as evidence — this is hard proof, not a guess.
- Ask Amgine: is there a log/audit trail showing where in their pipeline the value drops? Is this custom-field mapping Kensington-specific or a general Amgine feature (i.e. is anyone else hitting this)? What's the timeline, and is there a workaround meanwhile?
- Vera's related open question from the §37 incident (proactive communication of breaking changes, esp. with JENi coming) may also come up on the same call — see end of §37.

---

## 39. SHIPPED: Guest-info support in booking payload (2026-10-01)

**Request (Vera, 2026-09-30/10-01):** a large group launches Wednesday (2026-10-07), each traveller entitled to a guest, Kensington already has all the guest info — wants it automated instead of manually adding guests in Amgine's UI. Asked specifically "for adding guests" to come from Derek with the real API call, since this group doesn't use CVENT/Swoogo so can't integrate that way.

**Derek's answer (Amgine, 2026-09-30):** *"For adding guests it is the same call as for individual travellers `/publicapi/api/TravelRequest/new`. The difference being when using for multi travellers, you would include the principal traveller, followed by their guest, in a single call."* So: no separate endpoint, no separate request — a guest is just a second entry appended to the same arrays already being sent for the principal traveller.

**What shipped (`api/amgine.js`, `sendOne()`):**
- A guest is read from the **same traveller row** as the principal (no separate guest row). Traveller Profile MasterSheet columns used: **`Guest First Name`**, **`Guest Middle Name`**, **`Guest Last Name`**, **`Guest Email Address`**, **`Guest DOB`**, **`Guest Gender`**, **`Guest TSA Number`** (also `Guest Passport Number/Nationality/Expiration` exist but aren't sent — see restraint note below).
  - First shipped with a single combined `Guest Name` column, naively split on whitespace — Vera replaced it same-day with separate First/Middle/Last columns (exact match, no guessing). `Guest TSA Number` and `Guest Gender` were also added same-day, after real-world testing surfaced they were missing.
- A guest is only included if `Guest First Name`, `Guest Last Name`, or `Guest Email Address` is filled in — **every row with no guest data sends the exact same single-traveller payload as before this feature existed**, byte-for-byte, nothing changes for existing bookings.
- When present, the guest becomes a **second entry** in both `TravelerRequested` and `TravelerInformation`, appended right after the principal's — matching Derek's spec exactly.
- The guest's `GuestFieldSnapshots` includes `FirstName`, `MiddleName`, `LastName`, `Gender`, `DateOfBirth`, `Email`, `KnownTravelerNumber` (from `Guest TSA Number`) — **deliberately not** `Phone`/`RedressNumber`/`CountryOfIssue`, because no dedicated "Guest ..." column exists for any of those. Not guessed, not invented — same restraint principle that governs the principal traveller's own fields (and the lesson learned the hard way from the §38 PE Emails saga: don't send a format/field nobody confirmed).
  - `Guest TSA Number` is **one combined field** (Vera's own naming/design choice) mapped to `KnownTravelerNumber` — same single-field convention the principal traveller already uses (`Global Entry Number`/`Known Traveller Number` → `KnownTravelerNumber`). No separate Guest Redress Number column exists, so `RedressNumber` is never sent for a guest.
- The guest's email also gets its own `PE Emails` custom field entry (same `t.email`-style raw format as the principal, per §38's current instruction) — so if/when Amgine fixes their PNR sync, the guest's email is positioned to work the same way the principal's does.
- `Amgine Status` now reads `Sent (+ guest {name})` when a guest was included, so it's visible at a glance on the sheet which bookings had one.

**Bug found + fixed same-day: Guest DOB was never sending.** Real-world test (Vera, via Amgine's Custom Fields UI) showed DOB blank on the guest. Root cause: `Guest DOB` is a `TEXT_NUMBER` Smartsheet column (not `DATE` like the principal's own `Date of Birth` column), so it holds whatever free text a human typed — the real value found was `"23Aug2015"`, a format the existing `toDOB()` parser (which only recognized `YYYY-MM-DD` and `MM/DD/YYYY`) didn't match at all, so it silently passed the raw string through unconverted and Amgine rejected it. **Fixed** by adding a day-Mon-year fallback parser to `toDOB()` (handles `23Aug2015`, `23 Aug 2015`, `23-Aug-2015`, etc. → `23-08-2015`) — this also benefits the principal traveller's own DOB if it's ever typed in a similar free-text style.

**Verified live, real bookings, not simulated — four separate test rounds:**
1. Fresh test branch (`GUESTTEST01`), combined `Guest Name` column — itinerary `302974`, status `Sent (+ guest Guest Plusone)`.
2. Independent re-test (`GUESTTEST02`), same shape, to rule out a fluke — itinerary `302978`, status `Sent (+ guest Guest Retest)`.
3. After the First/Middle/Last/TSA Number column changes (`GUESTTEST03`) — first attempt hit stale-deploy lag (guest name came back blank in the write-back, traced to the new deploy not being live yet when the test row was created — not a real bug), retried clean once confirmed deployed — itinerary `302992`, status `Sent (+ guest Guest Three)`, TSA number included, zero errors.
4. After the DOB-parsing fix + `Guest Gender` wiring (`GUESTTEST04`) — used the exact real-world problem value (`Guest DOB: "23Aug2015"`) plus a Gender value — itinerary `303013`, zero errors, and independently confirmed the parser converts `23Aug2015` → `23-08-2015` correctly.

All test branches/groups/traveller rows cleaned up afterward (test branches themselves left in Amgine — no delete-branch mechanism exists, same as every other test branch from past verification rounds).

**How to use it (nothing new to build on the Smartsheet side):** on Traveller Profile MasterSheet, just fill in `Guest First Name` / `Guest Middle Name` / `Guest Last Name` / `Guest Email Address` / `Guest DOB` / `Guest Gender` / `Guest TSA Number` on the same row as the principal traveller, same as any other field, then book normally (tick "Ready to Book" as usual). No new checkbox, no new trigger column.

**Not yet confirmed:** whether the guest's info actually lands correctly end-to-end all the way through to a real PNR (same caveat as §38 — the booking call succeeding doesn't guarantee every downstream field syncs on Amgine's side, given the live PE Emails sync bug). The DOB fix is confirmed correct at the conversion/API-acceptance level, but worth a real-world check (someone opening the actual itinerary's Custom Fields screen) once the Wednesday group's bookings go out.

---

## 40. SHIPPED: 3rd Airline/Snap Code/Tour Code slot (2026-10-07)

**Request (Vera's manager, 2026-10-07):** new negotiated-rate columns (`Airline 3`, `Snap code 3`, `Tour Code 3`) were added to LIVE GROUP MASTERSHEET and needed wiring into the booking payload, same as the existing two slots.

**What shipped (`api/amgine.js`, `sendOne()`, ~line 300):** extended the existing negotiated-rate-codes logic (§ "Negotiated rate codes / tour codes", originally Raymond 2026-08-05) with a third slot:
- `'Airline 3'` + `'Snap code 3'` → `{ Airline, CorporateId }`
- `'Airline 3'` + `'Tour Code 3'` → `{ Airline, TourCode }`

Same no-op-unless-both-filled rule as slots 1/2 — a slot only produces an entry if its Airline column AND its code column are both non-empty.

**Gotcha confirmed before wiring in (not guessed):** the 3rd slot's column names have **different spacing/capitalization** than slots 1/2 — it's `'Airline 3'` (with a space) not `'Airline3'`, and `'Snap code 3'` (lowercase "code") not `'Snap Code 3'`. Confirmed via a live column listing first, same discipline as every other field in this integration since the §38 PE Emails lesson (verify exact names, never assume a pattern holds).

**Verified live, real booking:** fresh test branch (`RATECODETEST01`), test group row with `Airline 3 = "NA"` / `Snap code 3 = "413LC"` (same values from the real screenshot that prompted this), real traveller booked against it — itinerary `305977`, zero errors. Test artifacts cleaned up afterward.

### 40.1 SHIPPED: 4th Airline/Snap Code/Tour Code slot (2026-10-07, same day)

**Request (Vera, same day, before she created branches for a new batch of groups):** needed a 4th slot — client "Arbvonne" has 4 discounts, more than the 3 slots could hold.

**What's different from slot 3:** this time **the columns didn't exist yet** — created `Airline 4`, `Snap code 4`, `Tour Code 4` on LIVE GROUP MASTERSHEET directly (one-shot column-creation call, same pattern used for every other one-shot column add in this integration), matching slot 3's naming convention exactly (space before the number, lowercase "code") since there was no other precedent to confirm against.

- `'Airline 4'` + `'Snap code 4'` → `{ Airline, CorporateId }`
- `'Airline 4'` + `'Tour Code 4'` → `{ Airline, TourCode }`

Same no-op-unless-both-filled rule as all three other slots.

**Verified live, real booking:** fresh test branch (`RATECODETEST02`), test group row with `Airline 4 = "AA"` / `Snap code 4 = "999ZZ"` / `Tour Code 4 = "TC4TEST"`, real traveller booked against it — itinerary `306285`, zero errors. Test artifacts cleaned up afterward.

**Note for next time a 5th slot is needed:** there is no generic/looped mechanism for this — each slot is hand-added as its own set of 2 lines in `negotiatedRateCodes` plus its own `airlineN` variable. Fine at 4 slots; worth refactoring into a loop over an array of `{airlineCol, snapCol, tourCol}` if a 5th or 6th ever comes up.

### 40.2 SHIPPED: 5th Airline/Snap Code/Tour Code slot + refactor to a loop (2026-10-08)

**Request (Vera, next day):** *"oh and a 5th airline + snap code + tour code! remember they said they can't add it on their end."* — "they can't add it" meant the Smartsheet column permission, not an Amgine-side limit (same situation as slot 4): the fix is still us creating the column ourselves and wiring it in, nothing Amgine needs to do.

**What shipped (`api/amgine.js`, `sendOne()`, ~line 300):**
1. **Refactored** the 4 hardcoded slots (flagged as a to-do in §40.1) into a single `RATE_CODE_SLOTS` array of `{ airlineCol, snapCol, tourCol }` plus one `.flatMap()` loop — same output, same no-op-unless-both-filled rule, just no more hand-duplicated code per slot.
2. **Created** `Airline 5`, `Snap code 5`, `Tour Code 5` on LIVE GROUP MASTERSHEET (one-shot column-creation call, same pattern as slot 4), matching the established slot 3+ naming convention.
3. Added the 5th slot as one more entry in `RATE_CODE_SLOTS` — adding a 6th slot in the future is now a one-line addition, not a hand-copied block.

**Verified live, real booking — deliberately testing BOTH an old slot and the new one together:** fresh test branch (`RATECODETEST03`), test group row with `Airline1 = "AC"` / `Snap Code/Contract Code = "111OLD"` **and** `Airline 5 = "BA"` / `Snap code 5 = "555NEW"` / `Tour Code 5 = "TC5TEST"` all filled at once, real traveller booked against it — itinerary `306720`, zero errors. This confirms the refactor didn't silently break slots 1-4 while adding the 5th. Test artifacts cleaned up afterward.

---

## 41. SHIPPED: "Booked Details" / "Booked Amount" columns — what was booked + the price, back into Smartsheet (2026-10-15)

**Request (Vera, tracked as "Consuming Info Request," 10/10 → 10/15):** *"Requested that when we use Whitelable, the travel intent comes back to our smartsheets for reference."* Clarified in chat: *"i want to come back what was booked and amount"* — i.e. the actual flight segments and fare that got booked, not just a status string.

**Key finding (the reason this needed real investigation, not a quick field add):** there is **no structured price/fare field anywhere** in Amgine's `GetRequest` response (`/publicapi/api/AgentApp/requests/{workspaceGuid}/{itinId}`) for a booked itinerary — confirmed by probing a real, fully-ticketed itinerary (`286887`, Marquesa Murray / VQ9GPANOCT26DFW). `classificationRecord` and `pnr` arrays are empty even on a real booked itinerary. The **only** place the real, actually-ticketed flight segments and fare appear is as **free-text narration** inside `itinerary.agentNotes` — Amgine's own agent-booking workflow writes a human-readable log there, e.g.:
```
---Items:
	PNR: HGYVZI, ... Flight: MSY->DFW, DFW->MSY $398.8 USD,
```
Also confirmed our own existing "Amgine Note" column (populated from the webhook's `body.Note`) is a **different, much thinner field** — for this same real row it just said `"Send By Email"`. So getting real booked-item data required a fresh `GetRequest` call, not anything already flowing through the webhook body.

**What shipped (`api/amgine.js`):**
- `parseBookedFromNotes(agentNotes)` — regex-extracts `Flight: {segments} ${amount} USD` from the `---Items:` section of `agentNotes` (the actually-ticketed line, not the earlier "Total Fare" recommendation-options text, which lists multiple unselected options and isn't reliable for "what was actually booked"). Dedupes repeated identical lines (Amgine's own log repeats the same Items line more than once). Returns `{}` gracefully if the pattern isn't found — nothing is guessed beyond what was actually observed in a real response.
- New columns on Traveller Profile MasterSheet: **`Booked Details`** (e.g. `"MSY->DFW, DFW->MSY"`) and **`Booked Amount`** (e.g. `"$398.8 USD"`) — positioned right after `Amgine Note`.
- Wired into **both** webhook paths in `handler()`:
  - **White Label ingestion** (new-row creation on an unmatched "Ready" state) — reuses the `GetRequest` call that path already makes.
  - **Matched-row updates** (the main booking lifecycle path) — this path previously only used the webhook's own thin `body.Note`; now also fires its own `GetRequest` call (same token, same endpoint) on every state change to pick up `agentNotes` once it's populated. Runs in its own try/catch and never blocks the existing status/link/note/pnr write-back if it fails or finds nothing.
- No-op safe: if `agentNotes` has nothing matching the pattern (e.g. not booked yet, or a hotel/car itinerary with different narration wording — not yet tested), the two new cells are simply never written; existing behavior is unchanged otherwise.

**Verified live against REAL production data (not a test booking):** simulated the exact webhook Amgine would send for itinerary `286887` (`ItineraryState: Booked`) against the deployed endpoint, then read back the row — `Booked Details = "MSY->DFW, DFW->MSY"`, `Booked Amount = "$398.8 USD"`, matching Amgine's own agentNotes exactly.

**Not yet confirmed:**
- Whether `agentNotes`' narration format is consistent across **hotel** and **car** bookings, or only flights (only a flight itinerary was available to probe). If a hotel/car booking's agentNotes uses different wording, `parseBookedFromNotes` would return `{}` for those today — worth probing one once a real hotel/car booking exists.
- A real live end-to-end test via the **actual White Label form** (traveler books for real, webhook fires on its own) — this was verified by simulating the webhook call directly against a known real itinerary, not by watching a brand-new White Label booking go through the full flow live.
- Vera also mentioned a new group needing an **approval process** she said she already knows how to set up herself in Smartsheet — no code involvement expected there, just flagging it's connected to the same request.

### 41.1 SHIPPED: Airline/Flight Number(s)/Date(s)/Time(s) as separate columns + Amgine Status Updated timestamp (2026-10-16)

**Request (Vera, follow-up same thread):** *"can it give more details? like flight numbers and times and dates?"* → confirmed she wants **airline, flight numbers, dates, times each as their own separate column** (not bundled into the existing `Booked Details` text blob). Separately, also asked: *"can you also make a time stamp column next to amgine status and whenever status changes that updates?"*

**Key gotcha found while building this (the reason it's cross-referenced, not just parsed):** `agentNotes`' *"Itinerary Recommendation Summary"* section lists **every flight option that was ever shown** to the traveler/agent — on the real itinerary probed (`286887`), **two differently-numbered options were both priced the same** (`$407.8 USD`), and the one actually ticketed (Option 2: `AA1650`/`AA842`) was **not** the first one listed (Option 1: `AA1684`/`AA2237`). Picking "the first option" or "any option" would have been silently wrong. The real ground truth for what was actually booked is the `"---Seat Selection Updated"` lines further down the same notes, which name the exact flight numbers a seat was assigned on.

**What shipped (`api/amgine.js`):**
- `parseFlightDetailsFromNotes(agentNotes)` — parses **every** flight option line (airline, flight number, date, route, times) from the Recommendation Summary, separately parses the flight numbers named in the `Seat Selection Updated` lines, then **keeps only the options that cross-reference-match a seat-selection flight number**. If there's no seat-selection match at all (not booked yet, or a non-flight item), returns `{}` — it does not guess which of several same-priced options was the real one.
  - Tested directly against the real `286887` text before wiring in: correctly returned `AA1650`/`AA842` (the real booking), not `AA1684`/`AA2237` (the unselected option).
- New columns on Traveller Profile MasterSheet, positioned right after `Booked Amount`: **`Airline`**, **`Flight Number(s)`**, **`Flight Date(s)`**, **`Flight Time(s)`**.
- **`PNR` is NOT a new column** — reused the sheet's existing `PNR` column instead of creating a duplicate. Bonus: this also made that column *more reliable* than before — it was previously only populated when the webhook's own `Pnr`/`PNR`/`RecordLocator` field happened to be set (confirmed blank on real rows even once fully `Booked`); now it falls back to the `agentNotes`-parsed PNR (e.g. `HGYVZI`) whenever the webhook's own field is empty.
- **`Amgine Status Updated`** — new column right after `Amgine Status`. On the matched-row webhook path, only stamped with the current timestamp (ISO 8601) **when the new status actually differs** from what's already stored on the row — confirmed a duplicate/retried webhook for the *same* state does NOT bump the timestamp, only a genuine state change does. On the White Label new-row-creation path there's no "previous" status to compare against, so it's always stamped on creation.
- Both new parsers (`parseBookedFromNotes` + `parseFlightDetailsFromNotes`) now share the **same single `GetRequest` fetch** per webhook call on the matched-row path — no duplicate API calls added for this.

**Verified live against the same real production row** (`3445032125857668`, itinerary `286887`): `Airline = "AA"`, `Flight Number(s) = "AA1650, AA842"`, `Flight Date(s) = "08OCT26, 11OCT26"`, `Flight Time(s) = "12:38-14:27, 17:26-18:56"`, `PNR = "HGYVZI"` — all correct, matching the actually-ticketed flights. Also verified the timestamp logic directly: simulated the webhook twice with the same `ItineraryState`, confirmed `Amgine Status Updated` stayed byte-for-byte identical on the second call; changing the state first confirmed it updates on a real change.

**Not yet confirmed:** same caveat as §41 — hotel/car itineraries not yet tested (both parsers are flight-specific in their regex patterns today).

## 42. SHIPPED: white-label links dead after Amgine's Nov 19 update; auto-enable + daily link check (2026-11-26, Vera)

**Symptom (Vera):** every white-label link from Live Groups showed "Unable to open this travel form". **Cause:** the page loads, then calls Amgine's public `GET /publicapi/api/travel-form/config/{branchGuid}`, which answered **404 "Configuration not found or Travel Form not enabled"** for all 12 branches. "Enable White Label" was OFF on the branches (checked in TMT: branch 2314 > White Label Config). The link format `https://app.amgine.ai/travel-form/{branchGuid}` was unchanged and correct. Turning it on for one branch in TMT fixed that branch immediately (config call went 404 -> 200). None of the 12 rows had the "Enable White Label" box ticked or a White Label Status, so our checkbox automation had never been used on them; enabling had always been a manual per-branch step.

**Shipped (`api/create-branch.js`, `vercel.json`):**
- **Auto-enable at creation:** `onboard()` now calls `setEnableWhiteLabel(..., true)` after the connector step, and writes `White Label Status` + ticks `Enable White Label` in the same row update (so the checkbox pass, which needs the status empty, never re-runs it). A failure is only a note on the row, never fails onboarding.
- **Daily link check + self-heal:** `GET /api/create-branch?linkcheck=1[&commit=1]` (dry run unless `commit=1`). For every live group with a Branch GUID it asks the public form-config endpoint; on "not enabled" it re-enables white label via the same Amgine call and re-checks, then writes the outcome to `White Label Status` (`re-enabled` / `link down and re-enable failed`). Skips: demo/test group ids, rows with no Group ID, trips that ended 14+ days ago, and any row whose White Label Status starts with **OFF** (type OFF there to opt a group out on purpose). Never heals on a network blip or a non-404 status. Stops starting new heals after ~42s (60s function limit); leftovers retry next run. Second cron added in `vercel.json` (13:30 UTC, after reconcile at 13:00; Hobby allows 2 crons). Lives inside `create-branch.js` because the project is at the 12-function cap.
- **Tested** against a copy of the real master with Amgine/Smartsheet faked: dry run writes nothing; commit heals the 9 live groups, skips the demo group and the blank-id row; a second run does nothing.

**Still to ask Amgine (Raymond):** did the Nov 19 release reset "Enable White Label"? The daily check now catches a repeat within a day.

## 2026-12-17 — PNR write-back fix, backfill, Swoogo personal email
- **Bug:** PNR was only parsed inside `parseFlightDetailsFromNotes()`, which returns `{}` without a seat-selection line, so many booked rows never got a PNR (177 of 314 booked-type rows were empty). Now `parsePnrFromNotes()` reads it independently (webhook + White Label paths). `parseBookedFromNotes()` also accepts any currency (CAD), not just USD.
- **Backfill:** `POST /api/amgine {"__backfillPnr":true}` is a dry run by default. `dryRun:false` writes, `limit` (max 60), `offset` pages past rows with no PNR yet, `force:true` re-reads rows that already have one. It only fills blank cells. Run 2026-12-17: 168 PNRs filled. Remaining empty rows are mostly not booked yet; a few have no PNR in agentNotes at all (TTL timeout / GDS profile error).
- **Swoogo personal email:** for rows with Source CVENT/Swoogo, a `Personal Email` column (if one is ever added) or else `Alternate Email` (parser `cc_email_address`; aliases now include Personal/Home/Private Email) is sent to Amgine as the traveller Email AND `PE Emails`. Other sources unchanged. Per §38, PE Emails reaching the Sabre PNR is still Amgine-side and unconfirmed. Arbonne-source rows are NOT covered.

## 2026-12-18 — Flight columns for "shopped" bookings (Vera)
- **Symptom:** only some booked rows had Airline / Flight Number(s) / Dates / Times / Amgine Booking Info (133 of 313).
- **Cause:** travellers were allowed to shop, so agentNotes lists several options; the chosen one was found only via "Seat Selection" lines, which carriers like Southwest never produce.
- **Fix (`parseFlightDetailsFromNotes`):** seat numbers first; else the option whose Total Fare equals a ticketed `Flight: ... $N` line; else the sum of per-direction lines; else the closest fare within 15%. Ties / closest-fare guesses are prefixed in Amgine Booking Info with `(same price as another option - confirm)` or `(closest fare match - confirm)` — those are the ones to eyeball for "did they pick the wrong flight".
- **Backfill:** `{"__backfillPnr":true,"force":true,"dryRun":false,"limit":30,"offset":N}` also fills blank flight columns. After the run: 289 of 313 booked rows have flights (72 flagged confirm). The rest have no options in the notes (TTL timeout) or fares far from any option.
- **Debug:** `{"__notes":"<itineraryId>"}` returns the raw agentNotes (read-only).
