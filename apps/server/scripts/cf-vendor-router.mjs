// Cloudflare Workers forbid building code from strings (`new Function`, eval). Fastify's
// router, find-my-way, does that in four places as a speed trick. This copies the installed
// find-my-way into .cf-vendor/ and swaps those four spots for plain closures that do the
// same thing; wrangler.jsonc aliases `find-my-way` to the copy. Runs as wrangler's build
// command. It fails loudly if find-my-way changes shape, so an upgrade cannot slip through
// half patched.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const src = path.dirname(require.resolve('find-my-way/package.json'));
const out = path.join(here, '..', '.cf-vendor', 'find-my-way');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'lib'), { recursive: true });
for (const f of ['index.js', 'package.json']) fs.copyFileSync(path.join(src, f), path.join(out, f));
fs.cpSync(path.join(src, 'lib'), path.join(out, 'lib'), { recursive: true });

function patch(file, from, to) {
  const p = path.join(out, 'lib', file);
  const text = fs.readFileSync(p, 'utf8');
  if (text.split(from).length !== 2) throw new Error(`cf-vendor-router: ${file} no longer contains exactly one \`${from.slice(0, 60)}…\`; update this patch for the installed find-my-way`);
  fs.writeFileSync(p, text.replace(from, () => to));
}

// 1. A static node's prefix check.
patch('node.js',
  "this.matchPrefix = new Function('path', 'i', `return ${lines.join(' && ')}`)",
  `const prefix = this.prefix
    this.matchPrefix = (path, i) => {
      for (let k = 1; k < prefix.length; k++) if (path.charCodeAt(i + k) !== prefix.charCodeAt(k)) return false
      return true
    }`);

// 2. Deriving the constraint values (host, version, custom) for a request.
patch('constrainer.js',
  "this.deriveSyncConstraints = new Function('req', 'ctx', lines.join('\\n')).bind(this)",
  `const keys = [...this.strategiesInUse]
    this.deriveSyncConstraints = (req, ctx) => {
      const derived = {}
      for (const key of keys) {
        const strategy = this.strategies[key]
        if (!strategy.isCustom) {
          if (key === 'version') derived.version = req.headers['accept-version']
          else derived.host = req.headers.host || req.headers[':authority']
        } else derived[strategy.name] = strategy.deriveConstraint(req, ctx)
      }
      return derived
    }`);

// 3. Turning the matched parameter values into the params object.
patch('handler-storage.js',
  "return new Function('NullObject', fnBody.join('\\n'))(NullObject)",
  `return function _createParamsObject (paramsArray) {
      const created = new NullObject()
      for (let i = 0; i < params.length; i++) created[params[i]] = paramsArray[i]
      return created
    }`);

// 4. Picking the handler whose constraints match (same bitmask algorithm, interpreted).
patch('handler-storage.js',
  "this._getHandlerMatchingConstraints = new Function('derivedConstraints', lines.join('\\n'))",
  `const all = (1 << this.handlers.length) - 1
    const steps = this.constraints.map((constraint) => ({
      constraint,
      mask: this._constrainedIndexBitmask(constraint),
      must: constrainer.strategies[constraint].mustMatchWhenDerived
    }))
    const mustBeAbsent = Object.keys(constrainer.strategies).filter((c) => constrainer.strategies[c].mustMatchWhenDerived && !this.constraints.includes(c))
    this._getHandlerMatchingConstraints = function (derivedConstraints) {
      let candidates = all
      for (const { constraint, mask, must } of steps) {
        const value = derivedConstraints[constraint]
        if (value === undefined) {
          candidates &= mask
        } else {
          const matches = this.constrainedHandlerStores[constraint].get(value) || 0
          candidates &= must ? matches : (matches | mask)
        }
        if (candidates === 0) return null
      }
      for (const c of mustBeAbsent) if (derivedConstraints[c] !== undefined) return null
      return this.handlers[31 - Math.clz32(candidates)]
    }`);

const left = fs.readdirSync(path.join(out, 'lib'), { recursive: true }).filter((f) => f.endsWith('.js') && /new Function\(/.test(fs.readFileSync(path.join(out, 'lib', f), 'utf8')));
if (left.length) throw new Error(`cf-vendor-router: new Function still present in ${left.join(', ')}`);
console.log('cf-vendor-router: find-my-way', JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version, 'vendored without code generation');
