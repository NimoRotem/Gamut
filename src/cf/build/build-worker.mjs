// Emits the Worker's server code for wrangler to bundle, with every import loaded at first use,
// so a new isolate evaluates only the modules its first request reaches. esbuild strips the types,
// then Babel's CommonJS transform with `lazy` defers each import until its first read. The entry
// stays ESM so wrangler sees the Durable Object classes it exports.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants as zlib } from 'node:zlib'
import { buildSync, transformSync as stripTypes } from 'esbuild'
import { template, transformSync, types } from '@babel/core'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const out = path.join(root, 'dist/cf-worker')
const sources = ['src/api', 'src/cf', 'src/shared', 'src/web', 'src/main', 'agent-container/src']
const entry = path.join(root, 'src/cf/index.ts')
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
// A Worker cannot `require('cloudflare:workers')`, so the CommonJS files import it through this ESM file.
const workersModule = path.join(out, 'cloudflare-workers.mjs')
// Data modules by the name of the exported literal that is most of their bytes. Every byte of the script
// is loaded when an isolate starts, so each literal goes in compressed, and its module inflates it when it
// first loads.
const packedLiterals = { 'src/shared/lib/proxy/scope-maps.ts': 'SCOPE_MAPS', 'src/shared/lib/proxy/scope-metadata.ts': 'SCOPE_METADATA' }
const inflate = template.expression(`JSON.parse(require('node:zlib').brotliDecompressSync(Buffer.from(%%data%%, 'base64')).toString())`)

const throughWorkersModule = (dir) => () => ({
  visitor: {
    'ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration'({ node }) {
      if (node.source?.value === 'cloudflare:workers') node.source.value = path.relative(dir, workersModule)
    },
  },
})

/** Puts the compressed literal in place of the top-level literal `name` (esbuild moves its `export` to the end). */
const withPackedLiteral = ({ name, data }) => () => {
  let packed = false
  return {
    visitor: {
      VariableDeclarator(declarator) {
        if (packed || !declarator.get('id').isIdentifier({ name }) || !declarator.parentPath.parentPath.isProgram()) return
        declarator.get('init').replaceWith(inflate({ data: types.stringLiteral(data) }))
        packed = true
      },
      Program: { exit: () => assert.ok(packed, `no top-level literal ${name} to pack`) },
    },
  }
}

/** A module's export as the module computes it: the module bundled on its own and loaded here. */
async function exportOf(file, name) {
  const { outputFiles } = buildSync({ entryPoints: [path.join(root, file)], bundle: true, format: 'esm', platform: 'neutral', write: false, logLevel: 'error' })
  const module = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)
  assert.ok(name in module, `${file} exports no ${name}`)
  return module[name]
}

/** A literal as Brotli-compressed JSON, in base64. Plain data only, so that the JSON is the literal. */
function pack(value) {
  const json = JSON.stringify(value)
  assert.deepEqual(JSON.parse(json), value)
  return brotliCompressSync(json, { params: { [zlib.BROTLI_PARAM_QUALITY]: zlib.BROTLI_MAX_QUALITY } }).toString('base64')
}

function emit(from) {
  const to = path.join(out, path.relative(root, from))
  fs.mkdirSync(path.dirname(to), { recursive: true })
  if (from === entry || !/\.tsx?$/.test(from)) return fs.copyFileSync(from, to)
  const esm = stripTypes(fs.readFileSync(from, 'utf8'), {
    loader: from.endsWith('x') ? 'tsx' : 'ts', format: 'esm', jsx: 'automatic', target: 'es2022', sourcefile: from,
    define: { __APP_VERSION__: JSON.stringify(version) },
  }).code
  // `import.meta` exists only in ESM, so such a file stays ESM and its own imports load eagerly.
  if (esm.includes('import.meta')) return fs.writeFileSync(to.replace(/\.tsx?$/, '.js'), esm)
  const packing = packed.has(from) ? [withPackedLiteral(packed.get(from))] : []
  const { code } = transformSync(esm, {
    babelrc: false, configFile: false, cwd: root, filename: from, sourceType: 'module',
    plugins: [throughWorkersModule(path.dirname(to)), ...packing, ['@babel/plugin-transform-modules-commonjs', { lazy: () => true, importInterop: 'babel' }]],
  })
  fs.writeFileSync(to.replace(/\.tsx?$/, '.js'), code)
}

