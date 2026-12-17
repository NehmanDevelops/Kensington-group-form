> **Out of date for the live setup.** The flows now in use are described in ../HANDOFF-2026-12-09.md (section "Task tracker automation"): the MEC ROADMAP flow, and one library-wide flow that reads the file from the trigger. This page is the original Monster design.

# Client log: stamp dates + email ONLY the CSM when the client edits (Power Automate)

One flow per client file (start with Monster). It does three things:
1. Stamps **Date Added** on any new row and **Date Completed** when a row becomes Completed (the sheet then works out **Days to Resolve**).
2. When someone **outside Kensington** (the client) edits the file, emails **only the CSM named in Dashboard cell E7**.
3. If the client added rows, the email lists them.

Uses only standard connectors (SharePoint, Excel Online (Business), Office 365 Outlook). Confirm with IT these are in your licence.

## How the sheet tells the flow who the CSM is
- Type the CSM's name in **Dashboard!E7** (e.g. `Mira Seagram`, or just `Mira`).
- Hidden sheet **Settings** has a table **CSMInfo** that turns that name into an email using the table **CSMDirectory** (name + email).
- New CSM = add a row to CSMDirectory. Nothing in the flow changes.

## Build it (make.powerautomate.com > Create > Automated cloud flow)
Name: `Monster log - stamp dates and notify CSM`

1. **Trigger:** SharePoint > *When a file is created or modified (properties only)*. Site + library where the Monster file lives. Add a **Trigger condition** (trigger Settings > Trigger conditions) so it only runs for that file:
   `@equals(triggerOutputs()?['body/{FilenameWithExtension}'], 'Monster - Communication Log.xlsx')`  (use the real file name)
2. **Delay:** 2 minutes (waits until the person stops typing).
3. **List rows present in a table** (Excel Online Business): file = the Monster file, Table = `TaskTracker`. Advanced options > DateTime Format = `ISO 8601`. Rename this step `Rows`.
4. **Filter array** `New rows`: From = `body('Rows')?['value']`, condition (advanced mode):
   `@and(not(empty(item()?['Action Items'])), empty(item()?['Date Added']), not(equals(item()?['Added By'],'Legacy')))`
5. **Apply to each** over `body('New_rows')`: **Update a row** (Excel Online Business) - Table `TaskTracker`, Key Column `Action Items`, Key Value `items('Apply_to_each')?['Action Items']`, set **Date Added** = `formatDateTime(utcNow(),'yyyy-MM-dd')`.
6. **Filter array** `Newly completed`: From = `body('Rows')?['value']`, condition:
   `@and(equals(item()?['Completed/Pending'],'Completed'), empty(item()?['Date Completed']), not(equals(item()?['Added By'],'Legacy')))`
7. **Apply to each** over `body('Newly_completed')`: **Update a row**, same table/key, set **Date Completed** = `formatDateTime(utcNow(),'yyyy-MM-dd')`.
8. **Get file properties**? Not needed. Use the trigger's **Modified By Email**.
9. **Condition (was it the client?)**, advanced mode:
   `@or(contains(toLower(triggerOutputs()?['body/Editor/Email']),'#ext#'), not(endsWith(toLower(triggerOutputs()?['body/Editor/Email']),'@kensingtoncorporate.com')))`
   - **No** -> end (a Kensington person or this flow edited it; no email).
   - **Yes** -> continue.
10. **List rows present in a table**: Table `CSMInfo` (the hidden Settings sheet). Rename `CSM`.
11. **Condition:** `first(body('CSM')?['value'])?['CSM Email']` is not equal to empty. If empty: send nothing (or email yourself so the CSM name in E7 gets fixed).
12. **Send an email (V2)** (Office 365 Outlook):
    - To: `first(body('CSM')?['value'])?['CSM Email']`  (this is the only recipient)
    - Subject: `Monster edited their communication log`
    - Body: who (`Editor/DisplayName`), when (`Modified`), link (`Link to item`), and if `length(body('New_rows'))` > 0, a list of the new items: `join(body('Select_new_titles'),', ')` (add a **Select** over `body('New_rows')` mapping `item()?['Action Items']`).

## Test (use a fake row, not real client data)
1. Sign in as a guest/test external account (or temporarily remove the `@kensingtoncorporate.com` check in step 9).
2. Add a row with an Action Item and no dates. After ~2-3 minutes: Date Added is filled and the CSM gets one email listing that item.
3. Set its status to Completed. Date Completed fills, Days to Resolve shows a number, Dashboard shows the average.
4. Edit as a Kensington user: dates still stamp, **no** email.

## Notes
- **Monster's 227 existing rows are marked `Added By = Legacy`** so the flow skips them (otherwise it would stamp today's date on all of them). Only rows added from now on get dates and count in the average days to resolve.
- Monster file: `Monster - Communication Log.xlsx` (built by `make-monster.js` from the MEC ROADMAP Task Tracker tab). The extra `Client Notes` column is Monster's own notes column.
- **Update a row matches on Action Items**, so two rows with exactly the same text conflict. Keep item names unique.
- The flow edits the file itself (dates). That re-triggers the flow once, but nothing is left to stamp and the editor is Kensington, so no email goes out.
- It sees that the file changed, not which cell, apart from the new rows it lists.
- If a guest's email looks like `name_company.com#ext#@kensingtoncorporate.onmicrosoft.com`, the `#ext#` check in step 9 covers it.
