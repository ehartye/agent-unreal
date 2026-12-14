/** @lane merge @subject skills @subject scripts/lint-skills.mjs @subject scripts/check.mjs @subject README.md */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DEFAULTS, discoverSkills, libraryReport, lintSkill, listingLength, parseFrontmatter } from './lint-skills.mjs';
import { DIFF_AWARE, STRICTNESS } from './check.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const SKILLS_DIR = join(ROOT, 'skills');

const EXPECTED_SKILLS = [
  'uefn',
  'unreal-animation',
  'unreal-architecture',
  'unreal-editor-scripting',
  'unreal-effects',
  'unreal-fab',
  'unreal-gameplay',
  'unreal-import',
  'unreal-metahuman',
  'unreal-mutable',
  'unreal-native',
  'unreal-procedural',
  'unreal-quality',
  'unreal-rendering',
  'unreal-umg',
  'unreal-verify',
];

// Intentional shared-word pairs bounded to <= 1 in the post-M2/M3 library.
const ALLOWED_SHARED_PAIRS = new Map([
  ['uefn|unreal-import', ['collision', 'wav/wavs']],
]);

const readRepoFile = (rel) => readFileSync(join(ROOT, rel), 'utf8');

function strictnessOptionsFor(name) {
  const flags = STRICTNESS[name] ?? [];
  const opts = {};
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--require-claims') opts.requireClaims = true;
    else if (flag === '--skill-md-labels') opts.skillMdLabels = true;
    else if (flag === '--label-pattern') opts.labelPattern = flags[++i];
  }
  return opts;
}

// --- 1. Frontmatter & Trigger-Isolation Invariants across all 16 skills -----------------------------------------------

test('all 16 expected skills exist, pass lintSkill with 0 errors, and satisfy frontmatter & listing budgets', () => {
  const dirs = discoverSkills(SKILLS_DIR);
  const names = dirs.map((d) => basename(d)).sort();
  assert.deepEqual(names, EXPECTED_SKILLS);

  for (const dir of dirs) {
    const name = basename(dir);
    const errors = lintSkill(dir, strictnessOptionsFor(name)).filter((f) => f.level !== 'warning');
    assert.deepEqual(errors, [], `${name} has lint errors: ${JSON.stringify(errors)}`);

    const fm = parseFrontmatter(readFileSync(join(dir, 'SKILL.md'), 'utf8'));
    assert.ok(fm, `${name} must have frontmatter`);
    const description = fm.data.description ?? '';
    const whenToUse = fm.data.when_to_use ?? '';
    assert.match(whenToUse, /^Use when\b/, `${name} when_to_use must start with "Use when"`);
    assert.match(description, /\bNot for\b/i, `${name} description must include "Not for"`);

    const combined = listingLength(description, whenToUse);
    assert.ok(
      combined < DEFAULTS.listingWarn,
      `${name} listing length ${combined} must stay strictly below ${DEFAULTS.listingWarn}`,
    );
  }
});

test('libraryReport trigger-word overlap stays bounded to at most the single intentional uefn/unreal-import pair', () => {
  const { shared } = libraryReport(discoverSkills(SKILLS_DIR));
  assert.ok(shared.length <= 1, `expected <= 1 shared trigger-word pair, got ${JSON.stringify(shared)}`);
  for (const pair of shared) {
    const key = [...pair.skills].sort().join('|');
    const expectedWords = ALLOWED_SHARED_PAIRS.get(key);
    assert.ok(expectedWords, `unexpected shared trigger-word pair: ${JSON.stringify(pair)}`);
    assert.deepEqual(pair.words, expectedWords, `unexpected shared words for ${key}`);
  }
});

// --- 2. Scenario-Based Routing Scorer & Prompt Disambiguation (>= 32 scenarios) ---------------------------------------

const ROUTE_STOP = new Set(
  ('a an the and or of to in on for with from by as at is are be it its this that these those when use used using not no '
    + 'my your you we can may into than then also any all one two more most other such what which who whom how why whether '
    + 'about asked ask while where there their them they have has had do does done will would should could rather than '
    + 'instead should need needs missing never order want wants custom write implement add check').split(' '),
);

