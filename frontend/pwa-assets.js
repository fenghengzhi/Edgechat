import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('base64url');

// Build from the actual output, including lazy Vue chunks. No runtime HTML,
// random gateway paths, source maps or user-provided URLs enter the manifest.
export async function appAssets(dir) {
  const html = await readFile(join(dir, 'index.html'), 'utf8');
  if (/app-(?:session|path)/i.test(html) || !html.includes('</head>')) {
    throw new Error('Expected an unsigned, static app shell');
  }
  const shell = html.replace('</head>', '<meta name="edgechat-offline" content="1"></head>');
  const paths = (await readdir(dir, { recursive: true })).map(path => path.replaceAll('\\', '/'))
    .filter(path => /^(?:assets\/[\w.-]+\.(?:js|css|woff2?|svg|png|webp)|vendor\/vditor\/dist\/(?:js|css)\/[\w./-]+\.(?:js|css)|icon-(?:192|512)\.png|(?:logo|github)\.svg|manifest\.json|attachment-(?:crypto|download)\.js)$/.test(path))
    .sort();
  const files = Object.fromEntries(await Promise.all(paths.map(async path => [`/${path}`, digest(await readFile(join(dir, path)))])));
  if (!files['/manifest.json'] || !Object.keys(files).some(path => path.startsWith('/assets/index-'))) {
    throw new Error('Incomplete PWA build');
  }
  return { revision: digest(JSON.stringify({ files, shell })), files, shell };
}

// Embedding each revision in sw.js triggers a normal browser update without
// coordinating a separate version file with the deployment workflow.
export function pwaAssets() {
  let enabled = false;
  return {
    name: 'edgechat-pwa-assets',
    apply: 'build',
    configResolved(config) {
      enabled = basename(config.configFile || '') === 'vite.config.js';
    },
    async writeBundle({ dir }) {
      if (!enabled) return;
      const path = join(dir, 'sw.js');
      const source = await readFile(path, 'utf8');
      const marker = 'const staticBuild = null;';
      if (!source.includes(marker)) throw new Error('Missing PWA asset manifest marker');
      const build = await appAssets(dir);
      await writeFile(path, source.replace(marker, () => `const staticBuild = ${JSON.stringify(build)};`));
    },
  };
}
