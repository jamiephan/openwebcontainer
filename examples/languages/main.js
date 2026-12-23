// Other languages next to Node.js: pass their packages to boot(), then spawn their commands.
import { WebContainer } from '@openwebcontainer/nodejs';
import { python } from '@openwebcontainer/python';
import { ruby } from '@openwebcontainer/ruby';
import { php } from '@openwebcontainer/php';
import { java } from '@openwebcontainer/java';

const logEl = document.getElementById('log');
const log = (text, cls = '') => logEl.append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

try {
  // Booting installs the commands but downloads nothing yet.
  const wc = await WebContainer.boot({ languages: [python(), ruby(), php(), java()] });

  await wc.mount({
    'data.json': { file: { contents: '{"numbers": [3, 1, 2]}' } },
    'sort.py': { file: { contents: "import json\nprint('python', sorted(json.load(open('data.json'))['numbers']))\n" } },
    'sort.rb': { file: { contents: "require 'json'\nputs \"ruby #{JSON.parse(File.read('data.json'))['numbers'].sort}\"\n" } },
    'sort.php': { file: { contents: "<?php\n$n = json_decode(file_get_contents('data.json'))->numbers;\nsort($n);\necho 'php ', json_encode($n), PHP_EOL;\n" } },
    'Sort.java': {
      file: {
        contents: `import java.util.Arrays;

public class Sort {
    public static void main(String[] args) {
        int[] n = Arrays.stream(args).mapToInt(Integer::parseInt).toArray();
        Arrays.sort(n);
        System.out.println("java " + Arrays.toString(n));
    }
}
`,
      },
    },
  });

  let ok = true;
  const run = async (command) => {
    log(`$ ${command}\n`, 'step');
    const t0 = performance.now();
    const proc = await wc.spawn('jsh', ['-c', command]);
    let out = '';
    proc.output.pipeTo(new WritableStream({ write: (chunk) => (log(chunk), (out += chunk)) }));
    const code = await proc.exit;
    log(`exit ${code}, ${Math.round(performance.now() - t0)} ms\n\n`, code ? 'err' : 'ok');
    ok &&= code === 0 && /1, ?2, ?3/.test(out);
  };

  await run('python sort.py');
  await run('ruby sort.rb');
  await run('php sort.php');
  await run('java Sort.java 3 1 2');
  // They are ordinary processes, so they work in pipelines with everything else.
  await run(`node -p "'1, 2, 3'" | python -c "print(input() + ' through a pipe')"`);
  document.body.dataset.status = ok ? 'done' : 'error';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