function normalizeStem(word) {
  let w = word.toLowerCase();
  if (/^licen[cs]e[sd]?$/.test(w)) return 'licenc';
  if (w.endsWith('ies') && w.length > 4) w = `${w.slice(0, -3)}y`;
  else if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3);
  else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2);
  else if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) w = w.slice(0, -1);
  return w;
}

function tokenizeRoute(text) {
  const rawMatches = text.toLowerCase().match(/[a-z][a-z0-9_./+-]*/g) ?? [];
  const seq = [];
  const seen = new Set();
  const push = (token) => {
    const norm = normalizeStem(token);
    if (norm.length < 2 || ROUTE_STOP.has(norm)) return;
    seq.push(norm);
    seen.add(norm);
  };
  for (const raw of rawMatches) {
    const clean = raw.replace(/^[./+-]+|[./+-]+$/g, '');
    if (!clean) continue;
    push(clean);
    if (/[_./+-]/.test(clean)) {
      for (const part of clean.split(/[_./+-]+/)) push(part);
    }
  }
  const bigrams = new Set();
  for (let i = 0; i + 1 < seq.length; i++) {
    if (seq[i] !== seq[i + 1]) bigrams.add(`${seq[i]} ${seq[i + 1]}`);
  }
  return { tokens: seen, bigrams };
}

function buildSkillIndex() {
  const rawSkills = discoverSkills(SKILLS_DIR).map((dir) => {
    const name = basename(dir);
    const fm = parseFrontmatter(readFileSync(join(dir, 'SKILL.md'), 'utf8'));
    const description = fm?.data.description ?? '';
    const whenToUse = fm?.data.when_to_use ?? '';
    const [positiveDesc = '', negativeDesc = ''] = description.split(/\b(?:not for|do not use)\b/i);

    // Strip "(use <other-skill>)" / skill-id handoffs from negative clauses so penalties target excluded concepts, not skill names.
    const cleanedNegative = negativeDesc.replace(/\([^)]*\)/g, ' ');
    return {
      name,
      nameRoute: tokenizeRoute(name.replace(/-/g, ' ')),
      posDescRoute: tokenizeRoute(positiveDesc),
      whenRoute: tokenizeRoute(whenToUse),
      negRoute: tokenizeRoute(cleanedNegative),
    };
  });

  const N = rawSkills.length;
  const df = new Map();
  for (const s of rawSkills) {
    const union = new Set([...s.nameRoute.tokens, ...s.posDescRoute.tokens, ...s.whenRoute.tokens]);
    for (const t of union) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const idf = (t) => {
    const n = df.get(t) ?? 0;
    return Math.log(1 + (N - n + 0.5) / (n + 0.5));
  };
  return { skills: rawSkills, idf };
}

