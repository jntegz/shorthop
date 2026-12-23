# Changelog

What changed in each Shorthop release, and what to do when you upgrade.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [2.0.7] - 2026-12-23

A review of the whole code for wasted Cloudflare usage, slow paths, wrong revenue figures and security. No feature changes, but an install reads far fewer database rows, redirects don't wait for the database, and several revenue figures are corrected. Read **Upgrading** before you update.

### Fixed: revenue figures

- **Changing a website's currency** either finishes or changes nothing. On Workers Free it could stop halfway on a long history, and the old amounts stayed under the new currency. The same goes for changing how sales are credited. A payment or subscription that changes at that moment no longer keeps an amount in the old currency: the daily job converts it.
- **Stripe payments in ISK and UGX** were shown 100 times too high. Stored ones are corrected by the update.
- **Currency units no longer depend on the runtime.** They came from the JavaScript engine's own tables, which differ between versions (for HUF and IDR, for example). They are now a fixed list from ISO 4217. Amounts converted from or to HUF and IDR were off by a factor of 100, and the update has them converted again. Every stored amount now says which rule it was stored by.
- **Disputes that end without a loss** give the money back: Stripe's closed early warnings, PayPal disputes the buyer cancelled and Dodo's `dispute.cancelled`.
- **Two part payments of one PayPal order** count as two, not one. Two Stripe events about one sale that arrive together count as one, not two.
- **MRR of Stripe and Paddle subscriptions** adds up all their items, not only the first. A price that isn't known (tiered or metered) counts as unknown, not 0 and not the price before it, and the latest payment stands in for it. A new price for which no exchange rate is known yet no longer keeps the old price's value; it is converted once there is a rate.
- **Importing past payments** keeps refunds on their own date, includes Gumroad refunds, and can go on from where a failed import stopped. The hint says what each provider's import leaves out.

### Fixed: links and the admin

- **Deleted and edited links stay that way** while many links are published at once (Republish all links, an import, the malware check). A link deleted at that moment could go on redirecting, and an edit could be undone for visitors.
- **A link made again right after it was deleted** keeps working. Removing the old one's record could take the new one's with it, so the new link answered "not found" until it was saved again.
- **The command bar** opens what you typed. Pressing Enter before the search had caught up could open a result for the text before.

### Changed: less of your Cloudflare allowance

- **Database reads.** A sale read the website's whole visit history, a tracked click all of that link's clicks, and a link's statistics every link's. Each now reads only its own rows.
- **The dashboard** keeps the totals of finished days until the next nightly summary, so a refresh reads only today.
- **The admin stops refreshing** after 10 idle minutes on every page, not only on some, and catches up when you come back. Searches wait until you pause typing.
- **The website script is a static file**, minified (26 to 13 KB), at the same address. Loading it no longer uses a Worker request.
- **Page-speed reports write nothing to D1**, so on Workers Free the day's budget covers about 7,000 typical website visits instead of 5,000 to 6,000.
- **The nightly summary** writes about a quarter fewer rows.

### Changed: faster redirects

- **A redirect doesn't wait for the database.** The list of tracked websites used to be read again now and then while a visitor waited. It is now refreshed after the response, and only a freshly started Worker reads it before one, for at most half a second. A list more than five minutes old is waited for too, for at most 0.2 seconds, so a click doesn't follow settings from hours ago.
- **Installs from the Deploy to Cloudflare button** no longer write to the database each time the Worker starts.

### Security

