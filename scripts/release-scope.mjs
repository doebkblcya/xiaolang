import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// Run after build. Unknown bases, deletions, build inputs and shared modules require a host image.
function pluginOnly(base) {
  if (!/^[a-f0-9]{40}$/.test(base)) return false;
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  if (git('rev-parse', 'HEAD^').trim() !== base || !existsSync('dist/host/src/main.js')) return false;
  const paths = git('diff', '--no-renames', '--name-only', '-z', base, 'HEAD').split('\0').filter(Boolean);
  return paths.length > 0 && paths.every(path => {
    if (/^(examples\/plugins|test|Docs)\//.test(path)) return true;
    return /^src\/.*\.ts$/.test(path) && existsSync(path)
      && !existsSync('dist/host/' + path.replace(/\.ts$/, '.js'));
  });
}
console.log(pluginOnly(process.argv[2]) ? 'plugins' : 'full');
