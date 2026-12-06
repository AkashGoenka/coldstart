// Refuses a publish that would ship without the find ranker. find ranks only in Rust (crates/find) and has no
// TypeScript fallback, so a package missing a platform's binary breaks `find` on that platform. Runs as
// prepublishOnly, so it guards a manual `npm publish` from a laptop as well as the release workflow.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// One per target in crates/find/package.json, named the way `napi build --platform` names them.
const EXPECTED = [
  'darwin-arm64', 'darwin-x64',
  'linux-x64-gnu', 'linux-arm64-gnu', 'linux-x64-musl', 'linux-arm64-musl',
  'win32-x64-msvc', 'win32-arm64-msvc',
].map((p) => `coldstart-find.${p}.node`);

const targets = JSON.parse(fs.readFileSync(path.join(root, 'crates/find/package.json'), 'utf8')).napi.targets;
if (targets.length !== EXPECTED.length) {
  console.error(`check-native-binaries: crates/find lists ${targets.length} targets but this script expects ${EXPECTED.length}; update EXPECTED`);
  process.exit(1);
}
const missing = EXPECTED.filter((f) => !fs.existsSync(path.join(root, 'native', f)));
if (missing.length) {
  console.error(`check-native-binaries: native/ is missing ${missing.join(', ')}. Publish from the release workflow, which builds all ${EXPECTED.length}.`);
  process.exit(1);
}
console.log(`check-native-binaries: all ${EXPECTED.length} find ranker binaries present`);