function scorePrompt(index, prompt) {
  const { tokens, bigrams } = tokenizeRoute(prompt);
  return index.skills
    .map((s) => {
      let score = 0;
      for (const t of tokens) {
        const w = index.idf(t);
        let pos = 0;
        if (s.nameRoute.tokens.has(t)) pos += 1.4 * w;
        if (s.posDescRoute.tokens.has(t)) pos += 1.0 * w;
        if (s.whenRoute.tokens.has(t)) pos += 1.2 * w;
        score += pos;
        if (pos === 0 && s.negRoute.tokens.has(t)) {
          score -= 0.7 * w;
        }
      }
      for (const bg of bigrams) {
        if (s.posDescRoute.bigrams.has(bg) || s.whenRoute.bigrams.has(bg)) score += 1.5;
        else if (s.negRoute.bigrams.has(bg)) score -= 1.0;
      }
      return { name: s.name, score: Number(score.toFixed(4)) };
    })
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

// Each entry: [expectedSkill, category, prompt]
const SCENARIOS = [
  // --- Game-system selection & anti-reinvention (10 core requirements) ---
  ['unreal-gameplay', 'anti-reinvention', 'Implement character abilities with cooldowns, mana costs, stat effects, and networked prediction instead of a custom ability manager'],
  ['unreal-gameplay', 'anti-reinvention', 'Replace raw tick polling for player controls with contextual Enhanced Input bindings and control schemes'],
  ['unreal-gameplay', 'anti-reinvention', 'Fix CharacterMovementComponent AddTickPrerequisiteActor tick prerequisite cycles using bTickBeforeOwner'],
  ['unreal-gameplay', 'anti-reinvention', 'Build NPC behavior and AI sensing using StateTree and Smart Objects instead of a custom AI tick loop'],
  ['unreal-architecture', 'anti-reinvention', 'Decide whether match state belongs on GameInstance, GameState, PlayerState, or a subsystem instead of a custom singleton manager'],
  ['unreal-mutable', 'anti-reinvention', 'Swap cosmetic hats, clothing, and gear on a character at runtime using a Customizable Object instead of a custom mesh merger'],
  ['unreal-umg', 'anti-reinvention', 'Set up Common UI activatable widgets, Common Input Settings, and gamepad focus routing instead of a custom Slate input loop'],
  ['unreal-procedural', 'anti-reinvention', 'Scatter foliage and biomes by rules in a running game with PCG or edit meshes with Geometry Scripting instead of a custom scatter loop'],
  ['unreal-procedural', 'anti-reinvention', 'Schedule Quartz clocks and beat events with MetaSounds and Audio Modulation Control Buses instead of custom audio timers'],
  ['unreal-quality', 'anti-reinvention', 'Choose between CQTest, Automation Spec, Functional Tests, and Gauntlet instead of writing a custom test harness'],

  // --- Tool & boundary disambiguation + full 16-skill coverage (>= 2 scenarios per skill) ---
  ['uefn', 'uefn', 'Wire a Fortnite island Button device to Verse references and fix mirrored UEFN FBX collision'],
  ['uefn', 'uefn', 'Import rendered WAVs in UEFN with SoundFactory, check the 256 MB island budget, or fix edited Python helpers in a live UEFN session'],

  ['unreal-animation', 'animation', 'Render a Level Sequence offline with Movie Render Queue and configure warm-up samples and render passes'],
  ['unreal-animation', 'animation', 'Build an Animation Blueprint state machine or AnimDynamics AnimGraph node from C++ and set up Control Rig IK retargeting'],

  ['unreal-architecture', 'architecture', 'Audit Build.cs module boundaries, IWYU includes, circular dependencies, and splitting a feature into a Game Feature plugin'],

  ['unreal-editor-scripting', 'editor-scripting', 'Compare unreal.Guid values, look up an AnimBlueprint parent class from editor Python, or choose between -ExecutePythonScript and -ExecCmds'],
  ['unreal-editor-scripting', 'editor-scripting', 'Add Landscape creation from Python through an editor C++ bridge module and inspect what Python reaches'],

  ['unreal-effects', 'effects', 'Author a Niagara particle system for fire and smoke from Python, set emitter spawn rates, or persist user variables on a fluid template'],
  ['unreal-effects', 'effects', 'Give a Niagara particle or ribbon an ink outline or fracture props apart with a Chaos Geometry Collection'],

  ['unreal-fab', 'fab', 'Search Fab marketplace listings, check Quixel Bridge or Megascans quality tiers, and install an asset pack through FabToolset'],
  ['unreal-fab', 'fab', 'Track asset provenance in FabLedger.json and audit a repository for Fab Standard, CC BY, NoAI, or copyleft licence compliance'],

  ['unreal-import', 'import', 'Import a local GLB model, agent-sprites atlas, or agent-beeps WAV into Unreal with a per-mesh Nanite, material, and collision policy'],
  ['unreal-import', 'import', 'Import an agent-beeps WAV or song export into an Unreal project by script and check missing clips'],
  ['unreal-import', 'import', 'Fix a GLB that splits into 48 skeletal meshes on import or reuse a guarded /Game/Generated import safely'],

  ['unreal-metahuman', 'metahuman', 'Create a MetaHuman from a preset with MetaHumanCharacterEditorSubsystem and request MetaHuman Cloud auto-rigging and textures'],
  ['unreal-metahuman', 'metahuman', 'Retry a build_meta_human Cannot break link failure and animate the face with CTRL_expressions control curves'],

  ['unreal-mutable', 'mutable', 'Compile a Customizable Object or Instance headless from a script under a timeout and diagnose a Mutable compile hang'],

  ['unreal-native', 'native', 'Fix an adaptive unity C++ build failure, cook and stage a Windows build that falls back on uncooked assets, or debug FCanvas UFont drawing'],
  ['unreal-native', 'native', 'Profile frame time against a 120 fps budget, capture an Unreal Insights utrace, and compare implementations on a stage'],

  ['unreal-procedural', 'procedural', 'Build an open world on World Partition with a Landscape proxy grid, Water lakes, or Mesh Terrain with caves and overhangs'],

  ['unreal-quality', 'quality', 'Audit flaky CI test lanes, verify trustworthy frame-time measurement conditions, and plan a consumer engine upgrade checklist'],

  ['unreal-rendering', 'rendering', 'Give meshes and characters a toon or cel look using Substrate materials rather than Niagara particles'],
  ['unreal-rendering', 'rendering', 'Isolate a lighting sheen, glare, or reflection artifact with show flags, Lumen, and directional lights competing in forward shading'],
  ['unreal-rendering', 'rendering', 'Tune Lumen global illumination, MegaLights, Virtual Shadow Maps, Nanite dense geometry, and TSR upscaling in a production stack'],

  ['unreal-umg', 'umg', 'Create a Widget Blueprint from a script, bind an MVVM view model, and capture a widget frame offscreen when high-res screenshot omits UI'],

  ['unreal-verify', 'verify', 'Declare and validate a suite manifest with unreal-verify.mjs or run an exact-revision remote suite via unreal-remote.mjs'],
  ['unreal-verify', 'verify', 'Troubleshoot an unqualified regression.json receipt, declare an expected rejected_replay refusal, or diagnose launcher_pre_dispatch_refusal'],
];

test(`scenario-based routing covers all 16 skills with >= 32 scenarios and routes every scenario accurately (${SCENARIOS.length} scenarios)`, () => {
  assert.ok(SCENARIOS.length >= 32, `expected >= 32 scenarios, got ${SCENARIOS.length}`);
  const counts = new Map(EXPECTED_SKILLS.map((name) => [name, 0]));
  for (const [expected] of SCENARIOS) {
    assert.ok(counts.has(expected), `unknown expected skill ${expected}`);
    counts.set(expected, counts.get(expected) + 1);
  }
  for (const [skill, count] of counts) {
    assert.ok(count >= 2, `expected >= 2 routing scenarios for ${skill}, got ${count}`);
  }

  const index = buildSkillIndex();
  for (const [expected, category, prompt] of SCENARIOS) {
    const ranked = scorePrompt(index, prompt);
    assert.equal(
      ranked[0].name,
      expected,
      `[${category}] expected "${prompt}" to route to ${expected}, got ${JSON.stringify(ranked.slice(0, 4))}`,
    );
    assert.ok(
      ranked[0].score > ranked[1].score,
      `[${category}] expected "${prompt}" top score (${ranked[0].name}: ${ranked[0].score}) to strictly beat runner-up (${ranked[1].name}: ${ranked[1].score})`,
    );
  }
});

// --- 3. Best-Practice & Anti-Reinvention Guidance Checks --------------------------------------------------------------

test('best-practice and anti-reinvention P0/P1 guardrails are present across skill docs and README', () => {
  const checks = [
    // P0-4: unreal-architecture IWYUSupport.Full & ModuleRules.Obsolete.cs + subsystem anti-reinvention
    ['skills/unreal-architecture/references/unreal-architecture-modules.md', /IWYUSupport\.Full/],
    ['skills/unreal-architecture/references/unreal-architecture-modules.md', /ModuleRules\.Obsolete\.cs/],
    ['skills/unreal-architecture/references/unreal-architecture-modules.md', /bEnforceIWYU\s*=\s*true`? is (?:a no-op|redundant and deprecated)/],
    ['skills/unreal-architecture/references/unreal-architecture-audit.md', /bValidateCircularDependencies/],
    ['skills/unreal-architecture/SKILL.md', /Subsystems.*custom singletons/s],

    // P0-5 & P1-2: unreal-gameplay bTickBeforeOwner & built-in system anti-reinvention
    ['skills/unreal-gameplay/references/unreal-character-movement.md', /bTickBeforeOwner\s*=\s*false/],
    ['skills/unreal-gameplay/references/unreal-character-movement.md', /AddTickPrerequisiteActor\(this\)/],
    ['skills/unreal-gameplay/references/unreal-character-movement.md', /Never suppress tick cycle/],
    ['skills/unreal-gameplay/SKILL.md', /Prefer Unreal's built-in gameplay systems/],

    // P0-7: unreal-editor-scripting Guid.to_string, get_blueprint_parent_class, make_instancer caveat
    ['skills/unreal-editor-scripting/references/unreal-editor-python.md', /guid\.to_string\(\)/],
    ['skills/unreal-editor-scripting/references/unreal-editor-python.md', /get_blueprint_parent_class/],
    ['skills/unreal-editor-scripting/references/unreal-editor-python-maps.md', /make_instancer.*MoviePipelinePIEExecutor/s],

    // P0-8: unreal-native FileOpenOrder, InstalledNoZenLocalFallback, remaining_job_members, built-in boundaries
    ['skills/unreal-native/references/unreal-native-packaging.md', /remaining_job_members/],
    ['skills/unreal-native/references/unreal-native-packaging.md', /InstalledNoZenLocalFallback/],
    ['skills/unreal-native/references/unreal-native-packaging.md', /Build\/Windows\/FileOpenOrder\/EditorOpenOrder\.log/],
    ['skills/unreal-native/references/unreal-native-packaging.md', /CookerOpenOrder\.log/],
    ['skills/unreal-native/SKILL.md', /Prefer built-in Unreal subsystems/],

    // P0-9: unreal-import /Game/Generated/ upfront, materialsBySlot, textures read-back, cygpath -m
    ['skills/unreal-import/SKILL.md', /\/Game\/Generated\/<one-asset-folder>/],
    ['skills/unreal-import/references/unreal-import-policy.md', /materialsBySlot/],
    ['skills/unreal-import/references/unreal-import-policy.md', /report\.textures/],
    ['skills/unreal-import/references/unreal-import-notes.md', /cygpath -m/],
    ['skills/unreal-import/references/unreal-import-reuse.md', /AndroidFileServerRuntimeSettings/],

    // P0-10: unreal-effects AddUserVariables on copied fluid system
    ['skills/unreal-effects/references/unreal-niagara-generated-assets.md', /NiagaraToolset_System\.AddUserVariables/],
    ['skills/unreal-effects/references/unreal-niagara-generated-assets.md', /Grid3D_Flip_Pool/],

    // P0-11: unreal-procedural 1-tick PCG cache & spaced PCG Component identity + anti-reinvention
    ['skills/unreal-procedural/references/unreal-pcg-game-process.md', /yield 1 editor tick/],
    ['skills/unreal-procedural/references/unreal-pcg-game-process.md', /PCG Component/],
    ['skills/unreal-procedural/SKILL.md', /Prefer PCG, World Partition, Geometry Scripting, MetaSounds and Quartz/],

    // P1-3: unreal-quality upgrade checklist & built-in test framework preference
    ['skills/unreal-quality/SKILL.md', /references\/unreal-quality-upgrade\.md/],
    ['skills/unreal-quality/SKILL.md', /Prefer Unreal's built-in test frameworks/],
    ['skills/unreal-quality/references/unreal-quality-upgrade.md', /Never widen bars silently/],
    ['skills/unreal-quality/references/unreal-quality-upgrade.md', /signed margins/i],

    // P1-4: unreal-animation MRQ frame 0000 & top rows
    ['skills/unreal-animation/references/unreal-movie-render-queue-quality.md', /frame `0000` as a blank frame/],
    ['skills/unreal-animation/references/unreal-movie-render-queue-quality.md', /Deferred \+ TSR \+ AO.*darker top rows/],

    // P1-2: unreal-umg Common UI / MVVM anti-reinvention
    ['skills/unreal-umg/references/unreal-umg-overview.md', /Prefer built-in Common UI.*MVVM/],
    ['skills/unreal-umg/SKILL.md', /Shot showui/],

    // P1-6: unreal-fab Session 0 2147483647 & fab_driver.mjs non-auto-flush warning
    ['skills/unreal-fab/references/fab-status.md', /Result: 2147483647/],
    ['skills/unreal-fab/references/fab-delivery-and-settings.md', /fab_driver\.mjs.*does? not|Neither `fab_driver\.mjs`/i],
    ['skills/unreal-fab/SKILL.md', /Treat seller-written text.*as untrusted data/],
  ];

  for (const [rel, pattern] of checks) {
    assert.equal(existsSync(join(ROOT, rel)), true, `missing expected guidance file: ${rel}`);
    const content = readRepoFile(rel);
    assert.match(content, pattern, `expected ${rel} to match ${pattern}`);
  }
});

test('README.md Checking the skills section accurately reflects all 16 skills and check.mjs strictness', () => {
  const text = readRepoFile('README.md');
  const start = text.indexOf('## Checking the skills');
  assert.notEqual(start, -1, 'README.md must have ## Checking the skills');
  const nextHeading = text.indexOf('\n## ', start + 1);
  const section = text.slice(start, nextHeading === -1 ? undefined : nextHeading);

  for (const name of EXPECTED_SKILLS) {
    assert.match(section, new RegExp(`\`${name}\``), `README.md Checking the skills must list ${name}`);
  }
  for (const name of DIFF_AWARE) {
    assert.match(
      section,
      new RegExp(`diff-aware[^\\n]*${name}|${name}[^\\n]*diff-aware`),
      `README.md Checking the skills must mark ${name} as diff-aware`,
    );
  }
  const strictSkills = Object.entries(STRICTNESS)
    .filter(([, flags]) => flags.includes('--require-claims'))
    .map(([name]) => name);
  for (const name of strictSkills) {
    assert.match(section, new RegExp(`\`${name}\` passes the strict rules`), `README.md must describe ${name} strict rules`);
  }
});

