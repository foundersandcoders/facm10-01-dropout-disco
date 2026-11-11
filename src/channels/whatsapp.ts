import type { Channel, InboundMessage, OutboundMessage } from '../types.js';

/**
 * WhatsApp is out of scope for v1 (FACTORY.md section 11). This stub exists so
 * CHANNEL=whatsapp fails with a clear message instead of a missing module.
 *
 * What the factory needs from a channel: sit in an ordinary group of people, read every
 * message, post replies. The realistic options, as documented on 2026-11-11:
 *
 * 1. Official WhatsApp Cloud API, Groups API (Meta).
 *    developers.facebook.com/docs/whatsapp/cloud-api/groups
 *    - Only groups the business number creates through the API; people join by invite
 *      link. The docs describe no way to add the number to an existing group.
 *    - Max 8 participants per group (up to 10,000 groups per number).
 *    - Needs an Official Business Account; not available to WhatsApp Business app numbers.
 *    - Per-message pricing; webhooks, so the factory would need a public HTTPS endpoint.
 *    Risk: none to the account, it is the sanctioned route. Cost: onboarding effort, and
 *    the 8-person cap and "our group, not yours" model.
 *
 * 2. Baileys (npm `baileys`, github.com/WhiskeySockets/Baileys).
 *    - Speaks the WhatsApp Web protocol directly over a WebSocket, no browser. Logs in
 *      as a linked device of a normal phone number, so it can be added to any existing
 *      group like a person.
 *    - Unofficial: "not affiliated, associated, authorized, endorsed by" WhatsApp, and
 *      the maintainers do not condone use that violates WhatsApp's Terms of Service.
 *      Automated use of a personal account is such a use; the number can be banned
 *      without notice. v7 shipped breaking changes, so expect protocol churn.
 *
 * 3. whatsapp-web.js (github.com/pedroslopez/whatsapp-web.js).
 *    - Drives the real WhatsApp Web client in headless Chromium through Puppeteer.
 *      Same linked-device model and group reach as Baileys, much heavier to run.
 *    - Its README: "it is not guaranteed you will not be blocked by using this method.
 *      WhatsApp does not allow bots or unofficial clients on their platform".
 *
 * Choice: Baileys, on a dedicated number nobody would miss, kept to the low message
 * volume the reporter's noise limit already enforces. It is the only option that works
 * in a group people already have, without a Chromium process or a public webhook. The
 * ban risk is real and accepted; do not use a personal or business-critical number.
 * If the factory must be ToS-clean, use the Cloud API Groups API and live with groups
 * of at most 8 that the bot creates.
 */
export function createWhatsAppChannel(): Channel {
  return {
    name: 'whatsapp',
    async start(_onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
      throw new Error('WhatsApp channel is not implemented (v1 stub). Use CHANNEL=fake or CHANNEL=telegram.');
    },
    async send(_m: OutboundMessage): Promise<{ externalId: string }> {
      throw new Error('WhatsApp channel is not implemented (v1 stub).');
    },
    async stop(): Promise<void> {},
  };
}