// Wrangler resolves packages by their browser entries. The S3 client's browser build cannot run on a Worker
// (its XML parser needs DOMParser, and it cannot read a Node response body), and its Node build breaks once
// its own packages resolve to their browser entries. So its Node build is bundled here as one module, and
// wrangler.jsonc puts that module in the package's place.
function bundleNodeBuild(name, outfile) {
  const names = Object.keys(createRequire(entry)(name)).filter(key => key !== 'default' && key !== '__esModule')
  const options = {
    stdin: { contents: `export { ${names.join(', ')} } from '${name}'`, resolveDir: root },
    bundle: true, format: 'esm', platform: 'node', target: 'es2022', logLevel: 'warning', write: false,
  }
  // The bundle loads Node's own modules with `require`, which a Worker has only for files it bundled as
  // CommonJS. They are imported up front instead, and this `require` hands them out.
  const required = [...new Set([...buildSync(options).outputFiles[0].text.matchAll(/__require\("([^"]+)"\)/g)].map(match => match[1]))]
  const banner = [
    ...required.map((id, i) => `import * as node${i} from '${id.startsWith('node:') ? id : `node:${id}`}'`),
    `const nodeModules = { ${required.map((id, i) => `'${id}': node${i}.default ?? node${i}`).join(', ')} }`,
    "const require = id => { if (id in nodeModules) return nodeModules[id]; throw new Error(`No Node module ${id} in this bundle`) }",
  ].join('\n')
  buildSync({ ...options, write: true, outfile, banner: { js: banner } })
}

function walk(dir) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const from = path.join(dir, item.name)
    if (item.isDirectory()) { if (item.name !== 'node_modules') walk(from); continue }
    if (!/\.(test|spec)\.tsx?$|\.d\.ts$/.test(item.name)) emit(from)
  }
}

const packed = new Map()
for (const [file, name] of Object.entries(packedLiterals)) packed.set(path.join(root, file), { name, data: pack(await exportOf(file, name)) })
fs.rmSync(out, { recursive: true, force: true })
for (const dir of sources) walk(path.join(root, dir))
fs.writeFileSync(workersModule, "export * from 'cloudflare:workers'\n")
bundleNodeBuild('@aws-sdk/client-s3', path.join(out, 'vendor/aws-sdk-client-s3.mjs'))
// Cloudflare serves the hashed bundles and the icons itself, without the Worker (`run_worker_first`
// in wrangler.jsonc), so how long a browser keeps them is set here, by the rule of index.ts.
const assets = path.join(root, 'dist/renderer')
if (fs.existsSync(assets)) {
  const hour = 'public, max-age=3600, must-revalidate'
  const rules = { '/assets/*': 'public, max-age=31536000, immutable', '/model-icons/*': hour, '/provider-icons/*': hour, '/service-icons/*': hour }
  fs.writeFileSync(path.join(assets, '_headers'), Object.entries(rules).map(([files, kept]) => `${files}\n  Cache-Control: ${kept}\n`).join(''))
  // The dashboards' Anthropic SDK, which index.ts serves from here: it stays out of the script (build/shims/llm-sdk-bundle.ts).
  fs.mkdirSync(path.join(assets, 'llm'), { recursive: true })
  fs.writeFileSync(path.join(assets, 'llm/anthropic-sdk.js'), await exportOf('src/api/llm-sdk-bundle.ts', 'ANTHROPIC_SDK_BUNDLE'))
}
// The same `@/` and `@shared/` paths, now resolved inside the output.
fs.copyFileSync(path.join(root, 'tsconfig.json'), path.join(out, 'tsconfig.json'))
