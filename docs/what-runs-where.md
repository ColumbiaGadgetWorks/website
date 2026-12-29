# What runs where

Two places do the work:

- **Cloudflare** runs the public website (this repository). It stays up when the shop's internet
  or server is down. The free plan allows each run 10 ms of CPU, so it stores and shows things,
  and does heavy work only in small scheduled steps.
- **The CGW server** (TrueNAS, at the shop) runs Dolibarr, the members' and money records, with the
  onboarding module ([dolibarr-cgw](https://github.com/ColumbiaGadgetWorks/dolibarr-cgw)). It has
  no such limit, but it goes down for reboots and internet outages.

The rule: Dolibarr is the record and does the heavy work, then sends the website the result. The
website keeps a copy, so pages keep loading when Dolibarr does not answer.

## Scheduled jobs on Cloudflare

Set in `wrangler.jsonc`, started by `scheduled()` in `src/index.js`. Each run does one job.

| When | Job | Code | If it fails |
|---|---|---|---|
| Minute 40 | Look for Givebutter refunds, and gifts Dolibarr did not pass on | `src/fund-givebutter.js` | The next run finds them |
| Minutes 2, 17, 32, 47 | Fetch the training catalog from Dolibarr | `src/training.js` | The last copy stays; retried every 5 minutes, and Dolibarr emails when it lasts |
| Minute 7 | Tell Dolibarr which open nights are cancelled | `src/training.js` | Retried the next hour |
| Minutes 12, 27, 42, 57 | Read Google Calendar and save the events | `src/calendar.js` | Visitors get the last good copy for two days |
| Minutes 22, 37, 52 | Write the `.ics` calendar file | `src/calendar.js` | The last file stays |
| Minute 17 | Copy events to Discord | `src/discord-events.js` | Retried the next hour |

## What happens when

| Something happens | Path |
|---|---|
| Someone gives on Givebutter | Givebutter tells Dolibarr, which records it and passes the id to `/api/fund/gift`. The website reads that gift back from Givebutter, counts it and thanks them on the kiosk |
| A gift is refunded | The hourly Givebutter job takes it back out |
| Someone edits the calendar | On the site within about 20 minutes; phone calendars follow hours later, when they next ask |
| Someone books a training or signs up | The website passes it to Dolibarr, which keeps it and sends the emails |
| A tool or trainer changes in Dolibarr | Dolibarr sends the website the new catalog at once |
| Someone uses `/fund` on Discord | Discord calls the website, which keeps fund goals in its own database (D1, `fundraiser`) |

## When something is down

| Down | Still works | Stops |
|---|---|---|
| Dolibarr or the shop's internet | All pages, the calendar, the kiosk's fund totals, tool and training pages | Signup, booking, votes, the member tab. Gifts count at the next hourly check |
| Google Calendar | The calendar, from the saved copy | New edits |
| Givebutter | Everything already counted | New gifts, until it answers |
| Cloudflare | Dolibarr itself | The website |

## Where to look

- Is it up: Uptime Kuma on the CGW server watches the fund feed and the calendar. It cannot warn
  about the server it runs on.
- Which settings are present: `/api/health`.
- What the jobs did, and CPU per run: Cloudflare dashboard, Workers & Pages, `website`,
  Observability. A run stopped for CPU shows as `exceededCpu`.
- Whether Givebutter reaches Dolibarr: the module's setup page in Dolibarr shows the last notice.

## Keeping it inside the free plan

- Ask the database for everything in one `db.batch`; every trip costs CPU, whatever it asks.
- Do not parse the calendar in a request; read the saved events (`occurrences()`).
- Give new scheduled work a run of its own. The free plan has five cron triggers per account, so
  use a free minute of an existing one.
- The tests in `src/*.test.mjs` fail when the fund feed or the calendar goes back to the old ways.
