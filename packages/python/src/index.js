// @openwebcontainer/python: CPython for OpenWebContainer.
//   const wc = await WebContainer.boot({ languages: [python()] });
// Nothing is downloaded until a container process runs `python` or `pip`.

// Written out one by one, so that bundlers find the files and include them.
const ASSETS = {
  'launcher.js': new URL('./launcher.js', import.meta.url).href,
  'pyodide.asm.js': new URL('./pyodide.asm.js', import.meta.url).href,
  'pyodide.asm.wasm': new URL('./pyodide.asm.wasm', import.meta.url).href,
  'stdlib.zip': new URL('./stdlib.zip', import.meta.url).href,
  'pip.zip': new URL('./pip.zip', import.meta.url).href,
  'packages.json': new URL('./packages.json', import.meta.url).href,
};

export function python({ baseUrl, assets, indexUrl, packagesUrl } = {}) {
  const urls = { ...ASSETS };
  if (baseUrl) for (const name of Object.keys(urls)) urls[name] = new URL(name, new URL(baseUrl.replace(/\/?$/, '/'), globalThis.location?.href)).href;
  const env = {};
  if (indexUrl) env.PIP_INDEX_URL = indexUrl;
  if (packagesUrl) env.PYODIDE_PACKAGES_URL = packagesUrl;
  return {
    name: 'python',
    commands: { python: 'launcher.js', python3: 'launcher.js', pip: 'launcher.js', pip3: 'launcher.js' },
    assets: { ...urls, ...assets },
    env,
  };
}

export default python;
