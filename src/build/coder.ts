import { existsSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runAgent } from './agent.js';
import type { Coder } from './types.js';

export const CODER_TIMEOUT_MS = 15 * 60_000;

// ---------- Prompt ----------

export interface CoderPromptInput {
  /** True when the product repo has no app yet (no package.json). */
  scaffold: boolean;
  /** 1-based round within the build. */
  round: number;
  /**
   * What a tester saw go wrong in the previous round: `observed` strings and build
   * errors. This is the ONLY per-build input. Scenario titles, steps and expected
   * results must never be put here (FACTORY.md rule 9); `loop.ts` redacts them.
   */
  feedback: string[];
}

/** Builds the full coder prompt. Deliberately takes no scenario data. */
export function buildCoderPrompt(input: CoderPromptInput): string {
  const lines: string[] = [
    'You are the only developer of the web app in the current directory. Nobody will review your code or answer questions, so do not ask any.',
    '',
    'Read SPEC.md in this directory. It is the single source of truth. Make the app satisfy every requirement and every decision in it.',
    '',
    'Target: one mobile-first single-page web app. Vite + React + TypeScript, no backend, all state in localStorage.',
    '',
  ];
  if (input.scaffold) {
    lines.push(
      'This repository has no app yet. First scaffold a Vite + React + TypeScript project in this directory (package.json with a `build` script that outputs to `dist/`, index.html, src/, tsconfig, vite config), run `npm install` so that package-lock.json exists, and add a .gitignore with `node_modules/` and `dist/`. Then implement the spec.',
      '',
    );
  }
  lines.push(
    'Rules:',
    '- Work only inside this directory. Never read or write anything outside it.',
    '- Do not edit SPEC.md.',
    '- `npm run build` must succeed and write the app to `dist/` before you finish. Run it and fix every error.',
    '- Keep package-lock.json in step with package.json (`npm ci` must work).',
    '- The app must load without errors in the browser console.',
    '- If the spec leaves a product question open, pick the most sensible option, build it, and append one line to ASSUMPTIONS.md in exactly this form:',
    '  `- question | option A / option B | what I chose`',
    '  Only append; never rewrite or remove existing lines. Do not record technical choices there, only product behaviour a user would notice.',
    '- When you are done, reply with a two-line summary of what you changed.',
  );
  if (input.feedback.length > 0) {
    lines.push(
      '',
      `This is attempt ${input.round}. A tester used the previous version and reported these problems. Fix all of them, guided by SPEC.md:`,
      ...input.feedback.map((f) => `- ${f.replace(/\s+/g, ' ').trim()}`),
    );
  }
  return lines.join('\n') + '\n';
}

// ---------- Real coder ----------

export type SandboxMode = 'required' | 'off';

export interface ClaudeCoderOptions {
  /** Directories the coder must never read: the factory root, scenarios, preview, data. */
  denyDirs: string[];
  /**
   * `required` (default): Bash runs in the OS sandbox and the CLI refuses to start
   * without one (Linux needs bubblewrap and socat). `off`: no OS sandbox; Bash is cut
   * down to npm/npx/node/git prefixes instead, which is NOT a real boundary because
   * an npm script can run anything.
   */
  sandbox?: SandboxMode;
  /** Hosts Bash may reach when sandboxed. */
  allowedDomains?: string[];
  model?: string;
  timeoutMs?: number;
  bin?: string;
}

const UNSANDBOXED_BASH = [
  'Bash(npm install)',
  'Bash(npm install *)',
  'Bash(npm ci)',
  'Bash(npm run *)',
  'Bash(npm create *)',
  'Bash(npx tsc *)',
  'Bash(npx vite *)',
  'Bash(git status *)',
  'Bash(git diff *)',
  'Bash(git log *)',
  'Bash(mkdir *)',
];

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

/**
 * Permission deny rules for the built-in file tools. A deny rule cannot have an
 * exception, so when the product lives inside a denied directory (the default layout
 * is `<factory>/product`) that directory is expanded into its other children.
 * Rule paths use the `//abs` form the permission syntax requires.
 */
export function denyRules(productDir: string, denyDirs: string[]): string[] {
  const product = resolve(productDir);
  const targets = new Set<string>();
  const add = (dir: string) => {
    const d = resolve(dir);
    if (isInside(d, product)) return; // never deny the product itself
    if (!isInside(product, d)) {
      targets.add(d);
      return;
    }
    if (!existsSync(d)) return;
    for (const entry of readdirSync(d)) add(join(d, entry));
  };
  for (const d of denyDirs) add(d);
  const rules: string[] = [];
  for (const t of [...targets].sort()) {
    for (const tool of ['Read', 'Edit']) {
      rules.push(`${tool}(/${t})`, `${tool}(/${t}/**)`);
    }
  }
  return rules;
}

/** The `--settings` JSON for a coder run. Exported for tests and for the report. */
export function coderSettings(productDir: string, o: ClaudeCoderOptions): Record<string, unknown> {
  const product = resolve(productDir);
  const sandboxed = (o.sandbox ?? 'required') === 'required';
  const settings: Record<string, unknown> = {
    permissions: {
      deny: denyRules(product, o.denyDirs),
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
    },
  };
  if (sandboxed) {
    settings['sandbox'] = {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        denyRead: o.denyDirs.map((d) => resolve(d)),
        // Re-opens the product when it sits inside a denied directory.
        allowRead: [product],
        denyWrite: o.denyDirs.map((d) => resolve(d)).filter((d) => !isInside(product, d)),
      },
      network: { allowedDomains: o.allowedDomains ?? ['registry.npmjs.org'] },
    };
  }
  return settings;
}

/** Full argument list for a coder run (after the base print-mode flags). */
export function coderArgs(productDir: string, o: ClaudeCoderOptions): string[] {
  const sandboxed = (o.sandbox ?? 'required') === 'required';
  const allowed = ['Read', 'Edit', 'Write', 'Glob', 'Grep', ...(sandboxed ? ['Bash'] : UNSANDBOXED_BASH)];
  const args = [
    '--tools',
    'Bash,Read,Edit,Write,Glob,Grep',
    '--allowedTools',
    allowed.join(','),
    '--strict-mcp-config',
    '--settings',
    JSON.stringify(coderSettings(productDir, o)),
  ];
  if (o.model) args.push('--model', o.model);
  return args;
}

/**
 * The real coder: Claude Code CLI, headless, cwd = the product repo, factory env vars
 * stripped (see `childEnv`), 15 minute hard timeout that kills the process group.
 */
export function createClaudeCoder(o: ClaudeCoderOptions): Coder {
  return {
    async run({ prompt, productDir, signal }) {
      const r = await runAgent({
        cwd: productDir,
        prompt,
        args: coderArgs(productDir, o),
        timeoutMs: o.timeoutMs ?? CODER_TIMEOUT_MS,
        signal,
        bin: o.bin,
      });
      return { summary: r.text };
    },
  };
}

/** Default deny list: the factory root plus the runtime folders, wherever they are. */
export function defaultDenyDirs(factoryRoot: string, scenariosDir: string, previewDir: string): string[] {
  return [...new Set([resolve(factoryRoot), resolve(scenariosDir), dirname(resolve(previewDir))])];
}
