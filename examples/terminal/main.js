// An interactive shell: spawn `jsh` with `terminal: { cols, rows }` to get a pseudo terminal
// (line editing, colors, raw mode for the Node REPL, ^C/^Z job control), then wire it to xterm.js.
import { WebContainer } from '@openwebcontainer/nodejs';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

const term = new Terminal({ cursorBlink: true, fontSize: 13, theme: { background: '#0b0e12' } });
const fit = new FitAddon();
term.loadAddon(fit);
term.open(document.getElementById('term'));
fit.fit();

try {
  const wc = await WebContainer.boot();
  await wc.mount({ 'README.md': { file: { contents: '# Hello\n\nThis file was mounted by examples/terminal/main.js.\n' } } });

  const shell = await wc.spawn('jsh', { terminal: { cols: term.cols, rows: term.rows } });
  // terminal output → xterm
  shell.output.pipeTo(new WritableStream({ write: (data) => term.write(data) }));
  // keystrokes → the shell's stdin (the pty handles echo, line editing and signals)
  const input = shell.input.getWriter();
  term.onData((data) => input.write(data));
  // keep the pty size in sync so full-screen output and line wrapping are right
  new ResizeObserver(() => {
    fit.fit();
    shell.resize({ cols: term.cols, rows: term.rows });
  }).observe(document.getElementById('term'));

  shell.exit.then((code) => term.writeln(`\r\n[jsh exited with ${code} — reload to start a new one]`));
  term.focus();
  window.shell = input; // for tests and devtools: shell.write('ls\r')
  document.body.dataset.status = 'done';
} catch (e) {
  term.writeln(`\x1b[31m${e.message}\x1b[0m`);
  document.body.dataset.status = 'error';
}
