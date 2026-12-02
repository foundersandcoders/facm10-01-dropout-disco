// npx tsx connectors/github/cli.ts <command>
//
//   labels      create/update the factory's own labels on the repo
//   ready       list ready-for-agent issues with no open blockers (what the factory would pick up)
//   feedback    move answered factory:needs-feedback issues back to ready-for-agent
//
// Repo comes from GITHUB_REPO (default things-we-share/picnic).

import { createGitHubIssues } from './index.js';

const repo = process.env.GITHUB_REPO || 'things-we-share/picnic';
const gi = createGitHubIssues({ repo });
const [cmd] = process.argv.slice(2);

async function main() {
  switch (cmd) {
    case 'labels':
      await gi.ensureLabels();
      console.log(`labels ready on ${repo}`);
      break;
    case 'ready':
      for (const i of await gi.listReady()) console.log(`#${i.number} ${i.title}  ${i.url}`);
      break;
    case 'feedback':
      for (const { issue, replies } of await gi.collectFeedback()) console.log(`#${issue.number} answered (${replies.length} new comment(s))`);
      break;
    default:
      console.error('usage: cli.ts labels | ready | feedback');
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
