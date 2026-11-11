import Anthropic from '@anthropic-ai/sdk';
import type { Config } from '../config.js';

/**
 * The model answered, but not with a usable tool call (no tool call, refusal, cut off).
 * Distinct from transport/API errors, which propagate as the SDK's own error classes.
 */
export class ModelOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelOutputError';
  }
}

export interface ToolCallRequest {
  system: string;
  user: string;
  tool: { name: string; description: string; input_schema: Anthropic.Tool.InputSchema };
  maxTokens?: number;
}

export type ToolCaller = (req: ToolCallRequest) => Promise<unknown>;

/**
 * One model call that must come back as a single call of `req.tool`; resolves to the
 * tool input.
 *
 * The default intake model (claude-opus-5-5) rejects forced `tool_choice` ("tool" /
 * "any") with a 400, so the call is not forced at the API level. Instead the tool is
 * the only one offered, it is `strict` (schema-valid input guaranteed), the prompt says
 * to call it, and a reply without the call is a ModelOutputError the caller retries.
 */
export function createToolCaller(config: Pick<Config, 'anthropicApiKey' | 'intakeModel'>): ToolCaller {
  let client: Anthropic | undefined;
  let strict = true;

  return async (req) => {
    // Empty key: let the SDK resolve credentials from the environment itself.
    client ??= new Anthropic(config.anthropicApiKey ? { apiKey: config.anthropicApiKey } : {});
    const anthropic = client;

    const send = (useStrict: boolean) =>
      anthropic.messages.create({
        model: config.intakeModel,
        max_tokens: req.maxTokens ?? 16000,
        system: req.system,
        tools: [{ ...req.tool, ...(useStrict ? { strict: true } : {}) }],
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        messages: [{ role: 'user', content: req.user }],
      });

    let response: Anthropic.Message;
    try {
      response = await send(strict);
    } catch (err) {
      // A model or schema that does not accept strict tools: fall back to a plain tool.
      // Output is validated by the caller either way.
      if (!(strict && err instanceof Anthropic.BadRequestError)) throw err;
      console.warn(`[intake] strict tool call rejected (${err.message}); retrying without strict`);
      response = await send(false);
      strict = false;
    }

    if (response.stop_reason === 'refusal') {
      throw new ModelOutputError('the model refused the request');
    }
    if (response.stop_reason === 'max_tokens') {
      throw new ModelOutputError('the model ran out of output tokens');
    }
    const call = response.content.find(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use' && b.name === req.tool.name,
    );
    if (!call) throw new ModelOutputError(`the model did not call the ${req.tool.name} tool`);
    return call.input;
  };
}