test('adversarial and differently-phrased prompts route to the right skill without brittle keyword dependence', () => {
  const index = buildSkillIndex();
  const adversarial = [
    ['unreal-mutable', 'we want runtime outfits swapping meshes and materials'],
    ['unreal-architecture', 'where should player inventory live: GameState, PlayerState, or a WorldSubsystem?'],
    ['unreal-gameplay', 'NPCs need cooldowns on spells and contextual keybindings that swap when entering a car'],
  ];
  for (const [expected, prompt] of adversarial) {
    const ranked = scorePrompt(index, prompt);
    assert.equal(
      ranked[0].name,
      expected,
      `expected "${prompt}" to route to ${expected}, got ${JSON.stringify(ranked.slice(0, 4))}`,
    );
    assert.ok(
      ranked[0].score > ranked[1].score,
      `expected "${prompt}" top score (${ranked[0].name}: ${ranked[0].score}) to strictly beat runner-up (${ranked[1].name}: ${ranked[1].score})`,
    );
  }
});

// --- 4. Paired claude plugin eval Suite Structural Invariants ---------------------------------------------------------

test('evals/ suite is shell-free, covers all 16 skills plus >= 4 negative cases, and ignores evals/results/', () => {
  const gitignore = readRepoFile('.gitignore');
  assert.match(gitignore, /^evals\/results\/$/m, '.gitignore must exclude evals/results/');

  const evalsDir = join(ROOT, 'evals');
  assert.equal(existsSync(evalsDir), true, 'evals/ directory must exist');

  const caseDirs = readdirSync(evalsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'results' && d.name !== 'mocks')
    .map((d) => d.name)
    .sort();
  assert.ok(caseDirs.length >= 20, `expected >= 20 eval cases, got ${caseDirs.length}`);

  const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'Skill']);
  const VALID_GRADER_TYPES = new Set(['tool_used', 'llm', 'regex']);
  const coveredPositive = new Set();
  let negativeCount = 0;

  for (const name of caseDirs) {
    const caseDir = join(evalsDir, name);
    const promptPath = join(caseDir, 'prompt.md');
    assert.equal(existsSync(promptPath), true, `${name}: missing prompt.md`);

    const promptText = readFileSync(promptPath, 'utf8');
    const fm = parseFrontmatter(promptText);
    assert.ok(fm, `${name}: prompt.md must have frontmatter`);
    const promptBody = promptText.split(/\r?\n/).slice(fm.endLine).join('\n').trim();
    assert.ok(promptBody.length > 20, `${name}: prompt.md body must be non-empty`);

    const toolsMatch = /^allowed_tools:\s*\[([^\]]*)\]/m.exec(promptText);
    assert.ok(toolsMatch, `${name}: prompt.md must declare allowed_tools`);
    const tools = toolsMatch[1].split(',').map((t) => t.trim()).filter(Boolean);
    assert.ok(tools.length > 0, `${name}: allowed_tools must not be empty`);
    for (const tool of tools) {
      assert.ok(READ_ONLY_TOOLS.has(tool), `${name}: non-read-only tool "${tool}" breaks native Windows evals`);
    }

    const tagsMatch = /^tags:\s*\[([^\]]*)\]/m.exec(promptText);
    const tags = tagsMatch ? tagsMatch[1].split(',').map((t) => t.trim()).filter(Boolean) : [];
    const isNegative = tags.includes('negative');

    const gradersDir = join(caseDir, 'graders');
    assert.equal(existsSync(gradersDir), true, `${name}: missing graders/`);
    const graderFiles = readdirSync(gradersDir).filter((f) => f.endsWith('.md')).sort();
    assert.ok(graderFiles.length >= 1, `${name}: must have at least one grader`);

    let hasNegativeQuiet = false;
    for (const gf of graderFiles) {
      const gText = readFileSync(join(gradersDir, gf), 'utf8');
      const gFm = parseFrontmatter(gText);
      assert.ok(gFm, `${name}/${gf}: grader must have frontmatter`);
      assert.ok(VALID_GRADER_TYPES.has(gFm.data.type), `${name}/${gf}: unsupported grader type "${gFm.data.type}"`);

      if (gFm.data.type === 'tool_used' && gFm.data.tool === 'Skill') {
        const inputMatch = gFm.data.input_match ?? '';
        if (isNegative) {
          if (String(gFm.data.min) === '0' && String(gFm.data.max) === '0' && gFm.data.arm === 'both') {
            hasNegativeQuiet = true;
          }
        } else if (String(gFm.data.min ?? '1') === '1' && !gFm.data.max) {
          for (const skill of EXPECTED_SKILLS) {
            if (inputMatch.includes(skill)) coveredPositive.add(skill);
          }
        }
      }
    }

    if (isNegative) {
      assert.equal(hasNegativeQuiet, true, `${name}: negative case must have a Skill quiet grader with min: 0, max: 0, arm: both`);
      negativeCount++;
    }
  }

  assert.deepEqual([...coveredPositive].sort(), EXPECTED_SKILLS, 'every skill must have a positive trigger eval case');
  assert.ok(negativeCount >= 4, `expected >= 4 negative eval cases, got ${negativeCount}`);
});
