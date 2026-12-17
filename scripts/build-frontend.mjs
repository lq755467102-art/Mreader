import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcFrontendDir = path.join(rootDir, 'src', 'frontend');
const outDir = path.join(rootDir, 'dist');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// 1. Bundle frontend with ESM code splitting so heavy optional engines
// (Mermaid diagrams & Mammoth .docx parser) only load when actually needed.
await esbuild.build({
  entryPoints: [path.join(srcFrontendDir, 'app.js')],
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome120', 'safari16'],
  minify: true,
  sourcemap: false,
  outdir: outDir,
  chunkNames: 'chunks/[name]-[hash]',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

// 2. Copy static HTML and CSS
fs.copyFileSync(path.join(srcFrontendDir, 'index.html'), path.join(outDir, 'index.html'));
fs.copyFileSync(path.join(srcFrontendDir, 'styles.css'), path.join(outDir, 'styles.css'));

// 3. Copy KaTeX stylesheet & fonts for offline math rendering
const katexDist = path.join(rootDir, 'node_modules', 'katex', 'dist');
fs.copyFileSync(path.join(katexDist, 'katex.min.css'), path.join(outDir, 'katex.min.css'));
fs.cpSync(path.join(katexDist, 'fonts'), path.join(outDir, 'fonts'), { recursive: true });

// 4. Build scoped highlight.js Light + Dark CSS
const hljsLightPath = path.join(rootDir, 'node_modules', 'highlight.js', 'styles', 'github.min.css');
const hljsDarkPath = path.join(rootDir, 'node_modules', 'highlight.js', 'styles', 'github-dark.min.css');

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function scopeCssSelectors(css, prefix) {
  // highlight.js themes put the base `.hljs { color }` rule immediately after
  // a block comment (`*/.hljs{...}`). The old matcher only saw `{`, `}` or
  // whitespace, so that rule stayed unscoped and the later dark-theme gray
  // (`#c9d1d9`) won in light mode.
  return stripCssComments(css).replace(/(^|[}\s])([^{}@]+)\{/g, (match, lead, selectors) => {
    const trimmed = selectors.trim();
    if (!trimmed || trimmed.startsWith('@')) return match;
    const scoped = trimmed
      .split(',')
      .map((s) => `${prefix} ${s.trim()}`)
      .join(',');
    return `${lead}${scoped}{`;
  });
}

const lightCss = fs.readFileSync(hljsLightPath, 'utf8');
const darkCss = fs.readFileSync(hljsDarkPath, 'utf8');
const combinedHljs = [
  '/* Highlight.js Light & Sepia Theme */',
  scopeCssSelectors(lightCss, ':root:not([data-theme="dark"])'),
  '\n/* Highlight.js Dark Theme */',
  scopeCssSelectors(darkCss, ':root[data-theme="dark"]'),
].join('\n');

fs.writeFileSync(path.join(outDir, 'hljs-themes.css'), combinedHljs, 'utf8');

// 5. Copy bundled sample documents so users can test Markdown / CSV / JSON right away
const samplesSrc = path.join(rootDir, 'samples');
if (fs.existsSync(samplesSrc)) {
  fs.cpSync(samplesSrc, path.join(outDir, 'samples'), { recursive: true });
}

const entries = fs.readdirSync(outDir);
console.log(`Frontend built successfully into dist/ (${entries.length} top-level entries)`);
