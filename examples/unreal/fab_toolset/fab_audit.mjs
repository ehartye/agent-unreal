// node examples/unreal/fab_toolset/fab_audit.mjs --project <dir | path/to/X.uproject> [--ledger <path>]
//   [--visibility public|private|detect] [--credits <path>]
// The Fab licence-compliance audit (fab-audit-checks.mjs runAudit): which Fab content the project holds, which ledger entry each file
// came from and under which licence class, whether git tracks it, whether the repository is public, and the findings. Prints one
// JSON document (schema agent-unreal-fab-audit@1) to stdout; messages go to stderr. Writes nothing anywhere. The only network use
// is `gh repo view --json visibility`, run only when --visibility is not given (or is detect) and the checkout has a remote on
// github.com. The output holds no absolute path. README.md "Licence audit" documents the rules and what is not decided.
//
// --project is a folder holding exactly one .uproject, or the .uproject itself. --ledger defaults to <ProjectDir>/FabLedger.json
// (fab-ledger.mjs defaultLedgerPath). --credits defaults to the first of CREDITS.md, CREDITS.txt, CREDITS, ATTRIBUTION.md,
// ATTRIBUTION.txt at the project root (any case).
// Exit codes:
//   0  no error finding (warnings and info allowed)
//   1  at least one error finding
//   2  usage or refused, with nothing on stdout: an unknown or repeated argument, a flag without a value or with an empty one, a
//      missing project, a folder with no or several .uproject files, a --visibility other than public, private or detect, a
//      --ledger that is a folder or not a file (LEDGER_PATH), a --credits that is not a file, or an unexpected failure
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { runAudit } from './fab-audit-checks.mjs';
import { LedgerError, defaultLedgerPath } from './fab-ledger.mjs';

const USAGE = 'usage: node fab_audit.mjs --project <dir | path/to/X.uproject> [--ledger <path>] [--visibility public|private|detect] [--credits <path>]';
export const EXIT = Object.freeze({ clean: 0, findings: 1, usage: 2 });
const VALUE_FLAGS = new Set(['--project', '--ledger', '--visibility', '--credits']);
const VISIBILITY = new Set(['public', 'private', 'detect']);

const say = (line) => process.stderr.write(`${line}\n`);
const usage = (why) => { say(`${why}\n${USAGE}`); process.exit(EXIT.usage); };
const statOf = (p) => { try { return statSync(p); } catch { return null; } };

try {
  const options = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    // Only the flag's name is echoed: an argument may carry an absolute path (--project=<path>, a stray value).
    if (!VALUE_FLAGS.has(flag)) usage(flag.startsWith('--') ? `unknown argument ${JSON.stringify(flag.split('=')[0])}` : `unexpected argument at position ${i + 1} (not a known flag)`);
    const name = flag.slice(2);
    if (name in options) usage(`${flag} is given twice`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) usage(`${flag} needs a value`);
    if (value === '') usage(`${flag} "" is empty: give a value or leave the flag out`);
    options[name] = value;
    i += 1;
  }
  if (!options.project) usage('--project is required');
  if (options.visibility !== undefined && !VISIBILITY.has(options.visibility)) usage('--visibility must be public, private or detect');

  const projectArg = resolve(options.project);
  const projectStat = statOf(projectArg);
  let uproject;
  if (!projectStat) usage(`--project ${basename(projectArg)} does not exist`);
  else if (projectStat.isFile()) {
    if (!/\.uproject$/i.test(projectArg)) usage(`--project ${basename(projectArg)} is a file but not a .uproject`);
    uproject = projectArg;
  } else if (projectStat.isDirectory()) {
    let names = [];
    try { names = readdirSync(projectArg, { withFileTypes: true }).filter((e) => e.isFile() && /\.uproject$/i.test(e.name)).map((e) => e.name); } catch (e) { usage(`--project ${basename(projectArg)} cannot be read (${e.code ?? e.name})`); }
    if (names.length !== 1) usage(`--project ${basename(projectArg)} holds ${names.length} .uproject files; it must hold exactly one, or name the .uproject`);
    uproject = join(projectArg, names[0]);
  } else usage(`--project ${basename(projectArg)} is neither a folder nor a .uproject file`);

  if (options.credits !== undefined && !statOf(resolve(options.credits))?.isFile()) usage(`--credits ${basename(resolve(options.credits))} is not a file`);

  let doc;
  try {
    doc = runAudit({
      projectDir: dirname(uproject),
      uprojectName: basename(uproject),
      ledgerPath: options.ledger !== undefined ? resolve(options.ledger) : defaultLedgerPath(uproject),
      visibility: options.visibility ?? 'detect',
      creditsPath: options.credits !== undefined ? resolve(options.credits) : null,
    });
  } catch (error) {
    if (error instanceof LedgerError && error.code === 'LEDGER_PATH') usage(`--ledger refused: ${error.reason}`);
    throw error;
  }
  process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
  say(`fab audit: ${doc.summary.error} error, ${doc.summary.warning} warning, ${doc.summary.info} info`);
  // exitCode, not exit(): a large document on a pipe is written out in full before the process ends.
  process.exitCode = doc.exitCode === 0 ? EXIT.clean : EXIT.findings;
} catch (error) {
  say(`failed: ${error?.code ?? error?.name ?? 'ERROR'}`);
  process.exit(EXIT.usage);
}
