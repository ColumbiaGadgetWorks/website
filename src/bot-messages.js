// The off switch for everything the Discord bot posts on its own: cards, alerts,
// voting posts, fund announcements and the threads they go in. "off" in
// wrangler.jsonc (vars, DISCORD_BOT_MESSAGES) stops them all; /api/health shows
// the state. Answers to someone's own press or /fund command still work, and
// existing messages can still be edited, which notifies no one. While Dolibarr's
// training test mode is on, its questions to the testers still go out (approvals.js).
// Dolibarr emails people instead when a card is refused.
export function botMessagesOff(env) {
  return String(env.DISCORD_BOT_MESSAGES || '').toLowerCase() === 'off';
}
