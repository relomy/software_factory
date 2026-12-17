// The fixture's origin is a local bare repository. This `git` stand-in sends the GitHub URL (and a fetch of `origin`)
// there.
export const gitStandIn = (remote: string) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'fetch' && args.includes('origin'))
  args[args.indexOf('origin')] = ${JSON.stringify(remote)};
if (['push', 'ls-remote'].includes(args[0]) && args.includes('https://github.com/o/r.git'))
  args[args.indexOf('https://github.com/o/r.git')] = ${JSON.stringify(remote)};
const result = spawnSync('/usr/bin/git', args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`;
