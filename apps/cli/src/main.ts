import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { KernelClient } from '../../../packages/kernel/src/index.js';

const integrations = new Map<string, (args: string[]) => Promise<unknown>>([
  ['plugins', async (args) => (await import('./extensions-cli.js')).runPluginsCli(args)],
  ['skills', async (args) => (await import('./skills-cli.js')).runSkillsCli(args)],
  ['models', async (args) => (await import('./model-backends-cli.js')).runModelBackendsCli(args)],
  ['knowledge', async (args) => (await import('./knowledge-cli.js')).runKnowledgeCli(args)],
  ['video', async (args) => (await import('./video-cli.js')).runVideoCli(args)],
  ['goal', async (args) => (await import('./goal-cli.js')).runGoalCli(args)],
  ['idle', async (args) => (await import('./idle-cli.js')).runIdleCli(args)],
  ['board', async (args) => (await import('./team-board-cli.js')).runBoardCli(args)],
  ['team', async (args) => (await import('./team-board-cli.js')).runTeamCli(args)],
  ['workflow', async (args) => (await import('./workflow-cli.js')).runWorkflowCli(args)],
  ['history', async (args) => (await import('./history-cli.js')).runHistoryCli(args)],
  ['companion', async (args) => (await import('./companion-cli.js')).runCompanionCli(args)],
  ['gateway', async (args) => (await import('./gateway-cli.js')).runGatewayCli(args)],
  ['location', async (args) => (await import('./location-cli.js')).runLocationCli(args)],
]);

const args = process.argv.slice(2);
function option(name: string, fallback: string): string {
  const i = args.indexOf(name);
  return i < 0 ? fallback : (args[i + 1] ?? fallback);
}
const action = args[0] ?? 'help';
const integration = integrations.get(action);
const optionEnd = args.indexOf('--');
const options = optionEnd < 0 ? args : args.slice(0, optionEnd);
const dataDir = resolve(option('--data-dir', '.horae/default'));
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
function printError(error: unknown) {
  process.stderr.write(
    `${JSON.stringify({ error: error instanceof Error ? error.message : String(error), code: typeof error === 'object' && error !== null && 'code' in error ? error.code : 'HARNESS_ERROR' })}\n`,
  );
  process.exitCode = 1;
}

