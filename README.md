# Columbia Gadget Works website

Source for <https://columbiagadgetworks.org>. Built with [Hugo](https://gohugo.io) (no external theme; layouts live in `layouts/`), deployed as a Cloudflare Worker with static assets.

**What runs where, when, and what happens when something is down:**
[`docs/what-runs-where.md`](docs/what-runs-where.md).

## Editing content

Everything a volunteer normally touches is a Markdown or YAML file:

| What | Where |
|---|---|
| Pages (Visit, About, Donate, …) | `content/<page>.md` |
| News posts | `content/news/<slug>.md` (copy an existing one; set `date`, `title`, optional `image`) |
| Tool pages | `content/tools/<tool>.md` (front matter holds specs, training flag and `trainingTool` id, wiki link) |
| Events calendar | `data/events.yaml` (`recurring` always shows; `upcoming` items disappear after their date) |
| Photos | `assets/img/` (drop in a JPG/PNG, long edge 1600 px or less; reference by filename) |
| Video | `static/video/` (MP4 muxed with `-movflags +faststart`; embed with the `video` shortcode) |
| Contact info, links, EIN, Givebutter IDs | `hugo.toml` under `[params]` |
| Menu | `hugo.toml` under `[menus]` |
| Bylaws and policies (/policies/) | **Not in this repo.** Built at build time from the governance repository named by `governanceRepo` in `hugo.toml` (its `site.yaml` lists the pages). Propose changes there. |
| Links page (/links/, for business cards and social bios) | `data/links.yaml` (addresses come from `hugo.toml`) |

Images referenced from front matter (`image: foo.jpg`) or with the shortcode `{{</* img src="foo.jpg" alt="…" */>}}` are automatically resized and served as WebP with `srcset`.

Edits can be made directly on GitHub (pencil icon → commit). Every push to `main` deploys; every pull request gets a preview URL.

## Running locally

```sh
hugo server          # http://localhost:1313, live reload
hugo --minify        # production build into public/
```

Requires Hugo **extended** ≥ 0.146 (image processing). `npm install` fetches the pinned version into `node_modules/.bin/hugo` if you'd rather not install Hugo globally.

## Cloudflare setup (Worker with static assets)

The site deploys as a Cloudflare Worker: Hugo's `public/` folder is served as static assets and `src/index.js` handles the contact form at `/api/contact`. Config is in `wrangler.jsonc`.

1. Workers & Pages → Create application → Import a repository → pick `ColumbiaGadgetWorks/website`.
2. Build settings (Settings → Build after creation if the wizard skipped them):
   - Build command: leave empty (or `npm run build`); `wrangler.jsonc` runs the Hugo build itself
   - Deploy command: `npx wrangler deploy`
   - Hugo comes from the `hugo-extended` npm package pinned in `package.json`, so no `HUGO_VERSION` variable is needed
3. Secrets (Settings → Variables and Secrets, type *Secret*):
   - `DISCORD_WEBHOOK_URL`, webhook for the contact form channel (see `src/contact.js`)
   - `TURNSTILE_SECRET` (optional), add only **after** `turnstileSiteKey` in `hugo.toml` has deployed
4. Custom domain: Settings → Domains & Routes → add `columbiagadgetworks.org` and `www` (the zone must be in the same account).
5. `static/_redirects` maps the old WordPress URLs; `static/_headers` sets caching and security headers. Both are honored by Workers static assets.

Manual deploy from a machine with Wrangler logged in: `npm run deploy`.

## Shop touchscreen page (/kiosk/)

`/kiosk/` is the page the shop's touchscreen shows (opened by
[kiosk-manager](https://github.com/ColumbiaGadgetWorks/kiosk-manager) as
`/kiosk/?kiosk`). Nothing on the site links to it, and it is kept out of the
sitemap and search results. It is one standalone template,
`layouts/kiosk.html`, with two panels the visitor swaps between: the shop fund
and a month calendar.

* **Fund figures** come from the `fundraiser` D1 database through
  `/api/fund/campaigns` (`src/fund.js`): gifts the Givebutter sync recorded plus
  Givebutter gifts counted by the sync below.
* **Calendar** is the same `/api/calendar` the calendar page uses.
* **QR codes** are drawn by Hugo at build time from `hugo.toml`:
  `givebutterDonate` (credit card), `venmoDonate`, `discord` and the
  `/membership/` page. Change a link there and the next deploy redraws it.
