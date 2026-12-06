import { TestRunner } from 'vitest';
import type { RunnerTask, RunnerTestFile } from 'vitest';

/** Test-plan items that block a release. */
const BLOCKER_IDS = /\[T(?:01|06|07|08|09|13|15)\]/;

type ImportSource = Parameters<TestRunner['importFile']>[1];

/**
 * Decides whether a collected task stays in the run. A task stays when its full name (the suite
 * titles and its own title) names a release blocker; a suite also stays when one of its children
 * does, and loses the children that do not.
 */
function isSelected(task: RunnerTask, titles: readonly string[]): boolean {
  const path = [...titles, task.name];
  if (BLOCKER_IDS.test(path.join(' '))) return true;
  if (task.type !== 'suite') return false;
  const kept = task.tasks.filter((child) => isSelected(child, path));
  task.tasks.splice(0, task.tasks.length, ...kept);
  return kept.length > 0;
}

/**
 * Runs only the release-blocker tests. Tests outside the selection are removed while the file is
 * collected, so the report leaves them out instead of counting them as skipped. A selected test
 * marked skip or todo is kept and is reported as skipped.
 */
export default class BlockersRunner extends TestRunner {
  override async importFile(filepath: string, source: ImportSource): Promise<unknown> {
    const result: unknown = await super.importFile(filepath, source);
    if (source === 'collect') keepOnlyBlockers(TestRunner.getCurrentSuite().file);
    return result;
  }
}

function keepOnlyBlockers(file: RunnerTestFile): void {
  const tasks = file.tasks;
  const push = tasks.push.bind(tasks);
  Object.defineProperty(tasks, 'push', {
    configurable: true,
    enumerable: false,
    writable: true,
    value: (...items: RunnerTask[]) => push(...items.filter((item) => isSelected(item, []))),
  });
}
