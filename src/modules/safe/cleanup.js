// Housekeeping: drop empty statements and side-effect-free expression statements,
// flatten nested blocks, and remove declarations nothing reads any more.
//
// "Side-effect free" here is the usual deobfuscator assumption for code being deleted: reading a
// variable or a property, arithmetic and comparisons, literals, and a few known-pure builtins
// (`new Date().getTime()`, `Math.*`, string methods) do not change program state. Property
// getters and valueOf/toString overrides are assumed absent.
import { inStatementList } from '../../ast.js';
import { isPureNode, propName, NOT } from '../../values.js';
import { isInside } from '../../utils.js';
import { isBuiltinValueSafe } from '../../builtins.js';

const PURE_METHODS = new Set(['getTime', 'valueOf', 'toString', 'charAt', 'charCodeAt', 'codePointAt', 'indexOf',
  'lastIndexOf', 'slice', 'substr', 'substring', 'toLowerCase', 'toUpperCase', 'trim', 'concat', 'includes',
  'startsWith', 'endsWith', 'split', 'join', 'padStart', 'padEnd', 'toFixed', 'getFullYear', 'getMonth', 'getDate',
  'getDay', 'getHours', 'getMinutes', 'getSeconds', 'getMilliseconds', 'getTimezoneOffset']);
const PURE_GLOBAL_CALLS = { Date: new Set(['now']), Math: null, String: new Set(['fromCharCode', 'fromCodePoint']),
  Number: new Set(['isNaN', 'isFinite', 'isInteger', 'parseInt', 'parseFloat']) };

const isGlobal = (n, name) => n.type === 'Identifier' && !n.variable && !n.isDecl && (!name || n.name === name);

/** Evaluating `node` changes nothing observable (see the assumption above). `hook(n)` may decide
 *  a node first: true/false, or undefined to fall through to the rules below. */
export function sideEffectFree(node, hook) {
  if (!node) return true;
  if (hook) {
    const h = hook(node);
    if (h !== undefined) return h;
  }
  const sef = (n) => sideEffectFree(n, hook);
  switch (node.type) {
    case 'Literal':
    case 'Identifier':
    case 'ThisExpression':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return true;
    case 'TemplateLiteral':
      return node.expressions.every(sef);
    case 'UnaryExpression':
      return node.operator !== 'delete' && sef(node.argument);
    case 'BinaryExpression':
    case 'LogicalExpression':
      return node.left.type !== 'PrivateIdentifier' && sef(node.left) && sef(node.right);
    case 'ConditionalExpression':
      return sef(node.test) && sef(node.consequent) && sef(node.alternate);
    case 'SequenceExpression':
      return node.expressions.every(sef);
    case 'MemberExpression':
      return sef(node.object) && (!node.computed || sef(node.property));
    case 'ArrayExpression':
      return node.elements.every((e) => !e || (e.type !== 'SpreadElement' && sef(e)));
    case 'ObjectExpression':
      return node.properties.every((p) => p.type === 'Property' && (!p.computed || sef(p.key)) && sef(p.value));
    case 'NewExpression':
      return isGlobal(node.callee, 'Date') && node.arguments.every(sef);
    case 'CallExpression': {
      const c = node.callee;
      if (!node.arguments.every((a) => a.type !== 'SpreadElement' && sef(a))) return false;
      if (c.type !== 'MemberExpression') return false;
      const name = propName(c);
      if (name === NOT) return false;
      if (isGlobal(c.object) && Object.prototype.hasOwnProperty.call(PURE_GLOBAL_CALLS, c.object.name)) {
        const allowed = PURE_GLOBAL_CALLS[c.object.name];
        return !allowed || allowed.has(name);
      }
      return PURE_METHODS.has(name) && sef(c.object);
    }
    default:
      return false;
  }
}

function hasLexical(block) {
  return block.body.some((s) => (s.type === 'VariableDeclaration' && s.kind !== 'var') ||
    s.type === 'ClassDeclaration' || s.type === 'FunctionDeclaration');
}

/**
 * Statement that only writes to the binding `id` refers to (or to a property of it):
 *   x = <pure>;   x += <pure>;   x[k] = <pure>;   x.k = <pure>;   x++;   x.k++;   x[k]--;
 *   x.push(<pure>);   x.reverse();   ...   (only when x always holds a fresh literal)
 */
// in-place array methods whose only effect is on the array itself (given plain-data arguments)
const DEAD_MUTATORS = new Set(['push', 'unshift', 'pop', 'shift', 'reverse', 'sort', 'splice', 'fill', 'copyWithin']);
const isFn = (n) => /^(FunctionExpression|ArrowFunctionExpression)$/.test(n.type);