* Keep "Shop Fund" in the page title: kiosk-manager's watchdog uses it to tell
  the right page from an error or login page.

## Shop fund database and the /fund Discord commands

The fund campaigns and donations live in the `fundraiser` D1 database, bound as
`FUND_DB` in `wrangler.jsonc`. To load data into it, paste SQL into the
dashboard (Storage & Databases > D1 > fundraiser > Console) or run
`npx wrangler d1 execute fundraiser --remote --file=<file>.sql` from any folder. The schema is `db/fund-schema.sql`. Discord ids
are stored as text, because they are too large for JavaScript numbers.

The `/fund` slash commands (`list`, `show`, `board`, `goal`, `sync`) are
answered by `src/fund-discord.js` at `/api/discord/interactions`.
No bot process runs anywhere: Discord sends each command to that address, signed
with the app's key, and the Worker answers it from D1. `/kiosk/` reads the same
database through `/api/fund/campaigns`.

Setup, once:

1. Secrets (Settings > Variables and Secrets, type *Secret*):
   `DISCORD_PUBLIC_KEY` (Developer Portal > your app > General Information >
   Public Key) and `DISCORD_BOT_TOKEN` (Bot > Reset Token; used only to edit
   and pin `/fund board` messages).
2. Deploy, then check `/api/health` shows `FUND_DB`, `DISCORD_PUBLIC_KEY` and
   `DISCORD_BOT_TOKEN` as `true`.
3. Developer Portal > General Information > **Interactions Endpoint URL**:
   `https://columbiagadgetworks.org/api/discord/interactions`, then Save.
   Discord tests the address before accepting it. From then on every `/fund`
   command comes here instead of to a running bot.

After changing the commands, or if they ever go missing, run
`scripts/register-fund-commands.mjs` (usage at the top of the file).

[`docs/fund-bot.md`](docs/fund-bot.md) has who may run each command, why the
commands and the kiosk page are built the way they are, the known caveats, and
how this replaced the old fundbot bot.

### Givebutter is the source of truth

When someone gives, Givebutter tells Dolibarr, and Dolibarr passes the gift's id to
`/api/fund/gift`, which reads that gift back from Givebutter and counts it. For anything missed,
`src/fund-givebutter.js` also runs every five minutes (second cron in
`wrangler.jsonc`). It stops at once when Givebutter's newest page of gifts is the same as last
time; when it is not, and once an hour regardless, it:

