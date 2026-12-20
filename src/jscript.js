// JScript-only syntax that standard parsers reject.
//
// Assignment to a call: `dict.Item("k") = v`, `env("PATH") = v`, `rs.Fields(0).Value(1) += 2`.
// WSH accepts it for parameterised COM properties; ECMAScript makes it an early error. On input,
// `call = v` becomes an assignment to a marker property of the call, `call.__untangle_callset__ = v`,
// which parses and which every module treats as an opaque write through an unknown object. On
// output the marker is removed again, so the code reads exactly as written.
//
// Nameless function declaration: `function (a) { … }` where a statement is expected. WSH accepts it
// (a declaration that binds no name, so nothing can ever call it); ECMAScript requires a name.
// Padding generators paste whole webpack modules this way. Each one the parser stops at is wrapped
// as `(function (a) { … });`: an expression statement that, like the original, runs nothing.
import * as espree from 'espree';

export const CALLSET = '__untangle_callset__';
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '**=', '&&=', '||=', '??=']);
const NOT_CALL = new Set(['if', 'while', 'for', 'switch', 'catch', 'with', 'function', 'return', 'typeof', 'void', 'delete', 'in', 'of', 'new']);

/** Rewrite JScript-only syntax; returns { code, count, anonymous }. Leaves the source alone if it cannot tokenise it. */
export function toStandard(src) {
  const calls = callAssignments(src);
  const anon = wrapAnonymousDeclarations(calls.code);
  return { code: anon.code, count: calls.count, anonymous: anon.count };
}

const MAX_ANON = 10000;

/** Wrap each nameless `function (…) { … }` statement the parser rejects in parentheses. */
export function wrapAnonymousDeclarations(src) {
  let code = src;
  let count = 0;
  for (;;) {
    let err;
    try {
      espree.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
      return { code, count };
    } catch (e) {
      err = e;
    }
    if (count >= MAX_ANON || typeof err.index !== 'number' || code[err.index] !== '(') return { code, count };
    let tokens;
    try {
      tokens = espree.tokenize(code, { ecmaVersion: 'latest', range: true });
    } catch {
      return { code, count };
    }
    const at = tokens.findIndex((t) => t.range[0] === err.index);
    if (at < 1 || tokens[at - 1].type !== 'Keyword' || tokens[at - 1].value !== 'function') return { code, count };
    const close = (open) => { // index of the bracket token closing tokens[open]
      const pair = { '(': ')', '{': '}', '[': ']' };
      let depth = 0;
      for (let i = open; i < tokens.length; i++) {
        const v = tokens[i].type === 'Punctuator' ? tokens[i].value : null;
        if (v === '(' || v === '{' || v === '[' || v === '${') depth++;
        else if (v === ')' || v === '}' || v === ']') {
          if (--depth === 0) return v === pair[tokens[open].value] ? i : -1;
        }
      }
      return -1;
    };
    const params = close(at);
    if (params < 0 || !tokens[params + 1] || tokens[params + 1].value !== '{') return { code, count };
    const body = close(params + 1);
    if (body < 0) return { code, count };
    const start = tokens[at - 1].range[0];
    const end = tokens[body].range[1];
    code = code.slice(0, start) + '(' + code.slice(start, end) + ');' + code.slice(end);
    count++;
  }
}

function callAssignments(src) {
  let tokens;
  try {
    tokens = espree.tokenize(src, { ecmaVersion: 'latest', range: true });
  } catch {
    return { code: src, count: 0 };
  }
  const inserts = [];
  const opens = []; // indices of '(' tokens
  const match = new Map();
  tokens.forEach((t, i) => {
    if (t.type !== 'Punctuator') return;
    if (t.value === '(') opens.push(i);
    else if (t.value === ')' && opens.length) match.set(i, opens.pop());
  });
  tokens.forEach((t, i) => {
    if (t.type !== 'Punctuator' || !ASSIGN.has(t.value) || i === 0) return;
    const close = tokens[i - 1];
    if (close.type !== 'Punctuator' || close.value !== ')') return;
    const open = match.get(i - 1);
    if (open == null || open === 0) return;
    const before = tokens[open - 1];
    // a call: the '(' follows an identifier (not a keyword), ')' or ']'
    const isCall = (before.type === 'Identifier' && !NOT_CALL.has(before.value)) ||
      (before.type === 'Punctuator' && (before.value === ')' || before.value === ']'));
    if (isCall) inserts.push(close.range[1]);
  });
  if (!inserts.length) return { code: src, count: 0 };
  let out = src;
  for (const pos of inserts.sort((a, b) => b - a)) out = out.slice(0, pos) + '.' + CALLSET + out.slice(pos);
  return { code: out, count: inserts.length };
}

/** Undo toStandard in generated code. */
export function fromStandard(code) {
  return code.includes(CALLSET) ? code.split('.' + CALLSET).join('') : code;
}
