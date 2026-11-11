import { isAllowedSender, type Config } from '../config.js';
import type { Queries } from '../db/index.js';
import type { InboundMessage, Intake } from '../types.js';

export interface IngestDeps {
  config: Pick<Config, 'allowedSenders'>;
  q: Queries;
  intake: Pick<Intake, 'onEvent'>;
  /** Stored in `events.channel` ('fake', 'telegram', ...). */
  channelName: string;
}

/**
 * Shared inbound handler for every channel adapter.
 *
 * Order matters (FACTORY.md rules 5 and 11): the event row is written first, for every
 * sender, with `allowed` taken from ALLOWED_SENDERS. Only then, and only for allowed
 * senders, is intake told about it. Messages from anyone else are logged and ignored.
 */
export function createIngest(deps: IngestDeps): (m: InboundMessage) => Promise<void> {
  const { config, q, intake, channelName } = deps;
  return async (m: InboundMessage): Promise<void> => {
    const allowed = isAllowedSender(config, m.senderId);
    const id = q.insertEvent({
      channel: channelName,
      chatId: m.chatId,
      externalId: m.externalId,
      direction: 'in',
      senderId: m.senderId,
      senderName: m.senderName,
      text: m.text,
      replyToExternalId: m.replyToExternalId ?? null,
      allowed,
      createdAt: m.timestamp,
    });
    if (allowed) intake.onEvent(id);
  };
}
