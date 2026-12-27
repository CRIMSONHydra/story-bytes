/**
 * `pnpm --filter backend accounts:claim-local -- --email <email>`: give the pre-accounts library to
 * an account. See services/claimLocal.
 */

import { parseArgs } from 'util';

import { closePool } from '../db/pool';
import { claimLocalLibrary } from '../services/claimLocal';

const run = async (): Promise<void> => {
  // pnpm passes its `--` separator through.
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== '--'),
    options: { email: { type: 'string' } },
  });
  if (!values.email) throw new Error('Usage: accounts:claim-local -- --email <email>');
  const { stories, users, jobs, usage } = await claimLocalLibrary(values.email.trim());
  console.log(`Moved ${stories} stories, ${users} profiles, ${jobs} jobs and ${usage} usage rows to ${values.email}`);
};

run()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(closePool);
