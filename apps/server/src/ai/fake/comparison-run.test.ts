import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import list from '../../../../../fixtures/utterances.json' with { type: 'json' };

/*
 * The comparison script as a person starts it. A run against a live model costs money, so what it
 * says about a wrong answer, an outage and a refused request is checked here, with a network that is
 * replaced inside the script's own process: every request gets one made-up reply, and none leaves.
 */

const SCRIPT = fileURLToPath(new URL('../../../../../scripts/model-compare.mjs', import.meta.url));
const KEY = ['k', 'e', 'y'].join('').repeat(14);
const LIVE = ['--provider', 'anthropic', '--models', 'test-model'];
const PAID = [...LIVE, '--confirm-spend'];

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the script. `reply` is what the replaced network gives; without one, any request fails. */
function run(
  args: readonly string[],
  { key, reply }: { key?: string; reply?: { status: number; body: unknown } } = {},
): Promise<Run> {
  const answer =
    reply === undefined
      ? `throw new Error('no request may be sent')`
      : `return new Response(${JSON.stringify(JSON.stringify(reply.body))}, { status: ${String(reply.status)}, headers: { 'content-type': 'application/json' } })`;
  const network = `globalThis.fetch = async () => { ${answer}; };`;
  const preload = `data:text/javascript,${encodeURIComponent(network)}`;
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--import', preload, SCRIPT, ...args],
      { env: key === undefined ? {} : { AI_API_KEY: key }, maxBuffer: 1 << 24 },
      (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr });
        else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr });
        else reject(new Error(`The comparison could not run: ${error.message}`));
      },
    );
  });
}

const folders: string[] = [];
/** A list with only the entries of these ids. */
async function shortList(...ids: readonly string[]): Promise<string> {
  return listOf(ids.map((id) => list.utterances.find((entry) => entry.id === id)));
}
/** A list with these entries, sound or not. */
async function listOf(utterances: readonly unknown[]): Promise<string> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'sentences-'));
  folders.push(folder);
  const file = path.join(folder, 'list.json');
  await fs.writeFile(file, JSON.stringify({ version: 1, utterances }));
  return file;
}
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.rm(folder, { recursive: true });
});

/** A reply of the provider that holds this form, or the start of one. */
const replied = (text: string, stopReason = 'end_turn', tokens = 40) => ({
  status: 200,
  body: {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: stopReason,
    usage: { input_tokens: 10, output_tokens: tokens },
  },
});
const failed = (status: number, type: string) => ({
  status,
  body: { type: 'error', error: { type, message: 'words of the provider' } },
});

