// Cloudflare Worker entry point. Static files built by Hugo (public/) are served as assets;
// only /api/* reaches this script. See wrangler.jsonc.
import { handleContact } from './contact.js';
import { handleSubscribe, handleExport } from './subscribe.js';
import { handleCalendar, handleCalendarFeed, refreshEvents, refreshFeed } from './calendar.js';
import { handleFund } from './fund.js';
import { handleDiscord, discordPublicKey, handleGiftNotice, runSync } from './fund-discord.js';
import { handleNotify } from './approvals.js';
import { botMessagesOff } from './bot-messages.js';
import { givebutterConfigured, givebutterLive } from './fund-givebutter.js';
import { handleJoin, handleGivebutterWebhook, joinConfigured } from './join.js';
import { handleTraining, handleTrainingLink, runTrainingSync } from './training.js';
import { handleVoting, handleVotingLink } from './voting.js';
import { handleClasses, handleClassLink } from './classes.js';
import { handleBudget, handlePurchase } from './budget.js';
import { syncDiscordEvents, discordEventsConfigured } from './discord-events.js';
import { handleTab, isTabHost } from './tab.js';

export default {
  async fetch(request, env, ctx) {
    const { pathname, hostname } = new URL(request.url);
    // The member tab has its own hostname (tab.columbiagadgetworks.org) and only its own pages.
    if (isTabHost(hostname, env)) return handleTab(request, env);
    if (pathname === '/api/contact') {
      if (request.method !== 'POST') return new Response('POST only', { status: 405 });
      return handleContact(request, env);
    }
    if (pathname === '/api/subscribe') {
      if (request.method !== 'POST') return new Response('POST only', { status: 405 });
      return handleSubscribe(request, env);
    }
    if (pathname === '/api/calendar') {
      if (request.method !== 'GET') return new Response('GET only', { status: 405 });
      return handleCalendar(request, env, ctx);
    }
    if (pathname === '/api/calendar.ics') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('GET only', { status: 405 });
      return handleCalendarFeed(request, env, ctx);
    }
    if (pathname === '/api/fund/campaigns') {
      if (request.method !== 'GET') return new Response('GET only', { status: 405 });
      return handleFund(request, env, ctx);
    }
    if (pathname === '/api/fund/gift') {
      if (request.method !== 'POST') return new Response('POST only', { status: 405 });
      return handleGiftNotice(request, env, ctx);
    }
    if (pathname === '/api/discord/notify') {
      if (request.method !== 'POST') return new Response('POST only', { status: 405 });
      return handleNotify(request, env);
    }
    if (pathname === '/api/discord/interactions') {
      if (request.method !== 'POST') return new Response('POST only', { status: 405 });
      return handleDiscord(request, env, ctx);
    }
    if (pathname === '/api/subscribers') {
      if (request.method !== 'GET') return new Response('GET only', { status: 405 });
      return handleExport(request, env);
    }
    if (pathname.startsWith('/api/join/')) return handleJoin(request, env, pathname);
    if (pathname.startsWith('/api/training/')) return handleTraining(request, env, ctx, pathname);
    // The buttons in training emails (run_worker_first in wrangler.jsonc). The
    // page's own shell is fetched from the assets by the handler.
    if (pathname === '/training/link/' || pathname === '/training/link') {
      if (new URL(request.url).search === '' && request.method === 'GET') return env.ASSETS.fetch(request);
      return handleTrainingLink(request, env);
    }
    if (pathname.startsWith('/api/voting/')) return handleVoting(request, env, pathname);
    // The buttons in member-vote emails, the same way.
    if (pathname === '/voting/link/' || pathname === '/voting/link') {
      if (new URL(request.url).search === '' && request.method === 'GET') return env.ASSETS.fetch(request);
      return handleVotingLink(request, env);
    }
    if (pathname.startsWith('/api/classes')) return handleClasses(request, env, ctx, pathname);
    // The "I can't come" button in free class emails, the same way.
    if (pathname === '/classes/link/' || pathname === '/classes/link') {
      if (new URL(request.url).search === '' && request.method === 'GET') return env.ASSETS.fetch(request);
      return handleClassLink(request, env);
    }
    if (pathname === '/api/budget') {
      if (request.method !== 'GET') return new Response('GET only', { status: 405 });
      return handleBudget(request, env, ctx);
    }
    if (pathname === '/api/purchase') {
      if (request.method !== 'POST') return new Response('POST only', { status: 405 });
      return handlePurchase(request, env);
    }
    if (pathname === '/api/givebutter-webhook') {
      if (request.method !== 'POST') return new Response('POST only', { status: 405 });
      return handleGivebutterWebhook(request, env);
    }
    if (pathname === '/api/health') {
      // Reports whether each known binding is present, so a misconfigured form is
      // diagnosable. Never reports values, and does not enumerate binding names.
      return Response.json({
        ok: true,
        configured: {
          DISCORD_WEBHOOK_URL: Boolean(env.DISCORD_WEBHOOK_URL),
          TURNSTILE_SECRET: Boolean(env.TURNSTILE_SECRET),
          CALENDAR_ICS_URL: Boolean(env.CALENDAR_ICS_URL),
          FUND_DB: Boolean(env.FUND_DB),
          DISCORD_PUBLIC_KEY: Boolean(env.DISCORD_PUBLIC_KEY),
          DISCORD_PUBLIC_KEY_VALID: Boolean(discordPublicKey(env)),
          DISCORD_BOT_TOKEN: Boolean(env.DISCORD_BOT_TOKEN),
          DISCORD_BOT_MESSAGES_ON: !botMessagesOff(env),
          SUBSCRIBERS: Boolean(env.SUBSCRIBERS),
          SUBSCRIBERS_EXPORT_TOKEN: Boolean(env.SUBSCRIBERS_EXPORT_TOKEN),
          DISCORD_SIGNUP_WEBHOOK_URL: Boolean(env.DISCORD_SIGNUP_WEBHOOK_URL),
          DOLIBARR: joinConfigured(env),
          TURNSTILE_SITE_KEY: Boolean(env.TURNSTILE_SITE_KEY),
          DISCORD_EVENTS_SYNC: discordEventsConfigured(env),
          GIVEBUTTER_WEBHOOK_SECRET: Boolean(env.GIVEBUTTER_WEBHOOK_SECRET),
          GIVEBUTTER_API_KEY: givebutterConfigured(env),
          GIVEBUTTER_SYNC_ON: givebutterLive(env),
          FUND_LOG_CHANNEL_ID: Boolean(env.FUND_LOG_CHANNEL_ID),
        },
      });
    }
    if (pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    return env.ASSETS.fetch(request);
  },

  // Cron triggers (wrangler.jsonc): every five minutes, count new Givebutter
  // gifts toward the shop fund; two minutes after each of those, keep the
  // training catalog in step with Dolibarr or, in the runs where that has nothing
  // due, the saved calendar in step with Google; hourly, copy upcoming calendar
  // events to Discord. One job per run: each run has its own 10 ms of CPU.
  async scheduled(event, env, ctx) {
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    if (event.cron === '*/5 * * * *') {
      // The hourly full pass is at minute 40: Dolibarr's own hourly sync asks
      // Givebutter on the hour, and together they were turned away (HTTP 429).
      if (env.FUND_DB && givebutterConfigured(env) && givebutterLive(env)) {
        ctx.waitUntil(runSync(env, { quick: minute !== 40 }).catch((e) => console.error('givebutter sync failed:', e.message)));
      }
      return;
    }
    if (event.cron === '2-59/5 * * * *') {
      ctx.waitUntil(runTrainingSync(env, new Date(event.scheduledTime)).then(
        (r) => console.log('training sync:', r),
        (e) => console.error('training sync failed:', e.message),
      ));
      // Minutes 12, 27, 42 and 57 read the calendar; 22, 37 and 52 write the .ics
      // file. Minute 7 is the training sync's closed days.
      const calendarJob = minute % 15 >= 10 ? refreshEvents : minute % 15 >= 5 && minute >= 10 ? refreshFeed : null;
      if (calendarJob) {
        ctx.waitUntil(calendarJob(env).then(
          (r) => console.log('calendar:', r),
          (e) => console.error('calendar refresh failed:', e.message),
        ));
      }
      return;
    }
    ctx.waitUntil(
      syncDiscordEvents(env).then(
        (r) => console.log('discord events sync:', r),
        (e) => console.error('discord events sync failed:', e.message),
      ),
    );
  },
};
