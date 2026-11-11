import type { ValidatorReport } from '../types.js';

/** A scenario as the validator sees it. Never handed to a `Coder`. */
export interface ScenarioInput {
  id: number;
  title: string;
  steps: string[];
  expected: string;
}

export interface CoderInput {
  /**
   * The complete prompt. It is built by `buildCoderPrompt` from the round number, the
   * scaffold flag and the `observed` strings of failed results. A `Coder` receives
   * nothing else about the build, by construction (FACTORY.md rule 9).
   */
  prompt: string;
  /** Absolute path of the product repo; the coder's working directory. */
  productDir: string;
  /** Aborted on `stop()`. Implementations should kill their child process. */
  signal: AbortSignal;
}

export interface CoderResult {
  /** Free-text summary printed by the agent. Logged only. */
  summary: string;
}

/** Runs one coding round. Throwing (or rejecting) ends the build as `failed`. */
export interface Coder {
  run(input: CoderInput): Promise<CoderResult>;
}

export interface ValidatorInput {
  productDir: string;
  /** Active scenarios. Empty means smoke check only. */
  scenarios: ScenarioInput[];
  /** Working directory of the validator agent; `current.json` is written here. */
  scenariosDir: string;
  signal: AbortSignal;
}

export interface ValidatorOutput {
  report: ValidatorReport;
  /** Absolute path of the build output, when the product built. Published on pass. */
  distDir: string | null;
  /**
   * Set when the product failed to install/build or produced no index.html. This text
   * comes from the product's own build output, so it is safe to show the coder.
   */
  buildError?: string;
}

/** Builds, serves and checks the product. Throwing ends the build as `failed`. */
export interface Validator {
  validate(input: ValidatorInput): Promise<ValidatorOutput>;
}

export type Logger = (message: string) => void;
