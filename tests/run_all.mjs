import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const suites = [
  'test_v4.mjs',
  'test_v5.mjs',
  'test_v10.mjs',
  'test_v14_p0.mjs',
  'test_v15_updater.mjs',
  'test_v152.mjs',
  'test_v16.mjs',
  'test_v20.mjs',
  'test_v201.mjs',
  'test_v202.mjs',
  'test_v203.mjs',
  'test_v204.mjs',
  'test_v210.mjs',
];

for (const file of suites) {
  console.log(`\n=== Running tests/${file} ===`);
  const res = spawnSync(process.execPath, [path.join(HERE, file)], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (res.status !== 0) {
    console.error(`\nFAILED: tests/${file} (exit ${res.status})`);
    process.exit(res.status || 1);
  }
}

console.log('\nALL_MOJIAN_TEST_SUITES_PASSED');
