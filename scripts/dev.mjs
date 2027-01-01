import { spawn } from 'node:child_process';

const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const services = [
  { name: 'server', color: '\x1b[36m', args: ['run', 'dev', '--workspace=drive-music-player-server'] },
  { name: 'client', color: '\x1b[32m', args: ['run', 'dev', '--workspace=drive-music-player-client'] },
];

const reset = '\x1b[0m';
const children = [];

function prefixStream(stream, label, color, target) {
  let remainder = '';
  stream.on('data', (chunk) => {
    const text = remainder + chunk.toString('utf8');
    const lines = text.split(/\r?\n/);
    remainder = lines.pop() ?? '';
    for (const line of lines) {
      target.write(`${color}[${label}]${reset} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (remainder) target.write(`${color}[${label}]${reset} ${remainder}\n`);
  });
}

for (const svc of services) {
  const child = spawn(npmCmd, svc.args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: isWin,
  });
  children.push(child);
  prefixStream(child.stdout, svc.name, svc.color, process.stdout);
  prefixStream(child.stderr, svc.name, svc.color, process.stderr);

  child.on('exit', (code) => {
    if (code !== null && code !== 0) {
      process.stderr.write(`${svc.color}[${svc.name}]${reset} exited with code ${code}\n`);
    }
  });
}

function shutdown() {
  for (const child of children) {
    if (!child.killed && child.pid) {
      if (isWin) {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    }
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