1. Reads the Givebutter **Funds** (Settings > Account > Funds, the "designate
   to" dropdown) and makes a goal row for any fund that has none. A new fund
   shows on the kiosk with "raised so far" and no goal until someone sets one
   with `/fund goal`.
2. Makes a **General** row for gifts to the donation campaign (the code at the
   end of `DONATE_URL`) that carry no fund. It is pinned first on the kiosk.
3. Counts each successful gift toward its fund (or General). A gift stores its
   Givebutter transaction id, so it is never counted twice; one later refunded
   or failed is taken back out. A gift that moves to another fund moves with it.

Nothing is created or counted while `GIVEBUTTER_SYNC` is unset: it is a dry run
and `/fund sync` only previews. Funds Givebutter no longer lists keep their
row and history; a finished fund simply stays on the kiosk, greyed out once it
has met its goal.

Setup, once:

1. Givebutter: Settings > Integrations > API > create a key, then set the
   Worker secret `GIVEBUTTER_API_KEY`. Also set `DISCORD_GUILD_ID` and
   `DONATE_URL` (https://givebutter.com/<code>). Optional `FUND_LOG_CHANNEL_ID`
   = a Discord channel where the sync reports what it counted.
2. Register the commands: `DISCORD_BOT_TOKEN=... node
   scripts/register-fund-commands.mjs <application id> <server id>`.
3. `/fund sync full:True` previews the funds and gifts it would pick up.
4. When the preview matches the Givebutter dashboard, set `GIVEBUTTER_SYNC` =
   `on` and run `/fund sync full:True` once more to import the history.

**Big-gift thank-yous.** When the sync counts a new Givebutter gift that is
under an hour old, the kiosk shows a thank-you banner with confetti for 5
minutes ("Jane just gave $25.00 toward ...", or "to CGW" for General) if it is
at least `FUND_ANNOUNCE_MIN` (default 5), and the bot posts the same line in
`FUND_ANNOUNCE_CHANNEL_ID` (falls back to `FUND_LOG_CHANNEL_ID`) if it is at
least `FUND_DISCORD_MIN` (default 20). Only the first name is used, and nobody
is named when the donor gave anonymously. Whichever sync (the cron or `/fund sync`) first counts a gift announces it, so it
is never announced twice. Full history imports never announce.

The database gets its new columns and tables on the first `/fund` command or
sync after deploy; nothing has to be run by hand.

| Command | Who | Does |
|---|---|---|
| `/fund list` | anyone | every fund with progress |
| `/fund show <name>` | anyone | one fund in detail |
| `/fund board <name>` | Manage Server | pin a live-updating tracker |
| `/fund goal <name> [amount]` | Manage Server | set a goal, or clear it by leaving the amount empty |
| `/fund sync [full]` | Manage Server | run the sync now (a preview until `GIVEBUTTER_SYNC=on`) |

There is no command to create a fund or log a gift: do both in Givebutter
(record cash and checks there as offline donations with the fund set).

Query the data: `npx wrangler d1 execute fundraiser --remote --command "SELECT * FROM donation ORDER BY id DESC LIMIT 10"`.

## Training: booking, class sign-in and lookup

Dolibarr is where tools, trainers, bookings and training records live (the
onboarding module, Members, Onboarding, **Training tools**). The website shows
and books them; the Worker (`src/training.js`) passes calls through and keeps
its own copy of the public part so the site works while Dolibarr is down.

**The catalog** (tools, prices, trainers' first names, weekly times, closed
days) is edited in Dolibarr. Dolibarr pushes it to `POST /api/training/sync`
on every change; the Worker also pulls it every 15 minutes (third cron in
`wrangler.jsonc`) and keeps it
in KV (`training:catalog`), served at `GET /api/training/catalog`. A nightly
workflow (`.github/workflows/training-snapshot.yml`) copies it into
`data/training.json` and commits it when it changed, so tool pages are built
with current prices and git keeps a dated history. Do not edit that file by hand.

**Tool pages.** A tool that needs training has `training: true` and
`trainingTool: <id>` (the id on the Dolibarr tool form) in its front matter, or a
list for a page with several: `[mill, lathe, welding]`. The page then shows the
price, the youngest age and a Book training button for each.

**`/training/book/`** (`layouts/_shortcodes/training-book.html`):

1. Email and Turnstile (`/api/training/trainee`). Dolibarr says member,
   non-member or new, and what is left to sign; nothing else about the person.
   The Worker returns a two-hour session for the next steps.
2. Someone new gives a name (`/api/training/new`) and becomes a non-member.
3. Missing paperwork (the waiver; members also the agreement): Dolibarr emails
   a signing link (`/api/training/signlink`) that comes back to this page with
   `#s=<token>`. Signing asks for a date of birth; under 18, a parent or
   guardian signs (`layouts/_partials/sign-docs.html`, `/api/join/sign`).
4. Tool, trainer and time from `/api/training/slots`, an "I agree" tick for the
   cancel and refund rules, then `/api/training/book` holds the seat for 30
   minutes and returns the price.
5. Givebutter opens with the price, name and email filled in. The training
   campaign has no checkout questions: Dolibarr matches the payment to the
   booking by email and amount. The page polls `/api/training/status` until it
   is paid.

`/training/pay/` forwards here.

**`/training/link/`** is where the buttons in training emails go (trainer
confirms, trainee cancels, and so on). The Worker passes the signed query and
any form to Dolibarr's `public/booking.php` with `DOLIBARR_API_KEY` and shows
the answer inside `content/training-link.md` (`run_worker_first` in
`wrangler.jsonc` includes `/training/link*`). Dolibarr's address never shows.

**`/training/class/`** (`training-class.html`) is the group class sign-in: the
code from the class's QR code or typed, name and email, the waiver on the spot
if needed (`/api/training/class`).

**`/training/`** shows the masked email and name (`a******4@gmail.com`,
`A*** B***`) and the tools. While Dolibarr is down it answers from the masked
copy Dolibarr pushed (`tl:<hmac of the email>` in KV; the email itself is never
stored).

**When Dolibarr is down**: tool pages, the catalog and the lookup keep working;
booking says it is paused and offers "Email me when it's back" (kept in KV for
48 hours). Alert emails come from Dolibarr: it emails the alerts address when the
website has not fetched the catalog for 30 minutes (Dolibarr up but unreachable,
or the Worker misconfigured), and once the Worker reaches it again the Worker
reports how long it was out (`action=websitereport`) and Dolibarr emails that
too, along with the people who asked to hear.

**Closed days**: every hour the Worker sends Dolibarr the days whose calendar
has an event titled like "Open Hack Night cancelled"; nobody can book them, and
anyone already booked is asked to pick a new date.

Set in `hugo.toml`: `givebutterTraining` (the training campaign's link; empty
turns booking off) and `givebutterTrainingWidgetId` (its widget id; empty sends
people to the link). The routes use `DOLIBARR_URL`, `DOLIBARR_API_KEY`,
Turnstile and per-IP hourly limits.

**The waiver and agreement** wording lives in `content/legal/waiver.md` and
`content/legal/agreement.md` (also shown at /legal/). Change it by pull request.
Dolibarr reads these files nightly (or on "Check GitHub now" on its setup
page), keeps every version, and records which version each person signed; the
signing pages show Dolibarr's current copy.

## Video

Drop an MP4 in `static/video/` and a poster still in `assets/img/`, then:

```
{{</* video src="/video/thing.mp4" poster="thing.jpg" caption="What is happening." */>}}
```

Nothing loads until the visitor presses play (`preload="none"`), and the poster reserves the
layout box. Re-mux phone footage with `ffmpeg -i in.mp4 -c copy -movflags +faststart out.mp4`.

## Calendar: worked out ahead of time

The free Workers plan allows 10 ms of CPU per run, and reading Google's calendar feed takes most
of that. So visitors never cause it: every 15 minutes a cron reads the feed and, if something
changed, saves the events in KV (`calendar:events`), and a second run writes the `.ics` file
(`calendar:feed`). `/api/calendar`, `/api/calendar.ics`, the Discord events and the closed days all
read the saved copy. An edit in Google Calendar shows on the site within about 20 minutes, and in
the `.ics` feed later (it is cached for an hour or more, and apps ask every few hours). If Google
cannot be read, the last good copy is served for two days. See the top of `src/calendar.js`.

## Discord events

Every hour (cron trigger in `wrangler.jsonc`) the Worker copies the next 35 days of calendar
events into the Discord server's **Events** list (`src/discord-events.js`). Changes and
deletions on the calendar follow within the hour. Only events the bot created are touched;
events people add in Discord by hand are left alone. All-day entries are not sent.

Setup, once:

1. In Discord, give the bot's role the **Create Events** permission (Server Settings, Roles).
   **Manage Events** works too.
2. Optional: set `DISCORD_GUILD_ID` (the server ID: Developer Mode on, right-click the server,
   Copy Server ID) as a variable on the Worker. Without it the server is found automatically
   as long as the bot is only in one.
3. Optional: `DISCORD_EVENTS_DAYS` changes how far ahead events are posted (default 35, so the next
   monthly class is always listed).

It uses the `DISCORD_BOT_TOKEN` and `CALENDAR_ICS_URL` secrets that are already set.
`/api/health` shows `DISCORD_EVENTS_SYNC` as true when both are present. Each run logs a line
like `discord events sync: 2 created, 0 updated, 0 removed, 0 failed` (Workers, website,
Observability).

## Discord approvals (from Dolibarr)

Dolibarr's onboarding module asks people to decide purchase requests and held emails, asks
trainers, class instructors, deadline owners, the access reviewer and the treasurer what their
emails ask them, and posts its alerts, in one approvals channel (`src/approvals.js`). It calls
`POST /api/discord/notify` with the `DOLIBARR_API_KEY` key, and the bot:

- makes a **private thread** for each person asked, with only them in it, holding the
  details, the attached files and the buttons;
- edits the message when the question is settled (by Discord or by the email link): it says
  what happened, the buttons go and the thread is archived;
- posts alerts in one private **Alerts** thread with the people alerts go to.

A button press comes in on `/api/discord/interactions` like the `/fund` commands; the Worker
passes it to Dolibarr (`discorddecide`), which checks that the person pressing is the one it
asked. Reject asks for a reason first, which the member is told; "I can't make it" asks for
an optional word to the trainees, and "Other" for a comment to the secretary. A card can also
carry a list to pick from (who came to a class, who was trained), whose picks go to Dolibarr
the same way, and link buttons that only open a page (the treasurer's filing page).

Setup, once:

1. Make the channel (for example `#approvals`). Members may **View Channel** and **Read
   Message History**, but not **Send Messages**, **Send Messages in Threads** or **Create
   Threads**.
2. Give the bot, in that channel: **View Channel**, **Send Messages**, **Create Private
   Threads**, **Send Messages in Threads**, **Manage Threads**, **Embed Links** and **Attach
   Files**.
3. In Dolibarr, put the channel's ID in **Approvals channel ID** (Onboarding setup, Discord
   approvals) and check the "Who is asked on Discord" list there.

It uses the `DISCORD_BOT_TOKEN`, `DISCORD_PUBLIC_KEY`, `DOLIBARR_URL` and `DOLIBARR_API_KEY`
that are already set. Finding someone by their Discord handle uses the server's member search;
when that finds nobody, put their Discord user ID on their member card. Tests:
`node src/approvals.test.mjs`.

### Member votes on Discord

With a **Voting channel ID** set in Dolibarr as well, member votes run there:

- each voter Discord can reach gets **one private thread** for the whole vote: the notice
  (with a link to run for a board seat), the reminder, and the ballot with a **Vote** button
  (members Discord cannot reach get email, as before);
- **Vote** opens the ballot on screens only the voter sees, one question at a time with the
  candidates' statements, then a page to check the answers before **Cast my ballot**. The
  answers reach Dolibarr only when it is cast and are never logged; the thread only shows
  that they voted;
- the notice, each bylaw question (with a public thread to discuss it), the opening and the
  result are posted in the channel itself, mentioning no one. Not for a practice vote, and
  not while Dolibarr's "Only these people, for now" is set;
- the Secretary and the President get the vote's steps as buttons (Send notice, Send
  reminder, Open voting, Remind non-voters) in their own thread in the approvals channel,
  and a tiebreak as a list to pick the winner from.

Setup: make the channel (for example `#voting`). Members may **View Channel**, **Read
Message History** and **Send Messages in Threads** (to discuss), but not **Send Messages**.
Give the bot the same permissions as in the approvals channel plus **Create Public Threads**,
and put the channel's ID in **Voting channel ID** in Dolibarr.

When only a member role may see the channel, put that role's ID in **Voter role ID** in
Dolibarr too. Dolibarr then sends `require_role` with each ballot, and the Worker checks the
voter has the role before making their thread (`GET /guilds/{id}/members/{user}`). Without
it, the answer is `no-role` and Dolibarr emails that voter instead, so nobody gets a thread
they cannot open.

## Email updates list

The "Get updates by email" box sits above the footer on every page
(`layouts/_partials/updates-signup.html`). Submissions go to `src/subscribe.js`.

**The list lives in Dolibarr.** With `DOLIBARR_URL` and `DOLIBARR_API_KEY` set (the same secrets
as the membership signup below), each address becomes a Dolibarr contact tagged **Email
updates**, or an existing contact gets that tag. Updates are sent from Dolibarr: Tools,
EMailing, recipients from Contacts filtered by that tag. See the
[module's README](https://github.com/ColumbiaGadgetWorks/dolibarr-onboarding#email-updates).

**Fallback.** Until those secrets are set, or whenever Dolibarr cannot be reached, the address is
stored in the Cloudflare KV namespace bound as `SUBSCRIBERS` instead, so a signup is never lost.
Each key is `sub:<email address>`. The namespace also holds the rate limit (five signups an
hour per connection). The binding has no id on purpose: Wrangler creates it on the first deploy.

To move what is in KV into Dolibarr: set `SUBSCRIBERS_EXPORT_TOKEN` as a secret, download
`/api/subscribers?token=...` (a CSV), and paste it into **Import email list** on the module's
setup page. Without the token that address returns 404.

## Donate button

`/donate/` embeds one Givebutter widget (`givebutterWidgetId`). Its form offers one-time, monthly
and yearly gifts; that choice, and the button's look, are both set in the Givebutter dashboard.

## Spam protection (Turnstile)

The contact form and the email signup both use Cloudflare Turnstile. The site key is set in
`hugo.toml` (`turnstileSiteKey`); it is public and safe in git. The secret lives only in the
Worker as `TURNSTILE_SECRET` (Workers & Pages, website, Settings, Variables and Secrets, type
Secret). Never commit it.

`src/turnstile.js` does the server-side check for both forms. It requires `success`, and also that
the token's `action` matches the form (`contact` or `subscribe`) and its `hostname` matches the site,
so a token minted for one form or another domain is refused.

**Rollout order matters.** With no secret set, the check is skipped. If the secret is added while
the live pages have no widget, every submission is rejected for lacking a token. So the site key
must be deployed first, then the secret added.

For local testing with `wrangler dev`, put Cloudflare's published always-pass test secret
(`1x0000000000000000000000000000000AA`) in `.dev.vars` (gitignored). Test tokens skip the action
and hostname checks, since Cloudflare answers them for a dummy host; the real secret never does.

## Membership signup

`/membership/join/` is a four step signup: details, paperwork (waiver, agreement, ID photo), dues,
done. The page is `content/membership-join.md` plus `layouts/_shortcodes/join.html`; the Worker side
is `src/join.js`. The Worker stores nothing about applicants. It checks Turnstile, then forwards to
the onboarding module in Dolibarr
([dolibarr-onboarding](https://github.com/ColumbiaGadgetWorks/dolibarr-onboarding)), which holds the
record and has a sandbox for trying the whole flow without real money.

Secrets to add to the Worker (Workers & Pages, website, Settings, Variables and Secrets):

- `DOLIBARR_URL`: Dolibarr's address with no trailing slash. The Worker runs on Cloudflare's
  network, so this has to be reachable from the internet: a public hostname or a Cloudflare Tunnel.
- `DOLIBARR_API_KEY`: the "Key for the website" shown on the module's setup page in Dolibarr.
- `GIVEBUTTER_WEBHOOK_SECRET` (optional): only needed if Givebutter should report payments through
  this site at `/api/givebutter-webhook`. The normal setup does not use it: the "Connect Givebutter"
  button in the Dolibarr module points Givebutter straight at Dolibarr.

Until the first two are set the join page says online signup is unavailable and links to Givebutter
directly, so this can be merged before Dolibarr is ready. `/api/health` shows `DOLIBARR` as true
once they are present. The Turnstile widget on step 1 uses the
action `join` with the same site key and secret as the contact form.

## Member tab (tab.columbiagadgetworks.org)

Members buy sodas, water and materials with prepaid credit by tapping an NFC tag (or scanning its
QR code) with their phone. The pages are `src/tab.js`, served by this Worker on its own hostname:
`/p/<product>` (the product, its price, the balance and a Buy button), `/balance`, `/add` (the
Givebutter top-up page) and `/setup` (email, then an emailed code; the browser is then remembered
with an HttpOnly cookie). The Worker stores nothing: balances, products, codes and the remembered
browsers are in the Dolibarr onboarding module (Members, Onboarding, Member tabs), which also lists
the link to write on each tag. Tests: `node src/tab.test.mjs`.

Setup, once:

- Workers & Pages, website, Settings, Domains & Routes, Add, Custom domain: `tab.columbiagadgetworks.org`.
  Any hostname starting `tab.` gets the tab; the website's own hostname never does.
- Turnstile: the site's widget already lists `columbiagadgetworks.org`, which covers its
  subdomains. If the email form ever says the check failed, add `tab.columbiagadgetworks.org` under
  the widget's Hostname management. Its public site key is `TURNSTILE_SITE_KEY` in `wrangler.jsonc` (the same key as `turnstileSiteKey` in
  `hugo.toml`); the secret is the existing `TURNSTILE_SECRET`.
- `DOLIBARR_URL` and `DOLIBARR_API_KEY` are the join page's.

On the website's own hostname the tab's paths (`/p/*`, `/balance`, `/add`, `/setup`, listed in
`run_worker_first`) are passed straight to the static site. For `wrangler dev`, add
`--var TAB_HOST:localhost` to get the tab on localhost.

## After launch checklist

- Google Search Console: verify the domain, submit `/sitemap.xml`.
- Givebutter: fix the org profile URL to `https://`. (The donation widget is configured.)
- Update `data/events.yaml` whenever a class is scheduled.

## License

Site code: MIT. Content and photos: CC BY-SA 4.0 unless noted.