function deadWrite(id, pure, fresh = false) {
  let target = id;
  const p = id.parent;
  // arr.push(x); arr.reverse(); ... on an array nothing else reads (no comparators / callbacks)
  if (fresh && p.type === 'MemberExpression' && p.object === id && p.parent.type === 'CallExpression' && p.parent.callee === p &&
      DEAD_MUTATORS.has(propName(p)) && p.parent.arguments.every((a) => a.type !== 'SpreadElement' && !isFn(a) && pure(a))) {
    const stmt = p.parent.parent;
    return stmt.type === 'ExpressionStatement' && stmt.expression === p.parent && inStatementList(stmt) ? stmt : null;
  }
  // x.k = ... only mutates x's own object if x always holds a fresh literal (no aliasing)
  if (p.type === 'MemberExpression' && p.object === id) {
    if (!fresh || (p.computed && !pure(p.property))) return null;
    target = p;
  }
  const w = target.parent;
  if (!w) return null;
  if (w.type === 'AssignmentExpression') {
    if (w.left !== target || !pure(w.right)) return null;
  } else if (w.type !== 'UpdateExpression' || w.argument !== target) {
    return null;
  }
  const stmt = w.parent;
  return stmt.type === 'ExpressionStatement' && stmt.expression === w && inStatementList(stmt) ? stmt : null;
}

/**
 * Function-level bindings a direct `eval(...)` in that function (or a nested one) could read by
 * name. eslint-scope marks every scope enclosing a direct eval as dynamic. The global scope is
 * always dynamic and is handled by the usual deobfuscator assumption instead: evaluated code is
 * resolved and shown inline before its references matter.
 */
export function evalCanSee(scope) {
  return scope.type !== 'global' && scope.dynamic;
}

/** Can a script reach global-object properties by computed name, through an alias of the global, or from setTimeout('…') code? */
export function globalsReachable(tree) {
  if (tree.sourceType !== 'script') return true;
  const dead = deadFunctions(tree);
  if (tree.scopeManager.scopes.some((s) => s.type === 'with' && !insideAny(s.block, dead))) return true;
  return stringCodeSink(tree, dead) || globalObjectEscapes(tree, dead);
}

const GLOBAL_ALIASES = new Set(['window', 'self', 'globalThis', 'top', 'parent', 'frames']);

/** The function whose `this` a ThisExpression denotes (arrows see through), or null at top level. */
function thisOwner(tree, n) {
  for (let s = tree.scopeAt(n); s; s = s.upper) {
    if (s.type === 'function' && s.block.type !== 'ArrowFunctionExpression') return s.block;
    if (s.type === 'global' || s.type === 'module') return null;
  }
  return null;
}

/**
 * Does the global object flow anywhere other than a static `g.name` read? `this`/`window` at top
 * level are followed through the usual module wrappers, so `(function () { ... }).call(this)` and
 * `var root = this;` only count when that inner `this` / alias is itself used by computed name or
 * passed on.
 */
function globalObjectEscapes(tree, dead = new Set()) {
  const thisByOwner = new Map();
  const roots = [];
  for (const n of tree.nodes) {
    if ((n.type === 'ThisExpression' || n.type === 'Identifier') && insideAny(n, dead)) continue;
    if (n.type === 'ThisExpression') {
      const o = thisOwner(tree, n);
      if (!o) roots.push(n);
      else {
        let l = thisByOwner.get(o);
        if (!l) thisByOwner.set(o, (l = []));
        l.push(n);
      }
    } else if (n.type === 'Identifier' && GLOBAL_ALIASES.has(n.name) && n.reference && !n.reference.resolved) {
      roots.push(n);
    }
  }
  const seen = new Set();
  const escapes = (n, depth) => {
    if (depth > 32) return true;
    const m = n.parent;
    if (m.type === 'MemberExpression' && m.object === n) return propName(m) === NOT; // this.x ok, this[k] not
    if (m.type === 'MemberExpression') return true; // x[this]
    // (function () { ... }).call(g, ...) / .apply(g, ...): follow the callee's own `this`
    if (m.type === 'CallExpression' && m.arguments[0] === n && m.callee.type === 'MemberExpression' &&
        !m.callee.computed && ['call', 'apply'].includes(m.callee.property.name) &&
        m.callee.object.type === 'FunctionExpression') {
      const fn = m.callee.object;
      if (seen.has(fn)) return false;
      seen.add(fn);
      return (thisByOwner.get(fn) || []).some((t) => escapes(t, depth + 1));
    }
    // var root = this;  (never reassigned): follow every read of root
    if (m.type === 'VariableDeclarator' && m.init === n && m.id.type === 'Identifier' && m.id.variable) {
      const v = m.id.variable;
      if (seen.has(v)) return false;
      if (v.defs.length !== 1) return true;
      if (v.references.some((r) => r.isWrite() && r.identifier !== m.id)) return true;
      seen.add(v);
      return v.references.some((r) => r.isRead() && escapes(r.identifier, depth + 1));
    }
    return true; // f(this), return this, x = window, ...
  };
  return roots.some((n) => escapes(n, 0));
}

