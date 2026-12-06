const fs = require('fs');
const { execFileSync } = require('child_process');
const ev = [];
const w = fs.watch('app', (e, f) => ev.push(`dir:${e}:${f}`));
const wf = fs.watch('app/page.js', (e, f) => ev.push(`file:${e}:${f}`));
const st0 = fs.statSync('app/page.js').mtimeMs;
setTimeout(() => {
  execFileSync(process.execPath, ['-e', "require('fs').writeFileSync('app/page.js', 'changed by child')"]);
  setTimeout(() => {
    fs.writeFileSync('app/new.js', 'n');
    fs.renameSync('app/new.js', 'app/renamed.js');
    setTimeout(() => {
      const uniq = [...new Set(ev)].sort();
      console.log(uniq.join('\n'));
      console.log('mtime changed', fs.statSync('app/page.js').mtimeMs > st0);
      w.close(); wf.close();
    }, 300);
  }, 300);
}, 300);