if (action === 'help' || action === '--help') {
  process.stdout.write(
    `Horae — durable kernel and local integrations

Commands
  serve [--profile <name> | --data-dir <directory>] [--port <port>]
    [--companion-port <port> --companion-host <address> --companion-origin <https-url> --companion-cert <pem> --companion-key <pem>]
  exec [--server <url>] [--json] [--request-id <id>] [--output-schema <file>] [--output-last-message <file>] <prompt|->
  exec --session <id> [--run <id>] [--after <cursor>] [--json]
  -p, --print [--continue | --resume <id-or-name>] [--output-format text|json|stream-json] [prompt|-]
     [--input-format text|stream-json] [--replay-user-messages] (stream-json input and output for replay)
     [--fork-session] [--name <title>] [--session-id <uuid>] [--max-turns <1..200>] [--json-schema <JSON> | --output-schema <file>]
     [--include-partial-messages | --no-partial-messages] (stream-json)
  session status|result|stop|pause|resume|fork|submission|approvals|approve|deny <id>
  session list [--query <title>] [--project <id>] [--archived exclude|include|only] [--limit <1..50>] [--cursor <token>]
  session messages <id> [--after <sequence> | --cursor <token>] [--limit <1..50>]
  session rename <id> <title> [--expected-revision <organization-revision>] [--request-id <id>]
  session review-approval <id> <approval-id> --model <entry-id> --policy-revision <revision>
  session approval-review <id> <approval-id>
  session approval-reviewer <id>
  session configure-approval-reviewer <id> --model <entry-id> [--auto-approve-create <path>]
  session configure-approval-reviewer <id> --disable-reviewer
  session language <id> <path> [--operation diagnostics|definition|references|hover] [--line <0-based> --character <0-based>]
  sandbox run <session-id> --argv <JSON array> [--write] [--export <path>]
  session export <id> <archive.json>
  session export <id> <archive.horae> --portable
  session bundle-manifest <id>
  session bundle-artifact <id> <hash> --output <file>
  session watch-workspace <id> [--path <relative-path>]
  session checkpoints <id> [--after <sequence>]
  session rewind <id> --before <sequence> --scope <files|conversation|both>
  session import <archive.json> [--request-id <id>] [--model <entry-id>]
  profile list
  profile create|stop <name>
  profile model <name> --provider <provider> --model <model>
  profile backup|restore <name> <backup-directory>
  worktree list <repository>
  worktree add <repository> <directory> [--ref <revision>]
  worktree bind <repository> <directory> --session <id> [--edit]
  worktree remove <repository> <directory>
  terminal grant <session-id> <directory> [--profile <name>]
  terminal open <session-id>
  terminal attach|read|close <session-id> <terminal-id>
  review <repository> [--base <ref> | --commit <ref> | --uncommitted]
  info
  create [--mode coding|research|reasoning|general] [--budget 20]
  run <task-id>
  show <task-id>
  list
  events <task-id>
  cancel <task-id>
  revise <task-id>
  submit <command.json>
  backup <empty-destination>
  recover-upgrade <upgrade-backup> --data-dir <stopped-profile>
  demo
  mcp discover <config.json>
  mcp call <config.json> <catalog-hash> <tool> <arguments.json>
  mcp setup | servers | configure <config.json>
  mcp status|refresh|reconnect|authorize|auth-status|disable <server-id>
  mcp auth-cancel <server-id> <attempt-id>
  mcp app <session-id> <tool-request-id> | close-app <app-id>
  plugins list | inspect <id> | install <package.json> | enable|disable|rollback|remove <id>
  plugins catalogs | catalog-add <catalog.json> | catalog-import <https-url> --digest <hash>
  plugins install-from-catalog <id> <version> --catalog <id>
  skills profile | catalog <session-id> | activate <session-id> <name> | deactivate <session-id> | propose <SKILL.md>
  review list [session-id] | show|source|approve|reject skill|experience <candidate-id>
  models list | connection|model|pool|preferences|catalog|test <input.json>
  knowledge list --data-dir <existing-profile> [--offset <n>] [--limit <1..100>]
  knowledge reindex <collection-id> <generation-hash> --data-dir <existing-profile> [--dry-run | --apply]
    Preview by default. Stop the local profile before upgrading a registered public generation.
  video prompt <file> --prompt <text> [--session <id>] [--strategy native|frames|auto]
  goal list | get <session-id> | set <session-id> <objective> [--token-budget <tokens>]
  goal pause|resume <session-id> | block|complete <session-id> <reason>
  idle request <session-id> [--id <ticket-id>] [--prompt <text>] [--manual]
  idle list [session-id] | get|consume|cancel <ticket-id>
  board list [session-id] | get|history <card-id> | source <card-id> <hash> | apply <command.json>
  team get <session-id> [plan-id] | inbox <session-id> <plan-id> <scope-id> | apply <command.json>
  workflow define <definition.json> | start <input.json> [--background] | apply <command.json>
  workflow get|wait|result|pause|resume|cancel <run-id> | list | definitions | schedules
  history import <session.jsonl[.gz|.zst]> [--format auto|codex|claude-code] [--session <id>]
  history report <session-id> | asset <session-id> <asset-id> [--output <file>]
  companion pair <session-id> [--access observe|control] [--origin <url>] [--label <label>]
  companion list|take-local <session-id> | revoke|revoke-pair <session-id> <id>
  gateway list | get|receipts <route-id> | apply <command.json>
  location list | info <id> | apply <command.json>
  location probe|files|snapshot <id> --revision <n>
  location attach <id> <session-id> --revision <n>
  location pull|push <id> <remote-path> <local-path> --revision <n> [--expected-hash <hash|new>]
  location jobs <session-id> | job-command <session-id> <command.json>
  acp [--data-dir <directory>] [--project <id>] [--node <path>] [--daemon <path>]

Kernel commands accept --data-dir <directory>.
The standalone control API uses HORAE_SERVER_TOKEN.
`,
  );
} else if (
  action === 'serve' ||
  action === 'exec' ||
  (action.startsWith('-') &&
    options.some((arg) =>
      [
        '-p',
        '--print',
        '-c',
        '--continue',
        '-r',
        '--resume',
        '--fork-session',
        '--session-id',
      ].includes(arg.split('=', 1)[0]!),
    )) ||
  action === 'session' ||
  action === 'sandbox'
) {
  try {
    const { execSession, serveSessions, sessionCommand, sandboxCommand } =
      await import('./session-cli.js');
    const rest = args.slice(1);
    if (action === 'serve') await serveSessions(rest);
    else if (action === 'session') await sessionCommand(rest);
    else if (action === 'sandbox') await sandboxCommand(rest);
    else if (action === 'exec') await execSession(rest);
    else await execSession(args, true);
  } catch (error) {
    printError(error);
  }
} else if (action === 'recover-upgrade') {
  try {
    if (args.length !== 4 || args[2] !== '--data-dir' || !args[1] || !args[3])
      throw new Error('Use horae recover-upgrade <upgrade-backup> --data-dir <stopped-profile>.');
    const { restoreUpgradeBackup } =
      await import('../../../packages/storage/src/backup-restore.js');
    print(await restoreUpgradeBackup(resolve(args[1]), resolve(args[3])));
  } catch (error) {
    printError(error);
  }
} else if (action === 'profile') {
  try {
    const { profileCommand } = await import('./profile-cli.js');
    await profileCommand(args.slice(1));
  } catch (error) {
    printError(error);
  }
} else if (action === 'terminal') {
  try {
    const { terminalCommand } = await import('./terminal-cli.js');
    await terminalCommand(args.slice(1));
  } catch (error) {
    printError(error);
  }
} else if (action === 'worktree' || action === 'review') {
  try {
    const rest = args.slice(1);
    if (action === 'review' && (await import('./review-options.js')).isCandidateReview(rest)) {
      print(await (await import('./skills-cli.js')).runReviewCli(rest));
    } else {
      const { reviewCommand, worktreeCommand } = await import('./git-cli.js');
      await (action === 'review' ? reviewCommand : worktreeCommand)(rest);
    }
  } catch (error) {
    printError(error);
  }
} else if (integration) {
  try {
    print(await integration(args.slice(1)));
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  }
} else if (action === 'mcp') {
  try {
    const { runMcpCli } = await import('./mcp.js');
    print(await runMcpCli(args.slice(1)));
  } catch (error) {
    printError(error);
  }
} else if (action === 'acp') {
  try {
    const { runAcpCli } = await import('./acp.js');
    await runAcpCli(args.slice(1));
  } catch (error) {
    printError(error);
  }
} else {
  let client: KernelClient | undefined;
  try {
    const { KernelClient, command } = await import('../../../packages/kernel/src/index.js');
    client = await KernelClient.open(dataDir);
    const taskId = args[1];
    switch (action) {
      case 'info':
        print(await client.info());
        break;
      case 'create': {
        const { createFixtureTask } =
          await import('../../../packages/kernel/src/fixture-runner.js');
        const { ModeSchema } = await import('../../../packages/contracts/src/index.js');
        print(
          await createFixtureTask(
            client,
            ModeSchema.parse(option('--mode', 'general')),
            undefined,
            Number(option('--budget', '20')),
          ),
        );
        break;
      }
      case 'run': {
        const { runFixture } = await import('../../../packages/kernel/src/fixture-runner.js');
        if (!taskId) throw new Error('Task ID required');
        print(await runFixture(client, dataDir, taskId));
        break;
      }
      case 'show':
        if (!taskId) throw new Error('Task ID required');
        print(await client.view(taskId));
        break;
      case 'list':
        print(await client.list());
        break;
      case 'events':
        print(await client.events(taskId));
        break;
      case 'cancel':
      case 'revise': {
        if (!taskId) throw new Error('Task ID required');
        const { task } = await client.view(taskId);
        print(
          await client.command(
            command(action === 'cancel' ? 'task.cancel' : 'task.revise', {
              taskId,
              ownerEpoch: task.ownerEpoch,
              expectedRevision: task.revision,
              ...(action === 'revise' ? { inputChanged: true } : {}),
            }),
          ),
        );
        break;
      }
      case 'submit':
        if (!taskId) throw new Error('Command JSON file required');
        print(await client.command(JSON.parse(readFileSync(resolve(taskId), 'utf8'))));
        break;
      case 'backup':
        if (!taskId) throw new Error('Empty backup directory required');
        print(await client.backup(resolve(taskId)));
        break;
      case 'demo': {
        const { createFixtureTask, runFixture } =
          await import('../../../packages/kernel/src/fixture-runner.js');
        const results = [];
        for (const mode of ['coding', 'research', 'reasoning', 'general'] as const) {
          const created = await createFixtureTask(client, mode);
          const final = await runFixture(client, dataDir, created.task.id);
          results.push({
            mode,
            taskId: final.task.id,
            status: final.task.status,
            budget: final.budget,
            evidence: final.evidence.map((e) => e.status),
          });
        }
        print({ source: 'mock-only-g0', dataDir, runtime: await client.info(), results });
        break;
      }
      default:
        throw new Error(`Unknown command: ${action}`);
    }
  } catch (error) {
    printError(error);
  } finally {
    await client?.close();
  }
}