const STRING_CODE_SINKS = new Set(['setTimeout', 'setInterval', 'setImmediate', 'execScript']);

/** setTimeout('f()', 10): a string of code that runs in the global scope and can name any global. */
function stringCodeSink(tree, dead = new Set()) {
  for (const call of tree.ofType('CallExpression')) {
    if (insideAny(call, dead)) continue;
    const c = call.callee;
    const named = (c.type === 'Identifier' && STRING_CODE_SINKS.has(c.name) && !c.variable) ||
      (c.type === 'MemberExpression' && !c.computed && STRING_CODE_SINKS.has(c.property.name) &&
        c.object.type === 'Identifier' && GLOBAL_ALIASES.has(c.object.name) && !c.object.variable);
    if (!named) continue;
    const a = call.arguments[0];
    if (!a || /^(Arrow)?FunctionExpression$/.test(a.type)) continue;
    if (a.type === 'Identifier' && a.variable && a.variable.defs.length === 1 && a.variable.defs[0].type === 'FunctionName') continue;
    return true;
  }
  return false;
}

/**
 * Can a script reach global-object properties by computed name, through an alias of the global,
 * or from code that is only a string here (eval, setTimeout('...'))?
 */
/**
 * Function declarations whose body can never run: the binding is never read outside the function's
 * own body (recursion keeps nothing alive), and it is declared once. Code inside them cannot leak the
 * global object, so the escape checks below skip it. Padding generators paste whole libraries
 * (jQuery, Modernizr, consent banners) as such functions; their `window`/`setTimeout` uses must not
 * block removal of the padding itself. WSH can call globals by name as COM event handlers
 * (`WScript.ConnectObject(o, "pre_")`, `WScript.CreateObject(progid, "pre_")`): then none is dead.
 */
function deadFunctions(tree) {
  const dead = new Set();
  for (const call of tree.ofType('CallExpression')) {
    const c = call.callee;
    if (c.type !== 'MemberExpression' || c.computed) continue;
    const name = c.property.name;
    if (name === 'ConnectObject' || (name === 'CreateObject' && call.arguments.length > 1)) return dead;
  }
  for (const fn of tree.ofType('FunctionDeclaration')) {
    if (!fn.id || !fn.id.variable) continue;
    const v = fn.id.variable;
    if (v.defs.length !== 1) continue;
    if (v.references.some((r) => !isInside(r.identifier, fn.body))) continue;
    dead.add(fn);
  }
  return dead;
}

function insideAny(n, set) {
  if (!set.size) return false;
  for (let p = n.parent; p; p = p.parent) if (set.has(p)) return true;
  return false;
}

export function globalsEscape(tree) {
  if (tree.sourceType !== 'script') return true;
  const dead = deadFunctions(tree);
  for (const s of tree.scopeManager.scopes) {
    if (insideAny(s.block, dead) || dead.has(s.block)) continue;
    if (s.type === 'with') return true;
    if (s.references.some((r) => r.identifier.name === 'eval' && !r.resolved)) return true;
  }
  return stringCodeSink(tree, dead) || globalObjectEscapes(tree, dead);
}

/** A value that is a brand-new object/array (or a primitive), so writes to its properties can't leak. */
function freshValue(n) {
  if (!n) return true;
  switch (n.type) {
    case 'ObjectExpression':
    case 'ArrayExpression':
    case 'Literal':
    case 'TemplateLiteral':
    case 'UnaryExpression':    // always a primitive
    case 'BinaryExpression':   // always a primitive
    case 'UpdateExpression':
      return true;
    case 'NewExpression':
      return isGlobal(n.callee, 'Date');
    default:                   // identifiers, members, calls, `a || b` may all alias an existing object
      return false;
  }
}

/** Top-level `this.NAME = <pure>;` statements: script-global bindings created without `var`. */
function globalPropertyDefs(tree, pure) {
  const defs = new Map();
  for (const st of tree.ast.body) {
    if (st.type !== 'ExpressionStatement' || st.expression.type !== 'AssignmentExpression' || st.expression.operator !== '=') continue;
    const l = st.expression.left;
    if (l.type !== 'MemberExpression' || l.object.type !== 'ThisExpression') continue;
    const name = propName(l);
    if (name === NOT) continue;
    if (!defs.has(name)) defs.set(name, { stmts: [], ok: true, fresh: true });
    const d = defs.get(name);
    d.stmts.push(st);
    if (!pure(st.expression.right)) d.ok = false;
    if (!freshValue(st.expression.right)) d.fresh = false;
  }
  return defs;
}


// --- self-feeding junk ---------------------------------------------------------------------------
// Junk generators pad scripts with dozens of statements over one throwaway variable:
//   if (/k/.test(v || "")) { v += "k"; } else { v = "k"; }
//   try { v = v.concat("k"); } catch (e) { v = "k"; }
//   switch (typeof v) { case "string": v += "k"; break; default: v = "k"; }
//   for (var v = 0; v < 1; v++) { v = (v || "") + "k"; }
// Every read of v only feeds the next write to v, so nothing outside ever observes it. A
// statement is "junk for v" when it is side-effect free apart from writing v, and the binding
// is dead when every reference to it sits inside such a statement.