- **Passkeys without Cloudflare Access:** in password-only mode, anyone could ask for a passkey sign-in again and again, which cancelled the one you were in the middle of and used up database writes. A challenge now stays with the browser that asked for it.
- **Payment webhooks** check at most five signatures. One unsigned request could make the Worker check about 1,900.
- **Changing your password** stops at the limit also when guesses arrive at the same moment.
- **Invented page names** can't fill the database: the daily totals keep the most used names per website and list (Free 500, at most 3,000 rows a day in all; Paid 5,000).
- **The optional bot check (Turnstile)** lets a login through without a check only when Cloudflare can't answer or no longer knows `TURNSTILE_SECRET`. Any other error answer used to count as an outage too.
- **Code Mode** can no longer make your Shorthop call an address on the spot. Text an assistant reads could have asked its code to put data in a link's address, have a destination check open it, and delete the link again. Code can't start destination checks or test and resend webhooks any more, nor download payments as CSV. The host names of links it writes are looked up by the half-hourly run instead of at once, so the malware warning on such a link comes later: usually within 30 minutes, at night (UTC) up to a few hours. [SECURITY.md](SECURITY.md) says what an assistant's key can still send out.
- **Testing a webhook** takes the permissions of the events it carries, as changing it already did.
- **A bio page's social links** are looked up as malware and phishing and checked by Link health, like its buttons. Networks that refuse automated checks show as "can't check". A social link can't be one of your own short links: add those as a button. One that is already on a page stays, and the page can still be saved.
- **Uploads and repeated requests** have limits. Images: 120 a minute per person, and 100 in 24 hours for the whole workspace on Workers Free (Paid: 5,000), because each one uses up a write that links are saved with. Tests of a webhook, resends of a delivery, checks of a payment connection and starts of an import wait 5 seconds.
- **A typo in `ADMIN_AUTH`** closes the API as well as the admin. While Cloudflare Access is on but not set up, personal API keys don't work, and neither does the key of someone who has no password.
- **Payment connections** can't name any of Shorthop's own settings as their Cloudflare secret. A few newer ones were missing from the list.
- **Papa Parse 5.7.2**, which reads CSV imports in your browser, with the fix for [GHSA-2m3w-6mh6-8j3w](https://github.com/advisories/GHSA-2m3w-6mh6-8j3w): a crafted file could freeze the page. For development, newer Wrangler and Cloudflare plugins with fixes in `ws` and `semver`.
- **Vite 8.3.7** for development, with the fix for [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7). It only concerned a development server opened to the network (`--host`), not a deployed Shorthop.
- **Sending an old webhook delivery again** answers with the delivery also when it isn't among the latest 100. The API sent an empty answer.
- **Campaign reports** show the links the tag has now. After a tag moved from one link to another, the old link's numbers could stay for five minutes.

### Upgrading

1. **Update as usual.** Three migrations: `0054` adds an index on tracked clicks and makes the one on daily totals smaller. `0055` marks which units each stored amount is in. `0056` makes a bio page's social links destinations, has pages with them looked up again, and adds a small index on uploaded images. The new version corrects the wrong amounts when the next payment arrives, or in its first run at half past the hour (steps 2 and 3). If that fails it is tried again every hour, and payments and destination checks go on meanwhile; only Stripe payments in ISK and UGX are refused until then, and Stripe sends them again. Building the indexes writes one row per tracked click, daily link total and missed path you have stored, once. On Workers Free with tens of thousands of them, update when little else is happening, because those writes count towards that day's 100,000.
2. **If you take ISK or UGX through Stripe:** payments in your website's own currency are right after that. The half-hourly run converts up to 200 others on Free and 500 on Paid. The rest count as 0 until the next nights' 03:00 UTC runs. A backup made before this update still holds the old amounts. Restored with this version's script, they are corrected in the same way.
3. **If a website is in HUF or IDR, or is paid in them:** its converted amounts are cleared and worked out again, in the same steps of 200 or 500. What waits counts as 0. **Match again** in the website's Payments list does the next batch at once. Backups are the same as in step 2.
4. **If you take HUF, IDR, COP, PKR or a similar currency through the API, PayPal or FastSpring:** older payments may now show 100 times too low. Check a few, and correct them with the command in [SETUP.md](docs/SETUP.md#old-amounts).
5. **Password-only mode:** change your rate-limiting rule from "equals `/_admin/login`" to "starts with `/_admin/login`", so it also covers the code step and passkeys ([SECURITY.md](SECURITY.md#password-only-mode-add-a-rate-limiting-rule)).

For scripts: `GET /api/links?light=1` leaves out click counts, checks and shares, for lists that need only the links.

## [2.0.6] - 2026-12-17

The headline is **backup destinations**: while destination checks find a link's destination down, visitors go to a backup you chose, and back once it works. The release also tells link previews and AI agents apart from people in your statistics, gives A/B splits a steady variant per person and results per variant, takes conversions from your server, exports your links as redirect rules for another web server, and fixes the findings of a December security audit. Read **Upgrading** before you update.

### Added: a backup destination per link

In the link form, under destination checks: **Backup destination**, then its address.

- **While checks confirm the destination is down** (3 failures in a row), the link sends visitors to the backup. After the first check that finds the destination working, it sends them back. Smart routing rules still apply: the backup stands in for the link's own destination only.
- **Checked sooner:** a link with a backup is always checked, at least hourly, and a failure is tried again on the next two half-hourly runs, so the switch usually comes within two hours. Saving a backup brings the next check forward, and a backup added while the destination is already down is used at once.
- **Clicks still cost one KV read.** Only links that switch are republished: on Workers Free at most 2 a run (Paid: 100), the rest in the next run.
- **Where you see it:** the alert email, a **Using backup** badge in the links list, Link health, the link page and its history. Webhooks carry `backup_url` and `using_backup`.
- **Not allowed** on bio pages, file links and links set to never be checked, or when it's the same address as the destination. Turning automatic checks off, disabling the link or letting it expire ends the switch.
- **In the API:** `backupUrl` when creating or changing a link, in imports and in the JSON export; `usingBackup` on every link.

The backup is looked up at Cloudflare's security DNS like the link's other destinations, and only visitors sent to a flagged backup see the warning. Clicks sent to the backup count for the link as usual.

### Added: bots by kind

The **Bots and previews** tab (on the overview and each link page) lists kinds instead of single names: link previews, AI agents, AI crawlers, search engines, scanners and scripts, and other bots, each with its top names underneath and a hover note on what it covers. The bots figure says, for example, "80 previews · 20 AI · 10 other".

- **AI agents** (ChatGPT-User, Claude-User, Perplexity-User and others: an assistant opening the link because a person asked it to) are told apart from **AI crawlers** (GPTBot, ClaudeBot, CCBot and others, collecting pages for training or search). Requests signed with Web Bot Auth (a `Signature-Agent` header) count as AI agents, unless their user agent names a known bot.
- It applies to every day already saved, because the kinds are worked out when statistics are read.

### Added: A/B results per variant

- **The same person gets the same variant all day.** A split used to choose again on every click. It now places each person by a hash of their IP address, browser, the UTC day and the link, with a secret. Still no cookie, and nothing is stored.
- **Results per rule and variant** on the link page, for destinations on your tracked websites: visits, conversions, sales, revenue and revenue per click. A variant is marked **Leading** once it beats the runner-up by more than chance (a two-proportion test at 95%, with at least 100 clicks each). Sales and revenue need **See revenue**.
- **In the API:** `GET /api/sites/by-link/:domain/:slug/routes?from=…&to=…`, and the `link_route_results` MCP tool.

### Added: conversions from your server

`POST /api/sites/:id/events` with `{ "name": "signup", "ref": "<shorthop.ref()>", "props": { "plan": "pro" } }` (or a `visitorId` instead of `ref`) records a conversion only your server sees, such as a confirmed signup or a qualified lead. It counts as a goal of that visit, with its source and short link, in goal lists, funnels and conversion rates, and in the variant results above. It needs **Manage websites**, and is ignored while the site's tracking is paused, for an erased visitor, and past the day's budget on Workers Free.

### Added: your links as redirect rules for another server

Settings → General → **Exports** writes your plain links as redirect rules for **nginx**, **Apache** (mod_rewrite), **Caddy** or a **`_redirects`** file (Netlify, Cloudflare Pages), so they keep working without Shorthop. With several domains, each file is for one domain. Links a static file can't serve (a password, smart routing, a file, a bio page, a visit limit, off, expired, broken or flagged as unsafe) are left out and counted in the file's header, which also notes end dates and passed-on parameters the file can't keep. Clicks aren't counted there. In the API: `GET /api/export/redirects?format=nginx|apache|caddy|netlify[&domain=…]`.

### Security

Fixes from a review of the whole code on 12 December 2026.

- **Owners' passkeys go with the owners' password.** A passkey added under the old `ADMIN_PASSWORD_HASH` (or `SESSION_SECRET`) is removed at the next owner sign-in or passkey attempt, so someone who learned the old password can't keep a way in.
- **Code Mode can't create or change webhooks,** and preview fetches made from it drop the address's query and fragment, so a script can't carry data out. Its results are marked as untrusted text, and its description no longer promises "no internet".
- **PayPal:** a delivery that already carried one event can't carry another, because PayPal signs only a CRC32 of the body.
- **Webhooks:** a protected link's backup address stays hidden from receivers that hide protected links. Deleting a webhook needs the permissions its events need, and the list shows only the origin of a webhook whose events you can't see.
- **Test emails and manual runs** (the health test alert, the digest test, the rollup, **Check problems now** and **Check now**) go through once per interval, also when several arrive at once.
- **A shorter Advanced tracking retention** applies to clicks already recorded too.
- **Bio pages:** each button's address is looked up at the security DNS, and a flagged one shows the warning before the page.
- **Smaller fixes:** a manager's key revoke can't reach someone just made an admin; new recovery codes end your other sessions and send an email, like every other two-factor change; a password change in Settings sends an email too; a website with identified visitors needs **See revenue** to delete; `identify` ignores erased visitor ids; the erasure ledger counts a visitor as refused when it can't be read; a deleted link leaves campaign reports; spike alert subjects never quote a source; path globs can't be made slow; refused deliveries don't hide a real connection error; backups can't plant passwords, factors or secrets in a restore; refused requests are logged.

### Changed

- **A/B splits are steady per person per day** (see above), where each click used to choose on its own.

### Upgrading

1. **Update as usual.** Two migrations: `0052` adds `backup_url` and `backup_on` to links, and `0053` adds the route of a visit and of a checkout click. Nothing existing changes.
2. **Owners' passkeys** belong to `ADMIN_PASSWORD_HASH` from now on. Those added before this release keep working until the password changes.

#### Changes that can break scripts or habits

- **`DELETE /api/shares/:id`** answers 409 for a share that still works: revoke it first.
- **Code Mode** can no longer create or change webhooks (`POST /webhooks`, `PUT /webhooks/:id`).
- **`GET /api/webhooks`** shows only the origin of a webhook's URL (with `urlHidden: true`) to people who can't see all its events.
- **`DELETE /api/webhooks/:id`** answers 403 for a webhook with events you can't see.
- **Manual runs and test emails** can answer 429 when asked again too soon.

## [2.0.5] - 2026-12-05

The headline is **file links**: a short link that opens a file you upload, such as a pitch deck or a menu, which you can replace without changing the link. The release also lets admins choose how long link history is kept, adds tag suggestions and a digest summary from Workers AI, and fixes password-protected links and statistics pages, which since 2.0.4 refused the right password in Chrome.

### Added: file links (optional)

A short link can open an uploaded file instead of sending people to another address: a pitch deck, a menu, a CV. For installs with an R2 bucket bound as `FILES` ([docs/SETUP.md](docs/SETUP.md#files)); without it, nothing changes.

- **Create one** by choosing **File** as the link type and dropping a file of up to 95 MB. PDFs, images, audio, video and plain text open in the browser, or are saved if you prefer; everything else is saved.
- **The link stays the same when the file changes.** Replace it at any time; the link's history can bring an earlier version back.
- **Each visit is one click,** however many requests a PDF viewer or video player makes. The address a visit leads to works for 12 hours, or 4 on a link with a visit limit; a player still reading after that stops instead of being counted again. Passwords, visit limits, end dates, Advanced tracking and webhooks work as on any link. Turning the link off, changing its password or replacing the file also ends the addresses visitors were given before.
- **No surprise bill:** all files together may take 8 GB until you change it in Settings → General → **Files**, which also shows what's used and deletes files no link uses any more.
- **In the API:** `POST /api/files?name=deck.pdf` with the file as the body, then `file: { key }` when creating or changing a link. `target` may be left out; it's the fallback address, the main site by default. Links carry a `file` field, webhooks name the file, the MCP tools show it (a new destination set through them replaces it), and `status=file` lists file links.

The files themselves aren't in backups or exports, only which link opens which file. Destination checks leave file links out.

**Upgrading:** one new database migration, applied by the deploy. File links are off until you turn them on: Settings → General → **Files** shows how, step by step, and so does [docs/SETUP.md](docs/SETUP.md#files).

### Added: more from Workers AI (optional)

For installs with the `AI` binding. Without it, nothing changes.

- **Tag suggestions:** **Suggest** next to Tags in the link form picks up to three of your existing tags that fit the destination. It never makes up a new one, and leaves out tags you may not add. `POST /api/previews/ai/tags` does the same.
- **An AI summary in the weekly digest,** off until you switch on **Start with a short AI summary** in Settings → Statistics & email → Weekly digest. Up to three sentences above the figures, marked as written with AI. The Worker works out the facts, and the model picks the ones that matter most. Its own wording is used only when it can't mean anything but the fact; otherwise the Worker's sentence is. If the model fails or is slow, the digest goes out as before. The week's figures, revenue included, go to Workers AI on your own account; nothing visitors can write does.
- **AI Gateway:** set `AI_GATEWAY_ID` to a gateway on your account, and Workers AI requests go through it. A suggestion for the same page then comes from its cache for a day, and the dashboard shows what's used. Gateways log requests' text unless you switch that off; the digest's request asks the gateway not to log it or answer from its cache.

### Added: you choose how long link history is kept

Settings → Links → **Link history**, for admins. A deleted link can be restored for 30, 90 or 180 days, a year or forever, and earlier versions are kept for 90 days, a year, two years or forever. Until you choose, it stays as it was: 90 days and a year. A shorter time deletes what is older at the next daily cleanup, at 02:00 UTC. Links themselves are only deleted when someone deletes them.

In the API: `PUT /settings/history` (admins, signed in), `history` in `GET /settings`, and `workspace.deletedDays` in `GET /me`.

### Fixed

- **Restoring deleted links past the newest 200:** after deleting more than that, the older ones couldn't be brought back although their history was still there. Every one can now, and Recently deleted shows them all, 200 at a time. `GET /deleted` takes `before` and answers with `next`.
- **One very busy day stopped saved statistics.** A day with more than 10,000 combinations of link, country, device and source couldn't be saved, and the daily rollup tried it again every night without getting to the days after it. It is now saved with its totals right and only its smallest breakdown rows left out. Days still waiting are saved by the next runs, as far back as Analytics Engine keeps them (about 90 days). On Workers Free, a backlog with busy days is now caught up too.
- **Two scheduled jobs finishing at the same moment** could erase each other's result, so System status showed the wrong one. It happened most easily on Mondays at 07:00 UTC, when the digest and the destination checks run together.
- **Password-protected links and statistics pages didn't open in browsers such as Chrome** since 2.0.4: the right password answered "Something went wrong. Try again." The form is now recognised as the page's own, and forms on other sites are still refused.
- **Searching links for more than 48 characters** answered with an error, because D1 refuses longer patterns. The links list and the CSV export now find text of any length.
- **The history of a deleted link that had a password** showed its destination and notes, as they were before the password was set, to people who can't edit links. It's hidden now, also when the slug is used again.
- **Switching a new link from Bio page back to Redirect** left your main site filled in as the destination.
- **Removing a domain** also deletes its links' history, which nothing could restore from and which stayed in the database. Its shared statistics pages end too: an old address could show the statistics of a new link on the same slug.
- **Stripe one-time payments failed from a site's second one on.** D1 refuses `LIKE` patterns over 50 bytes, and a Checkout Session id has about 66. The webhook answered 500, and the payment wasn't stored. Payments sent to the API under a long id, the payments search, and filters and reports by a long tag had the same problem. **Import past payments** in the connection's setup to bring in what was missed.
- **Renewals and other payments that name no product were dropped** by a connection with a product filter when another site had a connection without one, also when that was another account of the provider. They are now left to the other site only when both connections share a secret or an event, and never when they renew a subscription the site has.
- **Re-apply erasures** took the source off the revenue of the people it erased again.
- **Only about three visitors were credited to a short link** when many people clicked it in the same second, because their click tokens were the same.
- **Clicks from your own site** (the host of `FALLBACK_URL`) were "referral" instead of "site" in the click webhook, Advanced tracking and the credit of visits and payments.
- **Destination checks that end at a short link** were counted as people.
- **An import stopped at a slug longer than 96 characters** instead of reporting that row.
- **Deleting a link could answer with an error after it was deleted,** without its webhook. Deleting or changing links while a bulk action runs no longer leaves a deleted link redirecting.
- **Sorting links by clicks** took seconds with several thousand links.
- **Logging out** works while the database doesn't.
- **Link health on bio pages and smart routing:** for a dead button or route, **Fix** no longer offers to mark the whole link as no longer working or to change its main destination, and **Check now** reports on that address. Links that open a file or a bio page aren't offered as a destination to copy.
- **Editing a link while someone else saves it** no longer throws away what you typed when the page reloads its data, and saving sends only what you changed. The form says when that happened.
- **Link history** offered to restore a version whose bio page or QR design matched the link already, which the server then refused, and hid the button for one that differed only there.
- **A full restore with a row too long for one statement** (a large setting, a long bio page in a link's history): D1 refused the statement, and with it the whole file. `scripts/restore-backup.ts` now writes such a row as an insert and updates that add the long text in parts, in one file.
- **Sign out** on notice pages, such as "Your access is paused", now ends the session here too, and works with password-only sign-in, which has no Cloudflare Access page to go to.
- **In Settings:** the UTM preview shows `{domain}`, **Remove** next to a domain is only there for admins, and the digest's recipient isn't called "Not set" when it's just not shown. A new Gumroad address asks first, since the old one stops working at once.

### Security

- **Gumroad: invented sales.** With an access token set, a ping for a sale that doesn't exist was stored as revenue, because Gumroad says so with HTTP 200 and not 404. It's refused again. A sale Gumroad can't confirm yet is listed and counts as 0 until it does, its visit reference comes from Gumroad, and it can't change a confirmed one. `site.payment` webhooks carry `payment.unverified`.
- **A full restore forgot that deleted links and older versions had a password.** Brought back from Recently deleted, such a link was open to anyone, and people who can't edit links could see where it went. Backups now record it (manifest version 3), and a restore brings these links back turned off and locked.
- **`identify` from your server without an email** made an email the visitor's browser had claimed count as your server's word, so a privacy request for that visitor could reach someone else's payments. What the server doesn't send is dropped when it first names a visitor.
- **Names of people** can't hold line breaks, which added lines to the emails that name them.

### Changed

- On Workers Free, an import looks up 8 new destinations at Cloudflare's security DNS right away instead of 10. The half-hourly run does the rest, as before.

## [2.0.4] - 2026-11-24

The headline is **two-factor sign-in**: an authenticator app with recovery codes, and passkeys that sign in on their own. The release also adds **Code Mode**, an optional second MCP server for Workers Paid, and fixes from a security review of sign-in, payments and webhooks. Read **Upgrading** before you update.

### Added: two-factor sign-in and passkeys

Settings → Access & security → **Two-factor sign-in**, for owners, people and the admin of password-only sign-in. [docs/SETUP.md](docs/SETUP.md#two-factor) has the details.

- **Authenticator app:** scan a QR code, and the login then asks for a 6-digit code after the password. No session exists until the code passes, after invite and reset links too. Each code works once.
- **Recovery codes:** ten one-time codes come with the first method, for a lost phone. Only their SHA-256 is stored.
- **Passkeys:** sign in with a fingerprint, face or device PIN, without the password. They also finish the second step. Only the public key is stored. The WebAuthn library loads only when it's used, so short-link cold starts don't carry it.
- **Locks and notices:** wrong codes lock per person, like wrong passwords, and a lock is emailed to the person, because someone had their password. Failed passkeys lock per network: the passkey sign-in needs no password, so a per-person lock would let strangers lock someone out. Adding or removing a method, or making new codes, needs a sign-in from the last 15 minutes, ends the person's other sessions and is emailed.
- **For admins:** **Require two-factor sign-in for everyone** in Settings → Security, a 2FA badge in People, and **Reset two-factor sign-in** in a person's ⋯ menu. Recent logins show how each one was completed.

### Added: Code Mode (optional, Workers Paid)

`POST /api/mcp/code` is a second MCP server with two tools. `search` reads the API's OpenAPI document. `execute` runs the assistant's JavaScript in a Dynamic Worker without internet, whose only way out is your API, with the caller's own key: every permission rule applies. At most 50 requests and 30 seconds per run, 30 runs a minute per person, and no IP-address lookups. Settings → API & webhooks → **Connect an AI assistant** has a **Standard tools / Code Mode** switch. `/api/mcp` is unchanged.

### Security

- **Payment claims:** the website collector accepts only the random, prefixed provider ids its script reads from a return page (`cs_…`, `pi_…`, `sub_…` and the like). Order numbers and numeric customer ids, which anyone could count through, no longer claim a payment.
- **Deleting a website with payments, subscriptions, privacy requests or erasures** needs **See revenue**, like changing its retention. A site with only traffic still needs only **Manage websites**.
- **The Gumroad webhook address** carries its secret token only for people with **See revenue**.
- **The digest preview** leaves out websites' revenue for people without **See revenue**.
- **`link.tracked_click` webhooks** carry no part of the IP address, not even masked: subscribing needs only **See click logs**, which is "without IP addresses".
- **Password forms of protected links and shared statistics** refuse posts from other sites before anything is counted, so another site can't use up a visitor's tries.
- **The people's login brake:** one person counts towards it at most 5 times an hour, from however many networks, so one account can't keep everyone else's logins paused.
- **Passkeys go with a new password:** an admin's **Reset password**, a reset link and a password change remove the person's passkeys, and someone waiting on an invite can't sign in with one.
- **The domain setup check** is limited per person, like the social-preview fetch.
- **Admin static files** get `Cross-Origin-Resource-Policy: same-origin` and `nosniff` from `public/_headers`, since they don't pass through the Worker. HSTS comes from the admin page itself, as the `HSTS` setting says.
- **Protected links' password brake** counts a guess against the link before checking it, so a burst from many networks at once can't all get past it.
- **Tracked links** (Advanced tracking): past the public limiter's rate, one network's clicks still redirect but aren't logged, so a loop can't spend the day's D1 writes or flood webhook receivers.
- **The digest preview** also leaves out missed visits and destinations that don't work for people without **Manage link health**.
- **Payments sent over the API** (`POST /api/sites/:id/payments`) say how they matched a visitor only to callers with **See revenue**: a match by email told whether that address is a known visitor.
- **Require two-factor sign-in** also holds back personal API keys: a key works only while its owner has a method.
- **The email setup** (Settings → Weekly digest → Set up email) is changed by admins only. Turned off, it silenced everyone's security notices.
- **PayPal webhooks** older than PayPal's 3-day retry window are refused: PayPal signs only a CRC32 of the body, so a captured delivery could be rewritten and replayed. Its access token is cached per client secret, so a changed secret takes effect at once.
- **Stored secrets** are never encrypted with a key derived from an empty secret.
- **Config comment:** `wrangler.jsonc` no longer suggests a new `SESSION_SECRET` to log everyone out. Without `ENCRYPTION_KEY`, that makes stored secrets unreadable; use Settings → Security → **Log out everyone**.

### Fixed

- The skill's API reference (`skills/shorthop/references/api.md`) lists the Advanced tracking routes from 2.0.3.

### Upgrading

1. **Update as usual** (`npm run setup -- upgrade`, the Update Shorthop workflow, or git). Migration `0050` adds three tables (`auth_factors`, `recovery_codes`, `auth_challenges`) and a `method` column on `login_events`. Nothing existing changes. `setup -- upgrade` also adds the new `CODE_LIMITER` rate limiter to `wrangler.jsonc`.
2. **Nobody is signed out,** and nobody needs two-factor sign-in until they add it or an admin requires it. Before requiring it, set it up for yourself: the switch refuses otherwise. People without it are then signed out at their next click and set it up at their next login.
3. **Code Mode is off** until you want it. On Workers Paid, uncomment `"worker_loaders": [{ "binding": "LOADER" }]` in `wrangler.jsonc` (in a Deploy-button copy, add `[[worker_loaders]]` with `binding = "LOADER"` to `wrangler.toml`), then deploy. On Workers Free, leave it as it is.
4. **Without `ENCRYPTION_KEY`,** authenticator-app secrets are encrypted with a key derived from `SESSION_SECRET`, like the other stored secrets. Set `ENCRYPTION_KEY` before people add apps if you might ever change `SESSION_SECRET`.
5. **Backups leave two-factor sign-in out:** after a restore, people set it up again.

#### Changes that can break scripts or habits

- **`link.tracked_click` no longer has `ip_masked`.** `ip_recorded` still says whether an address was stored.
- **Return-page references (`k` in `/_t/e`)** must look like a provider's own id: `cs_`, `ch_`, `ord_`, `pay_`, `sub_`, `txn_`, `in_` or `pi_`, then 4 to 190 letters, digits or underscores. Anything else is ignored. Shorthop's own script sends only those.
- **`DELETE /sites/:id`** answers 403 without **See revenue** for a site with payments, subscriptions, privacy requests or erasures.
- **`GET`, `POST` and `PATCH /sites/:id/connections`** return Gumroad's `webhookUrl` without `?token=` for people and keys without **See revenue**.
- **`GET /settings/digest/preview`** returns no websites without **See revenue**.
- **`GET /settings/domains/check`** can answer 429 when asked too often.
- **Password posts to protected links and shares** from another site (`Sec-Fetch-Site` other than `same-origin` or `none`, or a foreign `Origin`) are refused as bad requests.
- **Site analytics errors** say "Analytics Engine query failed" instead of the upstream error text.

## [2.0.3] - 2026-11-21

The headline is **Advanced tracking**: an opt-in click log for a single link, with every detail Cloudflare knows about each click and, if an admin allows it, the IP address. It comes with workspace rules, two new permissions and a guide for the people who use it. The release also has a large set of security and privacy fixes across API access, MCP, payments, website analytics, erasure, backups and the update workflow; read **Upgrading** before you update.

### Added: Advanced tracking

Off for every link until someone switches it on: in **Create a new link** (a new Advanced tracking section) or on the link page → More → **Advanced tracking…**. Everything comes from the request Cloudflare already handles and, optionally, the visitor's browser. No outside service is asked about anyone. [docs/ADVANCED-TRACKING.md](docs/ADVANCED-TRACKING.md) has the full reference.

- **The click log** on the link page: each click with its exact time, city, region, postal code, coordinates and time zone, network operator and its reverse-DNS name (kept only when it resolves back to the same address), Tor, VPN-provider, hosting and relay flags, device model, system and browser versions, every accepted language, the full referrer and source, and a number for repeat visits from the same browser and network (V1, V2…). Filter people, email opens or bots, expand any click for every detail, switch to a **map**, export CSV, delete one click or the whole log. It refreshes every 30 seconds.
- **Two modes:** **Without IP**, or **With IP addresses**, AES-GCM encrypted and shown only to people with the new **See IP addresses** permission. IP mode needs a GDPR warning accepted once per link; who accepted it and when is kept.
- **Browser details (optional):** people see a page for 100 to 300 ms that reads screen and window size, time zone, languages, cores, memory, touch, connection type, colour scheme, DNT / GPC and Client Hints, then goes on. A browser clock that disagrees with the IP's time zone gets a "VPN?" hint. Bots, previews and HEAD requests always get the plain redirect.
- **Email-open pixel (optional):** `/_p/<slug>.gif` records each open of an email as an `open`. Gmail's and Yahoo's image proxies and Outlook are told apart from link scanners, and a pixel embedded on a web page counts as a bot. Opens stay out of the statistics, click limits and routing.
- **Notifications:** an email on the first click (and first open) by a person, or on every one at most every 10 minutes, and a new `link.tracked_click` webhook with the IP address only masked.
- **Workspace rules** in Settings → Access & security, for admins: allow tracking at all, IP addresses (**off by default**), browser details, the pixel, the longest retention (90 days by default) and a required written purpose (on by default). Tightening a rule changes the links that break it at once and deletes what is no longer allowed, and every click is checked against the rules as it is recorded.
- **Retention** of 7, 30 or 90 days or a year per link, deleted by a new 03:30 UTC run. **Requests from people:** find or erase one IP address's clicks on every link (`POST /api/clicks/by-ip`, `/erase`).
- **A guide in the admin** at `/_admin/tracking-guide`: what each setting records, a checklist before switching it on, reading the log, email opens and their limits, answering access and erasure requests, and what not to use it for.
- **API and MCP:** `PUT /links/:domain/:slug/tracking`, `tracking` on `POST /links`, `GET …/clicks` and `clicks.csv`, `DELETE …/clicks` and `…/clicks/:id`, `GET /tracking/policy`, all in the OpenAPI reference under Advanced tracking. A read-only MCP tool, `click_log`, never returns IP addresses.
- **Two permissions:** **See click logs** (`clicks.view`) and **See IP addresses** (`clicks.ip`). Admins have both; nobody else gets them until you tick them.

Deliberately not built: WebRTC address leaks, GPS prompts and canvas / WebGL / audio fingerprinting.

### Upgrading

Work through this in order. Read the list of breaking changes at the end of this section before you start.

1. **On every install, check retention first.** Open each website's Settings & setup → Privacy and look at **Customer data retention**. A period set there now covers visit history too, and old visits start being deleted at the first daily cleanup after the upgrade. Choose **Keep until the site is deleted** if you don't want that.
2. **Update, depending on how you installed.**
   - **With `npm run setup`:** run `git pull`, then `npm ci`, then `npm run setup -- upgrade`. `upgrade` rewrites `wrangler.jsonc` for this version, applies the migrations and deploys. It keeps what you added by hand: `ai`, `r2_buckets`, `KV_CACHE_TTL`, your own vars, `workers_dev`, extra bindings and routes, the `PEOPLE_MAIL` sender. A plain `npm run deploy` stops on a `wrangler.jsonc` from before 2.0.3, because that file doesn't say whether Cloudflare's invocation logs are on, and sends you to `upgrade`. It never applies migrations itself.
   - **With the Deploy to Cloudflare button:**
     1. In your copy on GitHub, replace `.github/workflows/update-shorthop.yml` with [this release's file](https://github.com/jntegz/shorthop/blob/v2.0.3/.github/workflows/update-shorthop.yml): open the file → Edit, paste, commit. If your copy has none: Add file → Create new file.
     2. Run **Actions → Update Shorthop → Run workflow**, with the version left at `latest`.
     3. Read the pull request, then merge it. Workers Builds deploys, and the deploy applies the migrations.

     The workflow goes first because a workflow can't update itself and an update never touches `.github/workflows`: the run uses the file your copy has when it starts. With the new one, the release is only read as files, your copy's own updater does the work with install scripts off (a copy from before 1.2.0 uses the updater from 2.0.2, fixed by commit), and the token that can write appears only in the last step. If you skip step 1 the update still works, the old way: the new release's install scripts and code run in a job that can write to your repository.

     Keep **non-production branch builds** off (Workers Builds → Settings → Build → Branch control). An update branch that does reach `npm run deploy` now stops before touching the database.
   - **A copy you update with git:** pull as before and keep the new entries when `wrangler.toml` conflicts.
3. **What gets applied.** Migrations `0038`–`0049` add columns, indexes and four tables and rebuild one view (`0047`–`0049` are Advanced tracking: a `tracking` column on links and the click log's two tables). No row is deleted, but three change existing data: Gumroad payments on connections without an access token are labelled unverified, PayPal subscriptions already canceled or ended get the date Shorthop stored that (past churn can move to a later month), and only matches through an email your server reported still count as proof of who paid.
4. **One new setting, `WORKERS_DEV_ADMIN`.** `"off"` stops the workers.dev address serving the admin, the API and shared statistics pages once `SHORT_DOMAINS` has a domain. Short links keep working there. `setup -- upgrade` writes `"off"`, except where `workers_dev` is on: there it writes `""`, so the admin you may rely on at that address stays. Your value is kept from then on. Deploy-button copies get `""`.
5. **Then, by hand:**
   - **Give a permission** to everyone, and every API key, that should keep reading links (see below).
   - **To use Advanced tracking,** tick **See click logs** for the people who should see click logs (and **See IP addresses** only for those who need them). Recording IP addresses stays off until an admin allows it in Settings → Access & security → Advanced tracking rules. Describe tracked links in your privacy notice: [docs/PRIVACY.md](docs/PRIVACY.md#advanced-tracking) has wording to start from.
   - **Change your scripts** for anything in the list below.
   - **Gumroad:** the Ping setting sends only sales. To record refunds, disputes and cancellations, add the resource subscriptions shown in the site's setup guide. The access token needs the `view_sales` scope: **Check connection** now tests this.
   - **Deploy-button copies without `ENCRYPTION_KEY`:** the "Stored secrets" notice is now a real System status warning, and is included in alert emails if email is set up. Add the secret (32+ random characters) and keep a copy.
   - **A plain `ADMIN_PASSWORD` under 16 characters without Cloudflare Access** now gets a System status warning too. It keeps working: replace it with a long random one.
   - **Take a new backup.** Backups from before 2.0.3 don't record which links had a password: `scripts/restore-backup.ts` refuses them unless you add `--accept-lost-passwords`, and those links then come back open until you protect them again.
   - **After any restore,** or after rolling D1 back, press **Re-apply erasures** in each website's Privacy section.

#### Changes that can break scripts or habits

- **The `API_TOKEN` secret reads less by default.** Unless `API_TOKEN_SCOPE` is `"full"` it can read only `/me`, `/openapi.json`, links (`/links` and each link's dependents, history and click limit), `/deleted`, `/tags`, the link exports, statistics, `/checks`, `/utm-presets`, `/qr/default`, `/settings`, `/settings/health` and `/settings/version`. Everything else answers 403, including webhooks, shared-statistics lists, all of `/sites/*`, `/settings/not-found`, `/settings/dead-link` and the digest preview. Missed visits are closed too: `/stats/misses` and `/stats/recent?event=miss` answer 403, and a plain `/stats/recent` leaves them out. Use a personal API key, or set `API_TOKEN_SCOPE` to `"full"`.
- **No permission means no links.** A person with no permission ticked can still sign in, but sees a notice instead of links; admins and managers are unaffected. An API key needs a permission other than Personal API keys, or link routes answer 403. Existing people and keys aren't changed for you: tick what each should have.
- **The "View only" preset is now "View links and statistics"** and grants See statistics. There is no links-only role any more.
- **Where a password-protected link goes needs Edit links.** Without it, `target`, notes, UTM template, routing and bio come back empty and `links.json` leaves those links out. This also applies to the default API token.
- **Mail settings are session-only.** `PUT` and `DELETE /api/settings/mail` no longer work with a key or token. For those, `digestProblem` is `null` and `POST /settings/digest/test` no longer gives the failure reason.
- **`/api/settings/health` says less to keys and the default token.** Every check keeps its status, but `detail`, `fix` and `docs` come only for storage, analytics, rollup, destination checks, website events, domains and the fallback URL, and not when a check is in error. `lastAlert` is `null`.
- **API keys pause with their owner.** A key stops working while its owner waits on a new invite link after a password reset, and every non-owner's key stops while `ADMIN_AUTH` is `password`. They work again once the person has a password or Access is back.
- **Searching payments moved to POST.** `GET /sites/:id/payments` and `payments.csv` answer 400 when given `q`. Use `POST /sites/:id/payments/search` or `/search.csv` with the term in the JSON body.
- **`http://` destinations are refused on import,** row by row with the reason, and no edit can set a new one, on imported links too. A link that already has that exact `http://` address keeps it, and a full restore keeps it.
- **Importing `links.json` turns off a link that had a password,** unless the existing link still has one. Set a new password, then turn it on.
- **Restoring a version keeps the link's current password.** To take the version's password, or its lack of one, tick the box in History or add `?password=version` to the restore call.
- **`X-Shorthop-Domain` works on localhost only.** `check-slugs --base` against workers.dev now reads the primary domain: use `--per-domain`.
- **Payment webhooks answer 503 instead of 429 when rate limited** (`/_pay/`, with `Retry-After`), because Gumroad doesn't retry a 429. They also answer 503 after storing an event that still needs a retry. Adjust monitoring that watches for either.
- **`site.traffic_spike` is capped at three webhooks per site and run,** biggest first. The first carries `other_sources` and `other_sources_visits`. The alert email lists ten sources.
- **Retention now removes visits** on sites that set a period: those last seen before it are deleted, up to 2,000 a day across all sites on Workers Free and 20,000 on Paid. A visit a payment is credited to stays only as its source, channel, referring host, campaign tags, short link and day: its visitor, pages, exact times, location and device go, so revenue by page, country or device shows it under an empty value. Older visit and visitor counts go down.
- **Global Privacy Control and Do Not Track now apply whatever the site's setting says.** For such a browser, `identify` is ignored, there is no checkout reference (`shorthop.ref()` gives `null`, and `shorthop.ref(callback)` calls back with `null`), return-page references and checkout clicks aren't used for matching, and a short link to a hosted checkout adds no reference. **Respect Global Privacy Control and Do Not Track** still decides only whether the browser gets a visitor ID. Checkouts should go on without a reference.
- **A checkout reference no longer says who paid.** It still credits the visit, but copies no email to the visitor and doesn't widen a privacy request. Only an email your server reported, or `visitorId` sent with `POST /sites/:id/payments`, counts as proof. Visitors linked only by a browser-claimed email or a reference are left out of lookups, exports and erasures unless you tick them (`"include": ["claimed_email", "payment_reference"]`); responses may carry `unproven` and `otherPayments`.
- **Erasing someone changes ids.** A stored `session_id` or `credited_session_id` of their payments no longer matches, and `POST /sites/:id/identify` answers `{ "ok": true, "ignored": "erased" }` for a refused browser ID.
- **Payment details:** `POST /sites/:id/payments` answers 409 for an id another site holds. On a connection with a product filter, a charge naming no product counts only if it carries a visit of that site, or no other site has an enabled connection for the provider without a filter. Pasted Gumroad webhook tokens need 24 characters. Payment CSVs gain `flag` and `unverified` at the end, and negative amounts are plain numbers.
- **Pass-through links:** a parameter the destination already has keeps the destination's value. Before, both were sent.
- **Link history** shows `admin · session 1a2b3c4d` and `api-token · network 1a2b3c4d` instead of `admin` and `api-token`.
- **Bio pages:** buttons and social links follow the rules for link destinations, and a button can't be a pasted address on your own short domains (pick the link). A saved page keeps working until its next save, but a button or social link that breaks the rules, for example with a username or password in its address, is left out of it.
- **Workers Free:** the collector's daily limit is now 60,000 database rows written, about 5,000 to 6,000 typical visits, instead of 15,000 events. A site can stop recording earlier or later in the day than before.
- **Tracker:** `data-api` must be https or the page's own scheme, or tracking stays off. With `data-hash`, only `#/route` and `#!/route` count as pages. Paths, goals, UTM tags and `ref` values that look like emails or tokens are stored as `[email]` or `[redacted]`. The built-in banner no longer says "No ads, no sharing": set `data-consent-text` if you relied on it.
- **MCP:** `tools/list` shows only what the key may use. `fetch_preview` is no longer marked read-only, takes https addresses of up to 512 characters, drops query strings and returns short fields.
- **Logs:** Cloudflare's invocation logs and traces are turned off in the config, because addresses can hold secrets. The Worker's own logs stay. Turn them on in the dashboard while debugging; `"invocation_logs": true` set in `wrangler.jsonc` after this upgrade is kept.
- **Backups:** `GET /_admin/api/backup/:table` pages with `cursor` (the previous page's `next`) instead of `offset`. Manifests are version 2.

### Security

- **Browsers have less say over payment credit.** A return-page reference counts only from an hour before the payment to 24 hours after it, or around the time the provider says the checkout began (Stripe Checkout, Paddle). It is a low-confidence match, and the buyer's own return page replaces one sent earlier from another visit. Visitors can't set the reference on a pass-through link to a hosted checkout. Short-link click tokens are tied to their site, count only exactly as issued, and one credits at most three visitors per ten minutes per Worker instance.
- **Gumroad pings are checked against Gumroad.** With an access token, a sale is stored as Gumroad's API reports it, and a ping is refused only when Gumroad says the sale doesn't exist. A refund, dispute or cancellation counts as confirmed only when Gumroad's answer says so. Otherwise it is kept and labelled unverified until a later delivery or an import confirms it: an unverified refund or dispute of a confirmed sale counts as 0 in revenue, and an unconfirmed cancellation leaves the subscription as it was and shows in System status. Without a token, payments are labelled unverified.
- **Payments stay with their site and in order.** A payment or subscription id held by another site isn't overwritten and is never announced under the wrong site. An older subscription event can't overwrite newer state.
- **Erasure reaches further.** A kept visit gets new ids, so it can't be joined to Analytics Engine events. A payment credited to a visit that stays moves to an anonymous copy of it, so revenue by source doesn't change. Return-page references and short-link clicks of the payment go, and its provider ids can't be tied to a visit again. Erased browser IDs are refused for 400 days, as keyed hashes only.
- **Withdrawing consent reaches the server,** which refuses that browser ID for 90 days, up to 1,000 IDs per site and day on Workers Free and 20,000 on Paid. Past that the browser still drops its ID.
- **A password-protected link can't come back open** from a backup restore or a `links.json` import: it returns turned off. Restoring a version can't silently change its password.
- **Admin:** state changes from another site's page are refused. Invite and reset pages no longer load the bot check's script. Preview images on other sites load only when you ask. Forms filled in by a link, and text taken from a destination page or written by AI from it, are labelled.
- **MCP:** tool arguments can no longer reach other API routes, and results holding other people's text are labelled as untrusted. Labels don't stop prompt injection: limit what an assistant's key can do.
- **Logs and limiters:** logs of unexpected errors no longer contain share, invite, reset or payment webhook addresses, and rate limiters get a keyed hash of the network instead of its address.
- **Outbound requests** also refuse the documentation and benchmarking address ranges when written as IP addresses. `HEAD` on a link flagged as malware or phishing no longer reveals the destination.
- **The new Update Shorthop workflow** checks that the release's version matches its tag and refuses a version older than yours unless you tick **allow downgrade**.
- **CSV exports** share one formula-safety rule, including the QR code ZIP.

### Permissions

- **Password-protected links:** without Edit links, the destination and notes are hidden in lists, search, history, the deleted list, exports, top links, destination checks and "Check now", and a webhook's delivery log. Search and same-destination lookups don't match the hidden values.
- **Webhooks:** one created, or pointed at a new address, by someone without Edit links isn't sent where protected links go, until someone with Edit links saves it. Existing webhooks keep receiving what they did.
- **Adding a tag that feeds a shared report** needs See statistics, plus See revenue if the report shows revenue. An expired report counts, because extending it brings back every link with its tag. A revoked one doesn't.
- **Visitor IDs in a website's live view** need See revenue.

### Fixed

- **Weekly backups** read about 1,000 rows per page however deep the table is, copy links, settings, people and payments first and visits last, and carry on from where they stopped on the following days instead of starting over.
- **A full restore works.** `scripts/restore-backup.ts` turns a downloaded or R2 backup into SQL for a migrated database. API keys, webhooks and shares come back switched off, people need new invites, and visits without a visitor ID come back as anonymous visits, so older unique-visitor counts go up.
- **`npm run setup` keeps your hand-added settings,** such as R2 backups, Workers AI and `KV_CACHE_TTL`.
- **`links.json`** carries bio pages, "no longer working" marks and replacements, where a turned-off link sends visitors, and destination-check settings.
- **Overlapping edits** no longer overwrite each other's fields, and the published link ends up matching the database when saves finish out of order.
- **Login:** failed attempts from many networks no longer lock you out of a network you signed in from in the last 30 days. That network keeps its own limit.
- **D1 writes:** attempts refused anyway (a locked network, a link's brake) write nothing, and on Workers Free wrong API keys and tokens are recorded up to about 5,000 a day. Past that they are still refused.
- **Gumroad partial refunds** are stored at the refunded amount. When it can't be worked out, the refund counts as 0 and is flagged.
- **Refunds and exchange rates:** a refund above its charge is capped and flagged, also when it arrives before the charge, and refunds together can't exceed it. One in another currency or without a charge is kept and flagged. Impossible exchange rates aren't stored, and jumps of 3x or more are reported.
- **Sites sharing a provider account:** a charge goes to the site whose visit it names and a refund to the site with its charge, in either webhook order. A row another site stored first moves only if that site's copy of the event agrees, and without the email and customer ID stored with it. Otherwise the first site keeps it and the other's is counted in System status.
- **Slow payments and trials:** a return page matches a Stripe bank debit or Paddle payment that settles days after checkout, and a subscription reference stored before the upgrade still matches, at low confidence, until it expires after 90 days.
- **FastSpring batches on Workers Free** are stored in steps across FastSpring's retries. The connection shows what is waiting.
- **PayPal cancellations** are dated when they happened, not when the subscription began.
- **Webhook queue:** payments go first, traffic spikes last.
- **Re-imported links with a click limit** start counting from zero.
- **Imports from other shorteners:** one malformed Bitly address no longer stops a page, and answers over 5 MB are refused.
- **`shorthop.ref(callback)`** always calls back, with `null` when there is no reference or no answer within 3 seconds. `ref` and `visitorId` may be `null` on `/payments` and `/identify`.
- **Withdrawing consent** takes effect in every open tab of a consent site.
- **Day-salt deletion** is retried.

### Changed

- **Destination checks run 44 times a day** instead of 45: the half-hourly cron's 03:30 UTC run now does Advanced tracking's retention and VPN lists. It costs one query while no link is tracked.
- **The admin's link form** sends only the fields you changed.
- **Turning off or protecting a link** now says it can take a minute or two to apply everywhere.
- **Payment alert emails** shorten source and campaign and mark them as reported by the visit.
- **Documentation** says what events hold, what erasure can't reach, and that backups always include your team's emails and names.

### Added

- **Full or Minimal webhooks.** Minimal leaves out customer emails and visit details. Existing webhooks and API-created ones stay Full unless told otherwise; new ones in the admin start at Minimal. `site.payment` gains `match.proves_identity` and `visitor_supplied`.
- **`version` on links.** Send it with `PATCH /links/...` and a stale one answers 409 `version_conflict`.
- **Re-apply erasures** in a website's Privacy section, and `POST /sites/:id/privacy/reapply`. Fuller privacy exports, up to 50,000 visits, listing what they leave out.
- **Revoke API keys** in the People menu. Revoking a key flags the webhooks it last changed, in Settings and System status, until someone saves them.
- **Payment labels:** unverified and flagged payments in the Payments list, the overview and the CSV. **New address** replaces a Gumroad connection's webhook token.
- **System status:** weekly backup state, payment checks, visitor salts past their time, generated secrets still in D1, webhooks from revoked keys and the admin answering on workers.dev. The Security panel lists accounts signed in from several networks.

## [2.0.2] - 2026-11-13

### Upgrading

- **Run `npm run setup -- upgrade`.** It applies the database migrations 0032–0037, writes the weekly digest's cron as `0 7 * * MON` into `wrangler.jsonc` and deploys. Until then `npm run deploy` stops and says what's missing. A copy from the Deploy to Cloudflare button gets both through the Update Shorthop workflow.
- **Stripe:** add the `invoice_payment.paid` event to your Stripe webhook endpoint (the site's setup guide lists every event). With it, a refund or dispute on a subscription invoice finds the payment it belongs to.

### Security

- **Hono 4.13.18.** Versions up to 4.13.15 had five advisories, among them wildcard middleware that the router could skip for some routes, and `mount()` paths that could bypass middleware.
- **Password-protected links:** while a link's brake is on, all networks that hadn't guessed wrong yet get at most 20 tries an hour together, so guesses spread over many networks (an IPv6 /48 holds 65,536 of them) stay bounded. A correct password no longer lifts the brake for the networks that are guessing. Someone guessing from more than 20 networks can use those tries up; then a visitor with the right password also waits until the brake runs out (a minute at first, up to 15).
- **Every destination is looked up at the security DNS:** the link's own and each enabled routing variant, when a link is created, edited, restored, brought back or imported, and in the half-hourly backlog. A lookup that fails is tried again instead of being saved as clean, and a restored older destination is looked up again.
- **PayPal webhooks** are sent back for verification exactly as they arrived. Re-encoding the event could change its bytes and fail a genuine signature.
- **Bio pages behind a password or a click limit** are no longer publicly cacheable or indexable.
- **Short.io import:** the paging cursor that comes back from the browser is checked, so only whole positive domain ids go into request paths.

### Permissions

- **Click counts need statistics access everywhere:** imported clicks on the link page and in its history, a capped link's counter, and the CSV and JSON exports.
- **Webhooks:** changing one, making a new signing secret or sending a delivery again needs the permissions for the events it carries, deliveries still waiting to be sent included. `link.clicked` needs statistics access and `link.health_changed` Link health access. Deliveries of events you may not see are left out of the list, which says how many are hidden.
- **Missed visits in Recent hits** need Link health access, like the rest of the misses report.
- **A password change** cancels any password-reset or invitation link still waiting.

### Fixed

- **Near-miss slugs arrive:** a slug that differs from exactly one link only by case, or carries trailing punctuation from being pasted (`/guide.`, `/guide)`), is sent to the link instead of the not-found page.
- **A destination typed without `https://`** (`example.com/page`) gets it added, and the link form shows the address that will be saved.
- **The weekly digest went out on Sundays:** Cloudflare counts weekday numbers from Sunday = 1. The cron now names the day. A cron no job answers to is logged as an error instead of running the daily job.
- **Payments:** a webhook event counts as seen only once it is stored, so a retry after a failure is processed again. Refunds find their charge for Stripe (through `invoice_payment.paid`, with an API lookup before the same-amount guess, which now refuses when two charges fit), Creem (the webhook and the import share one refund row) and Lemon Squeezy (a first-invoice refund is counted once with its order).
- **Exchange rates** are checked per currency, so payments that can't be converted yet no longer hold up the rest. A site's dashboard says how many payments in the period have no rate yet. MRR follows a change of the site's currency.
- **Attribution:** renewals keep the first payment's credit, also when the site's attribution model changes.
- **Website analytics:** a visit survives giving consent and midnight UTC (a cookieless visit in progress at midnight continues for up to 30 minutes; on consent, what `identify()` recorded before stays with the day's hash, which someone else on the same network and browser can share), simultaneous events no longer create two visits, and the tracker counts pages restored with the back and forward buttons.
- **A malformed routing or bio record** falls back to the link's destination instead of an error.
- **Link health's schedule** counted 48 destination-check runs a day; three of the half-hourly slots do other work, so how often a working destination is checked is now worked out from 45.
- **Stripe import:** a parameter Stripe rejects stops the import with an error instead of quietly skipping that list. A list the account doesn't have is still skipped, and the log says so.
- **Recent hits** no longer passes Analytics Engine's own error text to the browser.

### Changed

- **Less work per run:** the security-DNS backlog is read through an index; on domains whose slugs are all lowercase a wrong-case slug is found with one KV read instead of a database query per 404; recrediting a site reads its earlier payments once; "Online now", the live list, the websites list and the daily rollup have their own indexes; link-health webhooks for many destinations are queued in one batch.
- **Sunday backups:** once the weekly R2 backup is complete, the rest of Sunday morning's half-hourly runs check destinations again.

### Added

- **Confirm a destination Shorthop can't check.** Some sites answer the checker with HTTP 403 although they load for people. On Link health, a "Can't check" row now has **It works**: the destination is listed as working, "confirmed by a person", and is still checked. The first check the site answers properly (a 200, a 404, an error) replaces the confirmation. While the site keeps refusing checks, Shorthop can't see whether the page still exists. Needs migration `0037_check_confirmed.sql`. API: `PUT /api/checks/confirmed`.

## [2.0.1] - 2026-11-03

### Fixed

- **API and MCP addresses in Settings.** With a separate `ADMIN_HOST`, Settings → API, MCP & webhooks showed addresses on the primary short domain, which return 404. They now use the admin host, including the MCP setup, the bookmarklet and the iOS Shortcut. The curl examples under Server API on a website's settings page had the same mistake and are fixed too. Addresses you already copied from these pages need changing to the admin host. `/api/me` no longer returns `workspace.publicOrigin` and `/api/settings` no longer returns `publicOrigin`, so read the address from your instance's admin host instead.

## [2.0.0] - 2026-10-31

A new admin, and the features that make Shorthop a place to move your links to.

### Added

- **A new admin.** Every page is rebuilt in one design: Analytics (the overview and full statistics in one page, with peak hours and System status), All links, the link page, Websites and each site's dashboard, guide and settings, Recent hits, Link health and Missed visits, Import, Settings and an API reference. A sidebar with a ⌘K command bar (press `c` to create a link), a light and a dark theme with a switch next to Log out, and a phone layout with tabs and More. One self-hosted typeface, Hanken Grotesk (SIL Open Font License). The same addresses as before keep working, including links from emails; `/_admin/stats` opens Analytics.
- **Dark mode** for the admin and for the pages visitors see: the not-found and "no longer working" pages (with their own dark colours, and a light/dark preview in the editor), shared statistics, login and the bio pages.
- **Bulk actions** on the Links list: select links (or every link the filters match) to enable, disable, tag, untag or delete them, in parts sized to your Workers plan. Export CSV follows the filters or the selection, tags can be renamed, merged or removed, and the link form warns when a destination is already shortened.
- **Bookmarklet and share target:** "Shorten this page" from the bookmarks bar, and Shorthop in the phone's share sheet once the admin is installed as an app.
- **Revenue from links straight to a checkout:** a short link to a Stripe Payment Link, Lemon Squeezy, Dodo, Creem or Gumroad checkout gets a random reference, so the sale is credited to the link without a website in between (Paddle, PayPal and FastSpring links can't carry one). These clicks never count as website visits. Creem's reference parameter is documented by Creem but not yet confirmed with a real order.
- **Campaign reports:** one shared statistics page for a tag or a set of links, optionally with revenue (per currency), for sponsors and clients. A tag report picks up links tagged later. A report that shows revenue is managed only by people who may see revenue.
- **Import from Bitly, Rebrandly, Short.io and Dub,** by their CSV export or straight from their API (the key is used only while the page reads and never stored). Links on the vendor's own domain (bit.ly, rebrand.ly, short.gy, dub.sh) move onto your domain with the same back-half. A link's page shows the clicks it had before the move.
- **Export and import with every setting** (`GET /api/export/links.json`): routing, previews, QR designs, UTM, limits and notes move between workspaces. Passwords never leave.
- **Backups:** Settings → General → Backup downloads everything as one ZIP, without secrets. Bind an R2 bucket as `BACKUPS` for a copy every week (the newest eight are kept). [How to restore](docs/SETUP.md#restore).
- **AI assistants:** an MCP server at `/api/mcp` for Claude Code, Cursor and VS Code, using your API key and its permissions; an API reference page and `openapi.json`; and an Agent Skills package (`npx skills add jntegz/shorthop`).
- **Workers AI suggestions (optional):** with the `AI` binding, the link form suggests slugs and writes social previews.
- **Live map:** Recent hits opens on a globe of the latest human clicks (city level, rounded to about 11 km), with totals, the top countries and links, a dot-size slider and a domain filter.
- **Click heatmap:** clicks by weekday and hour in your own time zone, for every link and for the whole account.
- **`link.clicked` webhook** (best effort, optionally only for links with certain tags, for at most 120 clicks a minute from one network).
- **Unsafe-destination warning:** destinations Cloudflare's security DNS flags as malware or phishing get a warning page before the redirect, and a badge in the admin. "I trust this destination" lifts it. Set `SAFETY_DNS = "off"` to make no lookups.
- **Bio pages:** a link can be a link-in-bio page instead of a redirect: buttons that are your own short links (so their clicks count, with the source `bio`) or any address, short texts, section titles, social icons, a "Share this page" panel, a photo, and custom colours with contrast warnings. Bio pages have their own view in the sidebar.

### Changed

- Errors are never shown as "no data": a failed request says what failed and offers a retry, confirmations replace the browser's own dialogs, and a payment provider whose connections fail to load hides its switches instead of showing them off.
- Settings → "API & webhooks" is now "API, MCP & webhooks".
- The link editor dialogs (link form, QR studio, routing, previews, sharing) are kept and restyled; the old pages, the old layout and the components only they used are gone, and so is the Recharts dependency.
- The admin's code lives in `src/client/app/`, with its design system documented in [docs/DESIGN.md](docs/DESIGN.md).

### Fixed

- People's passwords are hashed to suit the Workers plan: 25,000 PBKDF2 iterations on Free, so signing in fits its CPU limit, and 100,000 on Paid. Older hashes are redone at the next sign-in.
- Importing past payments works on Workers Free: 3 payments per request, so it stays within the 50 D1 queries a request may make. FastSpring imports too.
- Settings → Short domains → Check setup recognizes a domain on the Worker's own zone. It used to get HTTP 522 there and blame another server. A subdomain without its DNS record yet no longer reads as "doesn't exist".
- An unexpected error gets a plain 500 page that still sends HSTS.

### Security

- **Shared statistics pages** no longer break when someone clicks a link with `?s=__proto__` or `?s=constructor`. Such source tags are ignored, and any already stored show as plain text.
- **Website events on Workers Free:** at most 15,000 are stored a day, so website visitors can't use up the 100,000 D1 rows a day that logins and links also need to write. Past that, events are dropped until 00:00 UTC, and System status warns at 80%.
- **Requests to your own zone** (destination checks, previews, webhooks) go through Cloudflare like a visitor's (`global_fetch_strictly_public`), so your Access and WAF rules apply to them. The preview fetch skips your own short links and is rate-limited per person.
- **Password-protected links and shared statistics:** wrong passwords lock out the network that sent them. After 20 wrong passwords for one link in an hour, only networks that guessed wrong are held back, so a stranger can't lock out people who know the password.
- **Website analytics:** a name or email sent by a page is marked unconfirmed, and a checkout reference sent by a page can only claim a payment from the last 24 hours. Traffic-spike email subjects show only short, single-word sources.
- **PayPal webhooks** without PayPal's signing headers, or with a certificate address outside paypal.com, are refused before Shorthop asks PayPal to verify them.
- **Outbound address checks** refuse more local addresses: `localhost..`, `.localdomain` and more IPv6 ranges.
- **The Update Shorthop workflow** downloads the exact commit it checked: a published release on upstream's main branch.
- **System status, read with an API key,** hides the sign-in, password, secret and email details. The admin still shows them.
- Updated `wrangler`, `@cloudflare/vite-plugin` and `@cloudflare/vitest-plugin`, which clears every `npm audit` finding. CI now fails on high-severity advisories in production dependencies.

### Upgrading

- Apply the six new database migrations (`0026_checkout_links.sql` to `0031_bio_pages.sql`): `npm run db:migrate:remote`, or deploy through Workers Builds, which applies them. Then run `npm ci`.
- Optional bindings, both commented out in the generated `wrangler.jsonc`: `ai` (Workers AI suggestions) and an R2 bucket as `BACKUPS` (weekly backups). See [docs/CLOUDFLARE-FREE-TIER.md](docs/CLOUDFLARE-FREE-TIER.md).
- Links created before this version are checked against Cloudflare's security DNS a few at a time by the half-hourly run.
- **Deploy to Cloudflare copies:** run the Update Shorthop workflow as usual, then copy its new `.github/workflows/update-shorthop.yml` from the release by hand (the summary lists it): a workflow can't update itself. Once your short domain works, set `workers_dev = false` in `wrangler.toml`; the summary reminds you.
- **`npm run setup` installs:** add `"global_fetch_strictly_public"` to `compatibility_flags` in `wrangler.jsonc`, or re-run the setup. Without it, Check setup can't see a domain on the Worker's own zone.

## [1.3.0] - 2026-10-28

### Added

- **Privacy requests** (a site's Settings & setup → Privacy, and `POST /api/sites/<id>/privacy/lookup`, `/export`, `/erase`, `GET …/privacy/requests`): find one person by email, visitor ID or payment ID, export their records as JSON, or erase them. Erasing deletes their identities and visits and removes their personal details from payments, which keep amount, date and credited visit (that visit stays, anonymized), so revenue totals don't change. Erased payments are never matched again, and later webhooks for them arrive without personal details. Each request is logged with who, when and how many records, never whom. Needs Manage websites and See revenue.
- **Customer data retention** per site: after 1, 2, 3, 5 or 7 years, payments lose the customer's email, customer ID and visitor, ended subscriptions their customer ID, and identified visitors who haven't been back are forgotten. Off by default.

- **`ENCRYPTION_KEY`** (optional secret): encrypts stored webhook, share and payment secrets instead of `SESSION_SECRET`, so rotating `SESSION_SECRET` no longer makes them unreadable. Each value is now also bound to what it's for. The daily cleanup moves existing values over; older ones keep working meanwhile. System status suggests it to Deploy to Cloudflare installs, whose `SESSION_SECRET` is kept in D1.
- **`HSTS`** (var): `"host"` (the default) or `"subdomains"` to add `includeSubDomains`. `npm run setup` asks only when a domain is a zone's apex.

### Changed

- Revenue matching: a payment matched by a guess (checkout timing, or an email the browser claimed) no longer records the payer's email on that visitor, and a later payment of the same customer is only as sure as the match it follows (it used to show as high confidence). One payment that fails to match no longer stops the daily retry for the others.
- Changing a site's customer data retention needs See revenue as well as Manage websites.

- Link passwords set on Workers Paid (`WORKERS_PLAN = "paid"`) are hashed with 100,000 PBKDF2 iterations instead of 30,000. Existing passwords keep working.
- Strict-Transport-Security is set once for every response. The admin API no longer sends `includeSubDomains` unless `HSTS` is `"subdomains"`.
- The admin API refuses bodies over 5 MB plus 64 KB (the largest upload).

### Fixed

- Security: `ADMIN_PASSWORD` and `ENCRYPTION_KEY` can't be named as a payment connection's secret; preview fetches refuse private addresses inside IPv4-compatible, NAT64, 6to4 and Teredo IPv6 forms; provider API calls no longer follow redirects with their keys; an admin who isn't an owner can't revoke an owner's API key; the link password form caps chunked bodies too.
- Deleting a website also deletes its traffic-spike history and daily page, goal and outbound totals.
- Revenue: a late, older refund total can't shrink a newer one; repeated Gumroad refunds of a sale are all counted; FastSpring batches without event ids are no longer taken for duplicates.
- A QR design or tracker event with unexpected JSON types is refused instead of failing.
- Dodo Payments: checkout links now get `metadata_sh_ref`, the key the webhook reads, so those payments match their visit by reference instead of falling back to email or timing.
- Peak hours: all 24 hour columns are the same width; before, the hours without a label collapsed to slivers.

### Upgrading

- Apply the new database migration (`0025_privacy.sql`): `npm run db:migrate:remote`, or deploy through Workers Builds, which applies it.
- **Deploy to Cloudflare copies:** the Update Shorthop workflow can't change `.github/workflows`. Copy `update-shorthop.yml` from this release by hand: its token is now limited to the steps that need it.

## [1.2.0] - 2026-10-28

### Added

- **Websites:** analytics and revenue for your own sites. A small script (`/_t/script.js`) records visits, sources and channels, pages, goals (`data-sh-goal`, scroll goals with `data-sh-scroll`, or `shorthop("goal", …)`), outbound clicks and page speed (LCP, CLS, INP). Cookieless by default; a site can instead recognise returning visitors with a first-party ID, always or after consent, with an optional built-in consent banner (`data-consent-banner`). Pause tracking per site. Each site has a setup guide, a live install check, and notes for Content Security Policy.
- **Revenue:** payments from Stripe, Paddle, Lemon Squeezy, Dodo Payments, Creem, Gumroad, FastSpring and PayPal arrive as verified webhooks at `/_pay/<provider>/<connection>`, are converted at the day's ECB rate and matched to the visit that led to them (the visit reference passed through checkout, a return page, the same customer, an identified email, then checkout timing), with how sure each match is. Refunds, disputes, subscriptions (MRR, churn, new against renewal) and an import of past payments. A server API (`/api/sites/<id>/payments`, `/identify`) covers other billing. Connection secrets can be Cloudflare Worker secrets (only the name is saved) or stored encrypted. Seeing revenue needs the new **See revenue** permission; managing sites, **Manage websites**.
- **Site dashboard:** the path to money, a main chart (visitors, visits, pageviews, time per visit, goal conversion) compared with the period before and with traffic spikes marked, funnels, peak hours, reading time and scroll depth, path to purchase, customer value by first source, AI-assistant landing pages, and location, device, network and UTM breakdowns. Page, goal and outbound totals are copied to D1 every night, so they outlast Analytics Engine's 90 days.
- **Revenue per short link:** short links to a tracked site carry a signed click token (`?sh_c=`), so a link's page shows the visits and revenue it brought. Link stats also get a Networks breakdown.
- **Website alerts:** an email for each payment, hourly traffic-spike alerts, a daily summary, and `site.payment` / `site.traffic_spike` webhooks. The weekly digest lists each site's visitors and revenue.
- **Shared statistics:** a read-only page for one link at `/_share/<id>.<secret>`, with an optional end date, password (rate-limited and locked like protected links), period limit, recent clicks, and an automatic, light or dark theme. It never shows the destination, history or revenue. The Links list marks shared links and can filter by them.
- **Turning a link off** asks where visitors go meanwhile: the 404 page, your site, or another of your links. The Links list shows a Disabled badge saying where, with a Disabled filter.
- **Misses:** ignore a path for good, or send it to an existing link with a link picker. The Ignored tab clears, exports and imports its list as CSV. Creating a link from a miss keeps you on the page, to fix the next one.
- **Link health:** open a destination's link from its row, or edit it (a menu when several links share the destination).
- **Appearance:** an accent colour per browser (Settings → Access & security).
- **One-click updates for button installs:** an **Update Shorthop** workflow (Actions → Update Shorthop → Run workflow) brings a Deploy to Cloudflare copy to the latest release in a pull request, keeping its `wrangler.toml` ids, routes and vars and adding the new bindings (`scripts/setup/update-copy.ts`). A `.shorthop-keep` file lists files to leave alone.
- **Version notice:** System status shows the running version and says when a newer release is out (GitHub is asked at most once a day, through the Worker).
- **Secret scanning:** CI runs gitleaks over the full history.

### Changed

- **Phones:** the bottom bar has Overview, Stats, Links and Websites, and **More** opens the other pages, the account and log out. Wide tables become labelled rows, and pages no longer scroll sideways.
- The admin's spacing, type sizes and corners are tighter and more consistent; tab bars no longer show a scrollbar.
- A tab opened before a deploy reloads once when it asks for files the new deploy no longer has, and shows a short error page instead of a blank one.
- **Cron schedule:** the daily trigger now runs hourly at :15 (the daily rollup still at 01:15 UTC; website alerts the other hours). The half-hourly runs at 02:30 and 03:00 UTC copy website totals to D1 and fetch exchange rates and match payments, instead of checking destinations. Milestone webhooks and the health alert moved to the 02:00 cleanup run; the Monday digest run no longer checks health itself.
- Failed logins by people pause only people's logins, never the owners'.
- Click counts in the Links list and the digest preview need the **View statistics** permission.

### Fixed

- **Workers Free:** a rollup catching up two weeks, the Monday digest and the 02:00 cleanup could pass the 50 calls one invocation may make. The rollup writes each window in one batch instead of one per day, milestone events go out in one write, and unused uploads are deleted in one D1 call; a test now counts every scheduled run's calls.
- A new invite, or pausing someone, ends the reset link they'd asked for. Using a reset link no longer clears the network's wrong-password count. When the reset email can't be sent, they can ask again straight away.
- Link passwords need at least 8 characters, and a link locks for a while after 20 wrong passwords from anywhere. Previews, prefetches and HEAD requests on links with a click limit aren't sent on.
- Deleting a link answers 502 and keeps it when it can't be removed from KV, instead of failing halfway.

### Upgrading

- Run `npm run setup -- upgrade` **before** deploying. It applies migrations 0015–0024 and adds what Websites needs to `wrangler.jsonc` (your values are kept, and you see the diff first):
  - the `WEB` Analytics Engine dataset and the `AE_WEB_DATASET` var;
  - the `PUBLIC_LIMITER` and `COLLECT_LIMITER` rate limiters;
  - the hourly cron `"15 * * * *"` in place of `"15 1 * * *"`.

  A plain `npm run deploy` refuses an older `wrangler.jsonc` and names what's missing.
- Installed with the Deploy to Cloudflare button: run the **Update Shorthop** workflow in your copy and merge its pull request; the deploy applies the migrations ([docs/SETUP.md](docs/SETUP.md#update-button)). Copies from 1.1.1 and earlier don't have the workflow yet: add [`.github/workflows/update-shorthop.yml`](.github/workflows/update-shorthop.yml) to your copy once (Add file → Create new file), then run it. Or pull this version with git and keep the new entries when `wrangler.toml` conflicts.
- Websites read Analytics Engine with the same `CF_ACCOUNT_ID` and `CF_ANALYTICS_TOKEN` as link stats; without them, sites record visits but the dashboard can't show them.

## [1.1.1] - 2026-10-24

### Added

- **Recent hits** page (`/_admin/hits`, in the menu under All links, for people who can view statistics): the latest hits one row each, with time, link, type, location, device, source and referrer. Filter by slug, domain, type (clicks, bots, misses), country, device, time window (last hour to 30 days) and number of rows (50, 100 or 200); the filters stay in the URL, and clicking a country sets that filter. Hits are read live from Analytics Engine, so nothing is stored, and each load is one query. **Filter and see more** on the Recent hits cards opens it. API: `GET /stats/recent` accepts `event=click|bot|miss`, `country`, `device` and `hours` (1–720, 168 by default).
- **Link health → Check settings → Which links:** check only the links whose **Check that the destination works** switch is on (as before, the default) or all links, without switching each one on. The link form has a new **Never check this link** switch that keeps a link out of checks in both modes; **Stop checking** in the Fix dialog now sets it. API: links have a `neverCheck` field (create and update accept it), and `PUT /checks/settings` accepts `scope: "selected" | "all"`. No migration, and nothing changes until someone picks **All links**.

### Fixed

- **Recent hits** (Full statistics and a link's page) and **Latest misses, as recorded** (Misses) said "Not available … Analytics Engine isn't configured" even when it was: the query sorted by a column it didn't select, which the Analytics Engine SQL API rejects. When the query fails for some other reason (a token without access, a timeout), these cards now show the error instead of saying Analytics Engine isn't configured. API: `GET /stats/recent` then answers `aeAvailable: true` with an `error` message.
- **Workers Free:** one invocation may make 50 calls (fetches, KV, D1 and Durable Object calls alike), and several bulk jobs made more: Republish all links and Remove domain worked in pages of 200 KV writes, an import published up to 100 at once, the daily cron pruned up to 400 upload records, and a busy destination-check run could pass 50 with webhooks due. On Free these failed partway with "Too many subrequests"; after a default-UTM change, links on the default template kept the old tags. Every bulk job is now sized from `WORKERS_PLAN` (`src/worker/plan.ts`): Free gets pages of 40 links, imports of 20 rows per request, 10 destination checks and 2 webhook deliveries per run, and a rollup that continues over several runs when it has many days to catch up; Paid keeps the previous sizes. The import page splits files to the plan's size; the API answers `413` with the limit when a script sends more. The daily cleanup (login events, salts, expired keys, history, unused uploads) moved to the half-hourly cron's 02:00 UTC run, so it has an invocation to itself; no cron trigger changed.
- Protected links answer with the "try again" page while a Deploy to Cloudflare install can't read its generated `SESSION_SECRET` from D1, instead of an error.
- A click limit no longer loses a click when the counter answers after the visitor was already turned away: the click is given back.
- The daily cron's prune jobs log their failures as the other jobs do.

### Changed

- **Link no longer working** asks what visitors see: **Error page** (the "This link no longer works" page, then the site set in Settings) or **Another of my links** (the same page with a button to the link you pick). Before, the error page was the replacement list's "None" option. With **Another of my links**, the form doesn't save until a link is picked. Existing links open on the option they already use; the API is unchanged.
- The menu bar on phones centers its labels, so the ones that wrap onto two lines stay under their icons.
- **API lockouts** double up to an hour instead of a day (login lockouts still go up to a day), and a request with no `Authorization` header at all isn't counted as a wrong key. A network is often shared by several people and devices, and one script with a stale key mustn't lock the others out of the API for a day ([SECURITY.md](SECURITY.md)).
- "Admin password is not configured" now says what to do, for both ways of installing: set the `ADMIN_PASSWORD` secret under the Worker's Settings → Variables and Secrets, or run `npm run setup -- password`.
- `WORKERS_PLAN` is documented as sizing bulk work, not only the password hash cost; say `free` unless you pay for Workers.
- Deploy to Cloudflare: every field on the setup page has a note saying what to enter (most say to leave it as it is), and [docs/SETUP.md](docs/SETUP.md#deploy-form) has a table of all of them. Only the admin password needs filling in.

## [1.1.0] - 2026-10-24

### Added

- **Deploy to Cloudflare button** in the README: copies Shorthop into your GitHub or GitLab account, creates the KV namespace and the D1 database, asks for an admin password and deploys with Workers Builds. It starts on `workers.dev` with password-only sign-in; [docs/SETUP.md](docs/SETUP.md#deploy-button) shows how to add a domain, statistics, Access and email. Its config is `wrangler.toml`, generated from the same template as `wrangler.example.jsonc`.
- The owners' password can be the plain `ADMIN_PASSWORD` secret (at least 9 characters) when `ADMIN_PASSWORD_HASH` isn't set. Without the `SESSION_SECRET` or `VISITOR_SALT` secret, a random value is generated once and kept in D1.
- Links: **Link no longer working**. Mark a link whose destination is gone and optionally pick a replacement link. Visitors get a 410 page with a button to the replacement's short link. Without a usable replacement, they're sent after a few seconds to the site set in Settings. The visit still counts for the original link. The link shows as **Replaced** or **Retired**, with a status filter. In the API: `broken` and `replacement` (`PATCH /links/:domain/:slug`, `GET /links?status=broken`, `GET /links/:domain/:slug/dependents`), and in the links CSV.
- Settings: a **"Link no longer working" page** card for the wording of both versions, where to send visitors, and the delay (3–60 seconds, 7 by default). A live preview can show the page with one of your links. The replacement itself is chosen per link, in its settings.
- **Full statistics** (`/_admin/stats`): every breakdown for all links together, the top 20 links, recent hits and a CSV export. API: `GET /stats/account`.
- Date ranges: Today · 7 days · 30 days · 90 days · **Custom…**, which offers 6, 9 and 12 months, All time, or any from–to dates (UTC). Used on Overview, Full statistics, link stats and Misses. The API takes `range=custom&from=YYYY-MM-DD&to=YYYY-MM-DD`.
- **Comparison with the previous period** on all stats pages, and a previous-period line on the charts.
- Stats pages say when new clicks appear, have a Refresh button, and refresh every minute while in use.
- **Link health → Destinations:** once you press **Activate automatic checking** and choose how often (once a day, every 3 days, once a week, or 1 hour to 30 days), the destinations of the links you picked are checked as they come due, with redirects followed safely.
  - After 3 failures in a row a destination counts as not working: one email, a badge on the link, and a Fix dialog.
  - Sites that refuse automated checks show as "can't check" and never alert.
  - Each link has its own **Check that the destination works** switch, off for new and imported links. **Check now** works while automatic checking is off. Link health has a Refresh button.
- **History** on every link: each change is a version with who made it, and you can restore any earlier version. Deleted links can be restored for 90 days (Links → Recently deleted, or Undo after deleting).
- **Smart routing:** rules by device (iPhone & iPad, Android, desktop, other) and country, first match wins, with A/B splits across up to 10 weighted destinations.
  - A simulator in the editor, results per rule and variant on the link page, and `{variant}` in UTM templates.
  - Bots and previews get the default destination; no cookies.
- **Social previews:** your own title, description and image for LinkedIn, Slack, X, iMessage and other link previews, with mockups while editing and a button to start from the destination's own preview.
- **UTM builder and presets:** one field per parameter, saved presets, and a preview of the final URL.
- **QR studio:** colours with a contrast check, dot and corner shapes, a logo, frames with a caption, a live scan test, SVG/PNG up to 4096 px, print sheets, per-link and default designs, and a ZIP of every link's QR code.
- **Password-protected links** and **click limits**, counted exactly by a Durable Object. Bots and previews don't count.
- **Webhooks:** signed events for link created, updated, deleted, destination down or back, and click milestones, with retries and a delivery log.
- **People and roles:** add people in Settings → Access & security as admins, managers or users, and tick what each user may do (create, edit or delete links, statistics, Link health, workspace settings, API keys). Each person chooses their own password from a one-time invite link. Requires Cloudflare Access; without it, there's only the owner.
- People: **pause** someone's access until a date or until resumed, and **sign them out everywhere**.
- **Forgot your password?** on the login page for people added in Settings: a reset link, rate-limited, emailed to their Access address (or an admin is told when email can't reach them). Invite links can be emailed too. Without Access there's only the owner, so no link is shown.
- An optional **bot check** with Cloudflare Turnstile on the password pages (Settings → Access & security), with the `TURNSTILE_SECRET` secret. With Cloudflare Email Service, an optional `PEOPLE_MAIL` binding emails invites and resets (Workers Paid).
- Link form: the custom slug field shows the domain beside it and a preview of the short link.
- **Personal API keys** in Settings → API & webhooks. Each is limited to what you allow and never more than its owner can do, with optional expiry and "last used".
- Settings are split into tabs, with an **API** card (base URL, every endpoint, and what the older API token may do) and **My account**.
- The status banner can be closed. It comes back when the set of problems changes.

### Changed

- **Keep misses for** offers 30 days, 2 months or 3 months.
- Misses: separate switches for **human misses** (on by default), **scanner probes** and **bot-only misses**, each with its own limit. Saving removes stored misses of a kind you turn off.
- Misses: an address the browser loads while you type it counts as a human miss. For a working link, it still isn't counted as a click.
- A past custom period no longer includes today's live data.
- Recent logins shows the last 10, with who signed in. "Log out everywhere" is now **Log out everyone**.
- `API_TOKEN` is optional, and `npm run setup` no longer creates one: personal API keys are the recommended way to use the API. An existing token keeps working, with its scope.
- With the API token, domain removal and the email setup's secrets stay off limits; they're for people signed in to the admin. Reading a webhook's delivery log (whose payloads hold link destinations) needs `API_TOKEN_SCOPE` set to `"full"`.
- Until `SHORT_DOMAINS` has a domain, links can't be created or imported, and Settings → Short domains explains how to add one.

### Fixed

- Changing or resetting the email setup also clears an old "alert couldn't be sent" from System status, and that check is hidden while email is turned off.

### Upgrading

- Run `npm run setup -- upgrade` **before** deploying. It applies migrations 0002–0014 and adds what the new version needs to `wrangler.jsonc` (your values are kept, and you see the diff first):
  - the cron `"*/30 * * * *"`;
  - the `LINK_PASSWORD_LIMITER` rate limiter;
  - the `CLICK_CAPS` Durable Object with its `migrations` entry.

  A plain `npm run deploy` refuses an older `wrangler.jsonc` and names what's missing. The first deploy creates the Durable Object.
- Everyone signs in once more after deploying (new session cookie). People other than the owners are added in Settings → Access & security, and their emails must also be in the Access policy.
- Automatic destination checks start off, and so does every link's **Check that the destination works** switch, existing links included. Turn checking on under Link health → **Activate automatic checking**, choose how often, and switch it on for the links you want checked.
- "Keep misses for: 6 months" is no longer offered. It reads as 3 months, and misses older than that are removed after the next nightly rollup. To keep them, export them first: Link health → Missed visits → Export CSV.
- Saved miss-tracking settings are converted when they're read: "scanner probes and bot-only misses" becomes the two new switches, and human misses stay on.
- The visitor privacy notice ([docs/PRIVACY.md](docs/PRIVACY.md)) now mentions the cookie that password-protected links set. Update yours if you use password-protected links.
- Scripts and the iOS Shortcut can keep using `API_TOKEN`, or switch to a personal API key ([docs/ios-shortcut.md](docs/ios-shortcut.md)). Error messages now say "API key".

## [1.0.2] - 2026-10-22

### Added

- Misses: **Latest misses, as recorded** lists the last 7 days of misses with how each was counted (human, a named bot, or the scanner rule), so you can see why a visit you made doesn't show in the table.
- Import: a **File format** card with an example CSV to download. `legacy_clicks` is recognized as a clicks column.
- Settings → Weekly digest → **Set up email**: every email service with its status, short steps with copyable commands, and which secrets are set. Switching services there needs no deploy; it overrides `DIGEST_PROVIDER` and `DIGEST_FROM` until you press **Use wrangler.jsonc**.
- Email through **Emailit**, or through **any other JSON email API** (`custom`, with `DIGEST_CUSTOM_URL`, `DIGEST_CUSTOM_API_KEY` and the optional `DIGEST_CUSTOM_AUTH` and `DIGEST_CUSTOM_BODY`).
- Each email service has its own key secret: `RESEND_API_KEY`, `EMAILIT_API_KEY`, `POSTMARK_API_KEY`, `SENDGRID_API_KEY`, `MAILGUN_API_KEY`.

### Changed

- New links have **Add UTM parameters** off by default, in the admin and in the API (`POST /links`). Send `"utm": true` to turn it on. Existing links keep their setting.
- Create link: the slug field is now **Custom slug (your own link ending)**, with a hint showing where your text goes.
- Misses: creating a link from a miss row clears that miss.
- Settings: the Publishing help says that every save already publishes on its own. Publish errors point to **Republish all links** instead of "Resync".
- Logging out ends that session on the server, so a copy of the cookie stops working. Changing the admin password ends every session.
- All logins pause only after 30 failures in an hour from 5 or more networks, so one network can no longer lock you out.
- Wrong API tokens lock the sending network after 10 in a minute; a locked network is refused before its token is checked.
- The API token no longer sees login activity or the digest recipient: `GET /api/settings` returns `security` and `digestTo` as `null`, and `GET /api/settings/mail` is admin-only.
- **Send test** works once a minute. A successful test, or a change in Set up email, clears an old "digest failed" on the status page.
- Referrers whose host isn't a valid hostname now count as direct visits.
- `expiresAt` and import `createdAt` must be Unix seconds before the year 10000 (milliseconds are refused).

### Fixed

- Misses: **Clear scanner probes** clears every stored probe, not just the ones listed, so probes past the noise limit no longer appear right after a clear. Probes requested later that day show again from the next day (UTC).
- The nightly rollup now applies clears even before a miss tracking policy has been saved, so re-rolling a day can't bring cleared misses back.
- A crafted `Referer` could make two "(other)" rows for one day and stop the nightly rollup for good. It can't anymore.
- The rollup no longer saves a day that Analytics Engine cut off at 10,000 rows: it reads a day at a time instead, and stops (and retries next run) if one day is still too large.
- A digest that timed out showed "23" as its reason and wasn't recorded on the status page. Provider error text no longer includes secrets.
- Set up email: **Use wrangler.jsonc** could leave the old choice in the form, and saving brought it back. **Off** and **webhook** can be saved without a sender.
- Deleting a domain's data stays under the KV limit per request on large domains.
- Editing a link while it's being deleted can no longer bring it back.
- A link pointing at the shortener itself with a trailing dot (`sh.example.`) is refused.
- The links CSV no longer fails on an out-of-range expiry date. The tag filter treats `%` and `_` literally.
- Sorting links by clicks finds the most clicked links even with more than 5,000 links.

### Upgrading

- Everyone is logged out once after this deploy: sessions now include the password hash.
- Older setups with `DIGEST_API_KEY` keep working for the service named in `DIGEST_PROVIDER`. To switch services in the admin, store each key under its own name (`npx wrangler secret put RESEND_API_KEY`, …) or run `npm run setup -- email`.
- Scripts that read `security` or `digestTo` from `GET /api/settings` with the API token get `null` now.

## [1.0.1] - 2026-10-22

### Added

- Links and Misses: click a column header to sort by it, and click again to flip the order.
- Links and Misses: pages of 25, 50 or 100 rows. Your browser remembers the page size. On Links, the sort and page are in the URL, so you can bookmark them.

### Fixed

- Scanners no longer show up as human misses. A visitor who misses 5 or more different paths in one UTC day now counts as a bot, whatever its user agent says.
- More scanner paths are recognized as probes, such as `yarn.lock`, `*.js.map`, `Dockerfile`, `docker-compose.yml`, `server-status` and `swagger`.
- More hosting networks are treated as datacenters, such as M247, Leaseweb, Hostinger, IONOS, netcup and Censys.

### Upgrading

- Days already rolled up keep their old miss counts. To start clean, click **Clear all** on the Misses page once after you deploy. Today's misses, and every day after, use the new rule.

## [1.0.0] - 2026-10-21

First release.

[2.0.7]: https://github.com/jntegz/shorthop/compare/v2.0.6...v2.0.7
[2.0.6]: https://github.com/jntegz/shorthop/compare/v2.0.5...v2.0.6
[2.0.5]: https://github.com/jntegz/shorthop/compare/v2.0.4...v2.0.5
[2.0.4]: https://github.com/jntegz/shorthop/compare/v2.0.3...v2.0.4
[2.0.3]: https://github.com/jntegz/shorthop/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/jntegz/shorthop/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/jntegz/shorthop/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/jntegz/shorthop/compare/v1.3.0...v2.0.0
[1.3.0]: https://github.com/jntegz/shorthop/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/jntegz/shorthop/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/jntegz/shorthop/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/jntegz/shorthop/compare/v1.0.2...v1.1.0
[1.0.2]: https://github.com/jntegz/shorthop/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/jntegz/shorthop/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/jntegz/shorthop/releases/tag/v1.0.0