describe('the comparison of models', () => {
  it('[F02] with the scripted model, judges every sentence and checks itself', async () => {
    const { code, stdout } = await run(['--provider', 'fake', '--json']);
    const report = JSON.parse(stdout) as {
      models: { entries: number; correct: number }[];
      checks: { passed: number; of: number }[];
      refused: unknown;
    };
    const entries = list.utterances.length;
    expect(code).toBe(0);
    expect(report.models).toMatchObject([{ entries, correct: entries }]);
    expect(report.checks).toHaveLength(4);
    for (const { passed, of } of report.checks) {
      expect(of).toBeGreaterThan(0);
      expect(passed).toBe(of);
    }
    expect(report.refused).toBeNull();
  });

  it('[F08] shows a refused request on demand, with an exit code of its own', async () => {
    const { code, stdout, stderr } = await run(['--provider', 'fake', '--show-refusal']);
    expect(code).toBe(3);
    expect(stdout).toContain('This is a rehearsal');
    expect(stderr).toContain('THE PROVIDER REFUSED THE REQUEST ITSELF');
    expect(stderr).toContain('Status: 400. Error type: invalid_request_error.');
    expect(stderr).toContain('every question of every call with this model would fail like this');
    expect(stderr).toContain('No answer of this model was judged.');
    expect(stderr).toContain(`request 1 of ${String(list.utterances.length)} was the last one`);
  });

  it('[F08] stops a paid run at the first refused request, and prints neither its words nor the key', async () => {
    const reply = failed(400, 'invalid_request_error');
    const { code, stdout, stderr } = await run(PAID, { key: KEY, reply });
    expect(code).toBe(3);
    expect(stderr).toContain('THE PROVIDER REFUSED THE REQUEST ITSELF');
    expect(stderr).toContain('request 1 of');
    expect(stdout).not.toContain('Accuracy');
    expect(stdout + stderr).not.toContain('words of the provider');
    expect(stdout + stderr).not.toContain(KEY);
  });

  it('[F08] tells an outage apart from a refused request and from a wrong answer', async () => {
    const reply = failed(529, 'overloaded_error');
    const file = await shortList('total-simple', 'help-plain');
    const { code, stdout, stderr } = await run([...PAID, '--utterances', file], {
      key: KEY,
      reply,
    });
    expect(code).toBe(0);
    expect(stdout).toContain('Wrong answers: 0  No answer: 2');
    expect(stdout).toContain('total-simple: provider not reached or in error (status 529)');
    expect(stdout).toContain('No request was answered');
    expect(stdout + stderr).not.toContain('REFUSED');
  });

  it('[F02] shows a wrong answer beside the expected one, by SKU, and the longest reply', async () => {
    const form = {
      intent: {
        kind: 'asks',
        questions: [{ ask: 'linePrice', of: 'named', items: ['r1', 's1'], number: 0 }],
        requests: [{ do: 'remove', topic: 'none', items: ['r2'], number: 0 }],
      },
    };
    const file = await shortList('both-remove-tea-and-total', 'store-item-price');
    const { code, stdout } = await run([...PAID, '--utterances', file], {
      key: KEY,
      reply: replied(JSON.stringify(form), 'end_turn', 77),
    });
    expect(code).toBe(0);
    expect(stdout).toContain('Right: 0  Accuracy: 0.0%');
    expect(stdout).toContain('expected several: total(all) + removeDraft(TEA)');
    expect(stdout).toContain(
      'expected questions: unitPrice(COF-F), or questions: linePrice(COF-F)',
    );
    expect(stdout).toContain('came     several: linePrice(COF-I COF-F) + removeDraft(RIC)');
    expect(stdout).toContain('Output tokens: at most 77 in one reply');
  });

  it('[F04] names an addition and a topic in the report, with the item, the number and the topic', async () => {
    const wanted = (action: string, topic: string, items: readonly string[], number: number) => ({
      do: action,
      topic,
      items,
      number,
    });
    const form = {
      intent: {
        kind: 'asks',
        questions: [],
        requests: [
          wanted('add', 'none', ['s1'], 3),
          wanted('callCashier', 'itemReplacement', ['r1'], 0),
          wanted('callCashier', 'bag', [], 0),
        ],
      },
    };
    const file = await shortList('add-filter-coffee-two', 'topic-replacement-torn-tea');
    const { code, stdout } = await run([...PAID, '--utterances', file], {
      key: KEY,
      reply: replied(JSON.stringify(form)),
    });
    expect(code).toBe(0);
    expect(stdout).toContain('expected addDraft(COF-F, 2)');
    expect(stdout).toContain('expected topicDraft(itemReplacement, TEA)');
    expect(stdout).toContain(
      'came     several: addDraft(COF-F, 3) + topicDraft(itemReplacement, COF-I) + topicDraft(bag)',
    );
    expect(stdout).toMatch(
      /Right by kind of request:\n {4}add: 0 of 1 .*\n {4}callCashier: 0 of 1 /,
    );
    expect(stdout).toMatch(/Right by topic for the cashier:\n {4}itemReplacement: 0 of 1 /);
  });

  it('[F02] takes an accepted alternative of the live path for a right answer', async () => {
    const form = {
      intent: {
        kind: 'asks',
        questions: [{ ask: 'linePrice', of: 'named', items: ['s1'], number: 0 }],
        requests: [],
      },
    };
    const file = await shortList('store-item-price');
    const { stdout } = await run([...PAID, '--utterances', file], {
      key: KEY,
      reply: replied(JSON.stringify(form)),
    });
    expect(stdout).toContain('Right: 1  Accuracy: 100.0%');
  });

  it('[F08] tells a reply cut off at the token limit from an invalid one', async () => {
    const file = await shortList('total-simple');
    const args = [...PAID, '--utterances', file];
    const cut = await run(args, { key: KEY, reply: replied('{"intent":', 'max_tokens') });
    expect(cut.stdout).toContain('total-simple: cut off at the token limit');
    const invalid = await run(args, { key: KEY, reply: replied('{"intent":') });
    expect(invalid.stdout).toContain('total-simple: invalid reply');
  });

  it('[F08] sends nothing without a key, or without the word that allows the cost', async () => {
    const noKey = await run(PAID);
    expect(noKey.code).toBe(2);
    expect(noKey.stderr).toContain('Nothing was sent');
    const noWord = await run(LIVE, { key: KEY });
    expect(noWord.code).toBe(2);
    expect(noWord.stderr).toContain('--confirm-spend');
  });

  it('[F02] refuses a list with a damaged entry, and names the entry', async () => {
    const file = await shortList('sum-rice-and-tea');
    const damaged = (await fs.readFile(file, 'utf8')).replace('"RIC","TEA"]', '"RIC","MLK"]');
    await fs.writeFile(file, damaged);
    const { code, stderr } = await run(['--provider', 'fake', '--utterances', file]);
    expect(code).toBe(1);
    expect(stderr).toContain('sum-rice-and-tea: expected names the unknown sku "MLK"');
  });

  describe('the items that a pending question of an entry offered', () => {
    /** An answer to "Which ... do you mean?", with the tea and the rice on the bill. */
    const answering = (offered: readonly string[], ref: string) => ({
      id: 'answer-to-which',
      category: 'follow-up',
      utterance: 'The second one.',
      candidates: ['TEA', 'RIC'],
      pendingClarification: { kind: 'whichItem', candidates: offered },
      expected: { kind: 'addDraft', ref, quantity: 1 },
    });

    it.each([
      ['both on the bill', ['RIC', 'TEA'], 'TEA'],
      ['both of the store alone', ['COF-I', 'COF-F'], 'COF-F'],
      ['one on the bill and one of the store', ['TEA', 'COF-F'], 'COF-F'],
    ])('[F04] may be %s', async (_where, offered, ref) => {
      const file = await listOf([answering(offered, ref)]);
      const { code, stdout, stderr } = await run([
        ...['--provider', 'fake', '--json'],
        ...['--utterances', file],
      ]);
      expect(stderr).not.toContain('pendingClarification');
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ models: [{ entries: 1, correct: 1 }] });
    });

    it.each([
      ['an item that the catalog does not have', ['COF-F', 'MLK']],
      ['no item at all', []],
    ])(
      '[F04] may not be %s: the list is refused, and the entry is named',
      async (_what, offered) => {
        const file = await listOf([answering(offered, 'COF-F')]);
        const { code, stdout, stderr } = await run(['--provider', 'fake', '--utterances', file]);
        expect(code).toBe(1);
        expect(stderr).toContain('answer-to-which: pendingClarification');
        expect(stdout).not.toContain('Accuracy');
      },
    );
  });

  it('[F08] names every exit code in its help', async () => {
    const { code, stdout } = await run(['--help']);
    expect(code).toBe(0);
    for (const line of [
      /^ {2}0 {2}/m,
      /^ {2}1 {2}/m,
      /^ {2}2 {2}/m,
      /^ {2}3 {2}The provider refused/m,
    ]) {
      expect(stdout).toMatch(line);
    }
    expect(stdout).toContain('--show-refusal');
  });
});