const VALUE_CTORS = new Set(['String', 'Number', 'Boolean']);

function junkExprHook(isV, fresh = false) {
  const hook = (n) => {
    switch (n.type) {
      case 'AssignmentExpression':
        if (isV(n.left)) return sideEffectFree(n.right, hook);
        // v.key = <pure> where v only ever holds fresh object literals: no setter can run
        if (fresh && n.operator === '=' && n.left.type === 'MemberExpression' && isV(n.left.object)) {
          const key = propName(n.left);
          return key !== NOT && key !== '__proto__' && sideEffectFree(n.right, hook);
        }
        return false;
      case 'UpdateExpression':
        return isV(n.argument);
      case 'CallExpression': {
        const c = n.callee;
        const args = n.arguments.every((a) => a.type !== 'SpreadElement' && sideEffectFree(a, hook));
        if (!args) return false;
        // /re/.test(x) on a literal without g/y: no lastIndex state
        if (c.type === 'MemberExpression' && c.object.type === 'Literal' && c.object.regex &&
            !/[gy]/.test(c.object.regex.flags) && propName(c) === 'test') return true;
        // String(x), Number(x), Boolean(x)
        if (isGlobal(c) && VALUE_CTORS.has(c.name)) return true;
        // (function (p) { return <pure>; })(args)
        if ((c.type === 'FunctionExpression' || c.type === 'ArrowFunctionExpression') && !c.async && !c.generator &&
            c.params.every((p) => p.type === 'Identifier')) {
          const b = c.body;
          if (b.type !== 'BlockStatement') return sideEffectFree(b, hook);
          return b.body.length === 1 && b.body[0].type === 'ReturnStatement' && sideEffectFree(b.body[0].argument, hook);
        }
        return undefined;
      }
      default:
        return undefined;
    }
  };
  return hook;
}

function junkStatement(st, isV, hook, breakable = 0) {
  const j = (s, b = breakable) => !s || junkStatement(s, isV, hook, b);
  const e = (x) => sideEffectFree(x, hook);
  switch (st.type) {
    case 'EmptyStatement':
      return true;
    case 'ExpressionStatement':
      return !st.directive && e(st.expression);
    case 'BlockStatement':
      return st.body.every((s) => j(s));
    case 'IfStatement':
      return e(st.test) && j(st.consequent) && j(st.alternate);
    case 'TryStatement':
      return j(st.block) && (!st.handler || ((!st.handler.param || st.handler.param.type === 'Identifier') && j(st.handler.body))) && j(st.finalizer);
    case 'SwitchStatement':
      return e(st.discriminant) && st.cases.every((c) => e(c.test) && c.consequent.every((s) => j(s, breakable + 1)));
    case 'ForStatement':
      return (!st.init || (st.init.type === 'VariableDeclaration' ? j(st.init) : e(st.init))) && e(st.test) && e(st.update) && j(st.body, breakable + 1);
    case 'VariableDeclaration':
      return st.kind === 'var' && st.declarations.every((d) => isV(d.id) && e(d.init));
    case 'BreakStatement':
      return !st.label && breakable > 0;
    default:
      return false;
  }
}

/** The outermost statement around `id` (up to `stop`) that is junk for v, if it sits in a statement list. */
function junkRoot(id, stop, isV, hook) {
  let best = null;
  for (let n = id.parent; n && n !== stop; n = n.parent) {
    if (!/Statement$|Declaration$/.test(n.type)) continue;
    if (n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') break;
    if (n.type === 'VariableDeclaration' && n.parent.type === 'ForStatement') continue; // judged with the loop
    if (!junkStatement(n, isV, hook)) {
      if (best) break; // the junk region ended
      continue;        // not yet: e.g. the `v += k` inside `if (...)` is junk, the `{}` around it maybe not
    }
    if (inStatementList(n)) best = n;
  }
  return best;
}

/** Does v only ever hold plain object/array literals (so writing its properties runs no code)? */
function freshObject(v) {
  const plain = (n) => n && (n.type === 'ObjectExpression' || n.type === 'ArrayExpression') && freshKind(n) !== null;
  return v.defs.every((d) => d.type === 'Variable' && plain(d.node.init)) &&
    v.references.every((r) => !r.isWrite() || r.init || (r.writeExpr && plain(r.writeExpr)));
}

function selfFeedingTargets(v, scope, fresh = false) {
  if (!v.defs.length || !v.defs.every((d) => d.type === 'Variable' && d.parent.kind === 'var' && d.name.type === 'Identifier')) return null;
  const isV = (n) => n.type === 'Identifier' && n.variable === v;
  const hook = junkExprHook(isV, fresh);
  const stop = scope.block;
  const ids = [...v.defs.map((d) => d.name), ...v.references.map((r) => r.identifier)];
  const targets = [];
  for (const id of ids) {
    const root = junkRoot(id, stop, isV, hook);
    if (!root) return null;
    targets.push(root);
  }
  return [...new Set(targets)].filter((t, _, all) => !all.some((u) => u !== t && isInside(t, u)));
}


// --- dead IIFEs ----------------------------------------------------------------------------------
// Padding that builds a data table onto a throwaway argument:
//   (function (a, b) { a[b] = { ...big literal... }; }(function () { ... }));
// Every argument is a fresh value (a literal object/array/function or a primitive), and the body
// only writes properties of those fresh parameters with pure values, so nothing outside can ever
// observe the call. Writes that could throw or run code are excluded: setters / __proto__ on a
// literal object, read-only `name` / `length` / `caller` / `arguments` of a function (a TypeError
// in strict mode), and an array's `length` (RangeError on a bad value).

const FN_READONLY = new Set(['name', 'length', 'caller', 'arguments']);

function freshKind(n) {
  if (!n) return 'undefined';
  if (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') return 'function';
  if (n.type === 'ArrayExpression') return n.elements.every((e) => !e || (e.type !== 'SpreadElement' && sideEffectFree(e))) ? 'array' : null;
  if (n.type === 'ObjectExpression') {
    const plain = n.properties.every((p) => p.type === 'Property' && p.kind === 'init' && !p.computed &&
      propName({ type: 'MemberExpression', computed: false, property: p.key }) !== '__proto__' && sideEffectFree(p.value));
    return plain ? 'object' : null;
  }
  return null;
}

/** Static key of `param[key]` / `param.key`: a literal, or a parameter that receives no argument (undefined). */
function staticKey(m, unpassed) {
  if (!m.computed) return m.property.type === 'Identifier' ? m.property.name : NOT;
  const k = m.property;
  if (k.type === 'Literal' && (typeof k.value === 'string' || typeof k.value === 'number')) return String(k.value);
  if (k.type === 'Identifier' && k.variable && unpassed.has(k.variable)) return 'undefined';
  return NOT;
}

export function deadIIFE(stmt, tree) {
  if (stmt.type !== 'ExpressionStatement') return false;
  let call = stmt.expression;
  if (call.type === 'UnaryExpression' && ['!', 'void', '+', '-', '~'].includes(call.operator)) call = call.argument;
  if (call.type !== 'CallExpression' || call.optional) return false;
  const fn = call.callee;
  if (!/^(FunctionExpression|ArrowFunctionExpression)$/.test(fn.type) || fn.async || fn.generator || fn.body.type !== 'BlockStatement') return false;
  if (!fn.params.every((p) => p.type === 'Identifier')) return false;
  if (call.arguments.some((a) => a.type === 'SpreadElement' || !sideEffectFree(a))) return false;
  const scope = tree.scopeManager.acquire(fn);
  if (!scope || evalCanSee(scope)) return false;
  // what each parameter holds
  const kinds = new Map();
  const unpassed = new Set();
  fn.params.forEach((p, i) => {
    const v = scope.set.get(p.name);
    if (!v) return;
    const a = call.arguments[i];
    kinds.set(v, a ? freshKind(a) : 'undefined');
    if (!a) unpassed.add(v);
  });
  const paramOf = (id) => id.type === 'Identifier' && id.variable && kinds.has(id.variable) ? id.variable : null;
  for (const st of fn.body.body) {
    if (st.type === 'EmptyStatement') continue;
    if (st.type === 'VariableDeclaration' && st.kind === 'var' &&
        st.declarations.every((d) => d.id.type === 'Identifier' && !paramOf(d.id) && sideEffectFree(d.init))) continue;
    if (st.type !== 'ExpressionStatement') return false;
    const e = st.expression;
    if (e.type !== 'AssignmentExpression' || e.operator !== '=' || e.left.type !== 'MemberExpression' || !sideEffectFree(e.right)) return false;
    const v = paramOf(e.left.object);
    if (!v) return false;
    const kind = kinds.get(v);
    const key = staticKey(e.left, unpassed);
    if (key === NOT || !kind || kind === 'undefined') return false;
    if (kind === 'function' && FN_READONLY.has(key)) return false;
    if (kind === 'object' && key === '__proto__') return false;
    if (kind === 'array' && key === 'length') return false;
  }
  // parameters are only ever used as write targets or unpassed keys (never read, passed or reassigned)
  for (const [v] of kinds) {
    for (const r of v.references) {
      if (r.isWrite()) return false;
      const id = r.identifier;
      const m = id.parent;
      if (m.type === 'MemberExpression' && m.object === id && m.parent.type === 'AssignmentExpression' && m.parent.left === m) continue;
      if (m.type === 'MemberExpression' && m.property === id && m.computed && unpassed.has(v)) continue;
      return false;
    }
  }
  return true;
}

// --- dead UMD data exports -----------------------------------------------------------------------
// Padding copied from UMD-wrapped data libraries (asmdb tables and the like):
//   (function (p, k) { p[k] = { ...big literal... }; }).apply(this,
//     typeof module === "object" && module && module.exports ? [module, "exports"]
//                                                            : [this.NS || (this.NS = {}), "name"]);
// Every branch hands the body either fresh values, primitive keys, or a "sink": `module` /
// `exports`, or a global namespace `NS` / `this.NS` (optionally created with `NS || (NS = {})`).
// The body only writes pure values onto its parameters. When nothing anywhere else reads the sink
// names, no later behaviour can depend on the call, so the whole statement is dead.

const MODULE_SINKS = new Set(['module', 'exports']);

/** Name of a global binding written as `NS` (unresolved) or top-level `this.NS`; NOT otherwise. */
function globalName(tree, n) {
  if (n.type === 'Identifier') return !n.variable && !(n.reference && n.reference.resolved) ? n.name : NOT;
  if (n.type === 'MemberExpression' && n.object.type === 'ThisExpression' && !thisOwner(tree, n.object)) return propName(n);
  return NOT;
}

/** `module`, `NS`, `this.NS`, `NS || (NS = {})`: the global name it lands on, or null. */
function sinkName(tree, a) {
  if (a.type === 'LogicalExpression' && a.operator === '||' && a.right.type === 'AssignmentExpression' &&
      a.right.operator === '=' && a.right.right.type === 'ObjectExpression' && a.right.right.properties.length === 0) {
    const l = globalName(tree, a.left);
    return l !== NOT && l === globalName(tree, a.right.left) ? l : null;
  }
  const n = globalName(tree, a);
  return n === NOT ? null : n;
}

/** Argument lists `.apply(this, X)` can pass: X an array, or `test ? X1 : X2` with a pure test. */
function applyLists(x) {
  if (!x) return [[]];
  if (x.type === 'ArrayExpression') return x.elements.every((e) => e && e.type !== 'SpreadElement') ? [x.elements] : null;
  if (x.type === 'ConditionalExpression' && sideEffectFree(x.test)) {
    const a = applyLists(x.consequent);
    const b = applyLists(x.alternate);
    return a && b ? [...a, ...b] : null;
  }
  return null;
}

const isPrimitiveLiteral = (n) => n.type === 'Literal' && !n.regex && (typeof n.value === 'string' || typeof n.value === 'number');

/** Does `fn` only write pure values onto params bound per `args`? Returns the sink names used, or null. */
function writesOnlyParams(tree, fn, scope, args) {
  const kinds = new Map();
  const keys = new Map(); // param variable -> static key string (primitive argument or unpassed)
  const sinks = new Set();
  for (let i = 0; i < fn.params.length; i++) {
    const v = scope.set.get(fn.params[i].name);
    if (!v) continue;
    const a = args[i];
    if (!a) { kinds.set(v, 'undefined'); keys.set(v, 'undefined'); continue; }
    if (isPrimitiveLiteral(a)) { kinds.set(v, 'key'); keys.set(v, String(a.value)); continue; }
    const fk = freshKind(a);
    if (fk) { kinds.set(v, fk); continue; }
    const sink = sinkName(tree, a);
    if (!sink) return null;
    sinks.add(sink);
    kinds.set(v, 'sink');
  }
  if (args.slice(fn.params.length).some((a) => !sideEffectFree(a) && !sinkName(tree, a))) return null;
  const paramOf = (id) => id.type === 'Identifier' && id.variable && kinds.has(id.variable) ? id.variable : null;
  const keyOf = (m) => {
    if (!m.computed) return m.property.type === 'Identifier' ? m.property.name : NOT;
    const k = m.property;
    if (isPrimitiveLiteral(k)) return String(k.value);
    const v = paramOf(k);
    return v && keys.has(v) ? keys.get(v) : NOT;
  };
  for (const st of fn.body.body) {
    if (st.type === 'EmptyStatement') continue;
    if (st.type === 'VariableDeclaration' && st.kind === 'var' &&
        st.declarations.every((d) => d.id.type === 'Identifier' && !paramOf(d.id) && sideEffectFree(d.init))) continue;
    if (st.type !== 'ExpressionStatement') return null;
    const e = st.expression;
    if (e.type !== 'AssignmentExpression' || e.operator !== '=' || e.left.type !== 'MemberExpression' || !sideEffectFree(e.right)) return null;
    const v = paramOf(e.left.object);
    if (!v) return null;
    const kind = kinds.get(v);
    const key = keyOf(e.left);
    if (key === NOT || kind === 'undefined' || kind === 'key') return null;
    if (kind === 'function' && FN_READONLY.has(key)) return null;
    if ((kind === 'object' || kind === 'sink') && key === '__proto__') return null;
    if (kind === 'array' && key === 'length') return null;
  }
  for (const [v, kind] of kinds) {
    for (const r of v.references) {
      if (r.isWrite()) return null;
      const id = r.identifier;
      const m = id.parent;
      if (kind !== 'key' && m.type === 'MemberExpression' && m.object === id && m.parent.type === 'AssignmentExpression' && m.parent.left === m) continue;
      if (keys.has(v) && m.type === 'MemberExpression' && m.property === id && m.computed) continue;
      return null;
    }
  }
  return sinks;
}

/** `(function (...) { ... }).apply(this, lists)` / `.call(this, ...)` writing only onto sinks. Returns { args, sinks } or null. */
export function deadUMD(stmt, tree) {
  if (stmt.type !== 'ExpressionStatement') return null;
  const call = stmt.expression;
  if (call.type !== 'CallExpression' || call.optional) return null;
  const c = call.callee;
  if (c.type !== 'MemberExpression' || c.computed || !['apply', 'call'].includes(c.property.name)) return null;
  const fn = c.object;
  if (fn.type !== 'FunctionExpression' || fn.async || fn.generator || fn.body.type !== 'BlockStatement') return null;
  if (!fn.params.every((p) => p.type === 'Identifier')) return null;
  const thisArg = call.arguments[0];
  if (thisArg && thisArg.type !== 'ThisExpression' && !sideEffectFree(thisArg)) return null;
  const scope = tree.scopeManager.acquire(fn);
  if (!scope || evalCanSee(scope)) return null;
  if (tree.ofType('ThisExpression').some((t) => isInside(t, fn) && thisOwner(tree, t) === fn)) return null; // body uses its receiver
  const lists = c.property.name === 'call' ? [call.arguments.slice(1)] : (call.arguments.length > 2 ? null : applyLists(call.arguments[1]));
  if (!lists) return null;
  const sinks = new Set();
  for (const args of lists) {
    const s = writesOnlyParams(tree, fn, scope, args);
    if (!s) return null;
    for (const n of s) sinks.add(n);
  }
  return { args: call.arguments, sinks };
}

/** Drop dead UMD statements whose sink names nothing else reads. */
function removeDeadUMD(ctx) {
  const { tree } = ctx;
  const found = [];
  for (const st of tree.ofType('ExpressionStatement')) {
    if (!inStatementList(st) || !ctx.canReplace(st)) continue;
    const d = deadUMD(st, tree);
    if (d) found.push({ st, ...d });
  }
  if (!found.length) return;
  const needsGlobals = found.some((f) => [...f.sinks].some((n) => !MODULE_SINKS.has(n)));
  if (needsGlobals && (ctx.options.keepGlobals || globalsEscape(tree))) return;
  const names = new Set(found.flatMap((f) => [...f.sinks]));
  const inSinkArgs = (n) => found.some((f) => f.args.some((a) => isInside(n, a)));
  const read = new Set();
  for (const n of tree.ofType('Identifier', 'MemberExpression')) {
    const name = globalName(tree, n);
    if (name === NOT || !names.has(name)) continue;
    if (n.type === 'Identifier' && n.parent.type === 'MemberExpression' && n.parent.property === n && !n.parent.computed) continue;
    if (n.type === 'Identifier' && n.parent.type === 'Property' && n.parent.key === n && !n.parent.computed) continue;
    if (!inSinkArgs(n)) read.add(name);
  }
  for (const f of found) if (![...f.sinks].some((n) => read.has(n))) ctx.remove(f.st);
}

// Remove bindings nothing reads: every declaration (a binding may be declared many times,
// as junk generators love to do) plus every statement that merely writes to it. All or nothing.
export const removeDeadCode = {
  name: 'removeDeadCode',
  run(ctx) {
    const { tree } = ctx;
    const memo = new Map();
    const pure = (n) => !n || isPureNode(n) || isBuiltinValueSafe(n, ctx.cache, memo) || sideEffectFree(n);

    // whole IIFEs whose only effect is writing onto their own fresh arguments
    for (const st of tree.ofType('ExpressionStatement')) {
      if (inStatementList(st) && ctx.canReplace(st) && deadIIFE(st, tree)) ctx.remove(st);
    }

    // UMD-wrapped data tables exported onto `module` or a global namespace nothing reads
    removeDeadUMD(ctx);

    // script globals created as `this.NAME = ...` (and read as plain `NAME`)
    if (!ctx.options.keepGlobals && !globalsEscape(tree)) {
      const gs = tree.scopeManager.globalScope;
      const unresolved = new Map();
      for (const r of gs.through) {
        if (!unresolved.has(r.identifier.name)) unresolved.set(r.identifier.name, []);
        unresolved.get(r.identifier.name).push(r);
      }
      const memberReads = new Map();
      for (const m of tree.ofType('MemberExpression')) {
        const o = m.object;
        if (o.type !== 'ThisExpression' && !(o.type === 'Identifier' && ['window', 'self', 'globalThis'].includes(o.name) && !o.variable)) continue;
        const name = propName(m);
        if (name === NOT) continue;
        if (!memberReads.has(name)) memberReads.set(name, []);
        memberReads.get(name).push(m);
      }
      nextGlobal: for (const [name, d] of globalPropertyDefs(tree, pure)) {
        if (!d.ok || gs.set.has(name)) continue;
        const targets = [...d.stmts];
        for (const m of memberReads.get(name) || []) {
          if (d.stmts.some((st) => st.expression.left === m)) continue;
          continue nextGlobal; // read as this.NAME / window.NAME
        }
        for (const r of unresolved.get(name) || []) {
          const stmt = deadWrite(r.identifier, pure, d.fresh);
          if (!stmt) continue nextGlobal; // a real read
          targets.push(stmt);
        }
        const unique = [...new Set(targets)].filter((t, _, all) => !all.some((u) => u !== t && isInside(t, u)));
        if (!ctx.canReplaceAll(unique)) continue;
        for (const t of unique) ctx.remove(t);
      }
    }

    const globalsByName = globalsReachable(tree);
    for (const scope of tree.scopeManager.scopes) {
      if (scope.type === 'global' && ctx.options.keepGlobals) continue;
      if (scope.type === 'global' && globalsByName) continue; // this[k](), window[k], with: any global may be used
      if (evalCanSee(scope)) continue; // a direct eval in or below this function can read any local by name
      next: for (const v of scope.variables) {
        if (!v.defs.length) continue;
        // not plainly dead: maybe every read of v only feeds further writes to v
        const fallback = () => {
          const junk = selfFeedingTargets(v, scope, freshObject(v));
          if (junk && junk.length && ctx.canReplaceAll(junk)) for (const t of junk) ctx.remove(t);
        };
        // `var a = g();` with a never used: keep the call, drop the binding
        if (v.defs.length === 1 && v.defs[0].type === 'Variable') {
          const d = v.defs[0].node;
          const decl = v.defs[0].parent;
          if (d.id.type === 'Identifier' && d.init && !pure(d.init) && decl.declarations.length === 1 &&
              inStatementList(decl) && v.references.every((r) => r.init && r.identifier === d.id) &&
              !/^(Function|Class|Object)Expression$|^ArrowFunctionExpression$/.test(d.init.type)) {
            if (ctx.canReplace(decl)) ctx.replace(decl, { type: 'ExpressionStatement', expression: d.init });
            continue;
          }
        }
        const targets = [];
        const ownFns = [];
        // every value the binding can hold: declarator inits and plain assignments
        const fresh = v.defs.every((def) => def.type === 'Variable' && freshValue(def.node.init)) &&
          v.references.every((r) => !r.isWrite() || r.init || (r.writeExpr && freshValue(r.writeExpr)));
        for (const def of v.defs) {
          if (def.type === 'Variable') {
            const d = def.node;
            const decl = def.parent;
            if (d.id.type !== 'Identifier' || (d.init && !pure(d.init))) { fallback(); continue next; }
            if (!decl || !(inStatementList(decl) || (decl.parent.type === 'ForStatement' && decl.parent.init === decl))) { fallback(); continue next; }
            targets.push(d);
          } else if (def.type === 'FunctionName' && def.node.type === 'FunctionDeclaration' && inStatementList(def.node)) {
            targets.push(def.node);
            ownFns.push(def.node);
          } else {
            continue next;
          }
        }
        for (const r of v.references) {
          const id = r.identifier;
          if (r.init && targets.some((t) => t.type === 'VariableDeclarator' && t.id === id)) continue;
          if (ownFns.some((fn) => isInside(id, fn))) continue;
          const stmt = deadWrite(id, pure, fresh);
          if (!stmt) { fallback(); continue next; } // a real read, unless it only feeds v itself
          targets.push(stmt);
        }
        const unique = [...new Set(targets)].filter((t, _, all) => !all.some((u) => u !== t && isInside(t, u)));
        if (!unique.length || !ctx.canReplaceAll(unique)) continue;
        for (const t of unique) ctx.remove(t);
      }
    }
    return ctx.count;
  },
};

export const cleanup = {
  name: 'cleanup',
  run(ctx) {
    const { tree } = ctx;
    for (const node of tree.ofType('EmptyStatement', 'ExpressionStatement', 'BlockStatement')) {
      if (!inStatementList(node)) continue;
      if (node.type === 'EmptyStatement') ctx.remove(node);
      else if (node.type === 'ExpressionStatement') {
        if (node.directive) continue;
        if (isPureNode(node.expression) && !(node.expression.type === 'Identifier')) ctx.remove(node);
      } else if (!hasLexical(node)) {
        ctx.splice(node, node.body);
      }
    }
    return ctx.count;
  },
};
