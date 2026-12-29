const MUTATION_METHODS = new Set(["update", "delete", "upsert"]);
const EMPTY_FLAGS = Object.freeze({ mutation: false, or: false, select: false });

const FIX_HINT =
  "Avoid combining .or() with .select() on PostgREST .update()/.delete()/.upsert() mutations " +
  "(PostgREST < v14.4 bug #3707/#4619 raises 42703 on filtered columns omitted from RETURNING). " +
  "Split into mutually-exclusive two-branch conditional updates (.is() then .lt()/.eq()) or " +
  "replace .or() with exact .eq()/.is() predicates.";

function mergeFlags(a, b) {
  return {
    mutation: Boolean(a?.mutation || b?.mutation),
    or: Boolean(a?.or || b?.or),
    select: Boolean(a?.select || b?.select),
  };
}

function hasAnyFlag(flags) {
  return Boolean(flags && (flags.mutation || flags.or || flags.select));
}

function isViolation(flags) {
  return Boolean(flags && flags.mutation && flags.or && flags.select);
}

function getMemberMethodName(member) {
  if (!member || member.type !== "MemberExpression") return "";
  if (member.computed) {
    return member.property?.type === "Literal" && typeof member.property.value === "string"
      ? member.property.value
      : "";
  }
  return member.property?.type === "Identifier" ? member.property.name : "";
}

function unwrapExpr(node) {
  let cur = node;
  while (cur) {
    if (
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "ChainExpression"
    ) {
      cur = cur.expression;
      continue;
    }
    if (cur.type === "AwaitExpression") {
      cur = cur.argument;
      continue;
    }
    break;
  }
  return cur;
}

function getChainRootIdentifier(node) {
  let cur = unwrapExpr(node);
  while (cur) {
    if (cur.type === "Identifier") return cur.name;
    if (cur.type === "CallExpression" && cur.callee?.type === "MemberExpression") {
      cur = unwrapExpr(cur.callee.object);
      continue;
    }
    if (cur.type === "MemberExpression") {
      cur = unwrapExpr(cur.object);
      continue;
    }
    return null;
  }
  return null;
}

function isFunctionNode(node) {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

function collectParamNames(params) {
  const names = [];
  for (const param of params || []) {
    const target =
      param?.type === "AssignmentPattern"
        ? param.left
        : param?.type === "RestElement"
          ? param.argument
          : param;
    names.push(target?.type === "Identifier" ? target.name : null);
  }
  return names;
}

function summarizeFunctionNode(fnNode, outerEval) {
  const paramNames = collectParamNames(fnNode.params);
  // Seed parameters into localVars so in-place parameter mutations such as
  // `function addOr(q) { q.or(...); return q; }` propagate accurately.
  const localVars = new Map();
  paramNames.forEach((name, idx) => {
    if (name) {
      localVars.set(name, { flags: EMPTY_FLAGS, params: new Set([idx]) });
    }
  });

  function emptyFlow() {
    return { flags: EMPTY_FLAGS, params: new Set() };
  }

  function mergeFlow(a, b) {
    const params = new Set(a.params);
    for (const idx of b.params) params.add(idx);
    return { flags: mergeFlags(a.flags, b.flags), params };
  }

  function evalLocal(rawNode) {
    const node = unwrapExpr(rawNode);
    if (!node) return emptyFlow();
    if (node.type === "Identifier") {
      if (localVars.has(node.name)) return localVars.get(node.name);
      return { flags: outerEval.lookupVar(node.name), params: new Set() };
    }
    if (node.type === "ConditionalExpression") {
      return mergeFlow(evalLocal(node.consequent), evalLocal(node.alternate));
    }
    if (node.type === "LogicalExpression") {
      return mergeFlow(evalLocal(node.left), evalLocal(node.right));
    }
    if (node.type === "CallExpression") {
      if (node.callee?.type === "MemberExpression") {
        const method = getMemberMethodName(node.callee);
        if (method === "from" || method === "rpc") {
          return emptyFlow();
        }
        const base = evalLocal(node.callee.object);
        return {
          flags: {
            mutation: base.flags.mutation || MUTATION_METHODS.has(method),
            or: base.flags.or || method === "or",
            select: base.flags.select || method === "select",
          },
          params: base.params,
        };
      }
      if (node.callee?.type === "Identifier") {
        const summary = outerEval.lookupFn(node.callee.name);
        if (!summary) return emptyFlow();
        let res = { flags: summary.flags, params: new Set() };
        for (const idx of summary.paramIndices) {
          if (idx < node.arguments.length) {
            res = mergeFlow(res, evalLocal(node.arguments[idx]));
          }
        }
        return res;
      }
    }
    return emptyFlow();
  }

  let returnFlow = emptyFlow();

  function walkStmt(stmt, conditionalDepth) {
    if (!stmt || isFunctionNode(stmt)) return;
    switch (stmt.type) {
      case "BlockStatement":
        for (const child of stmt.body) walkStmt(child, conditionalDepth);
        return;
      case "VariableDeclaration":
        for (const decl of stmt.declarations) {
          if (decl.id?.type === "Identifier") {
            localVars.set(decl.id.name, evalLocal(decl.init));
          }
        }
        return;
      case "ExpressionStatement": {
        const expr = unwrapExpr(stmt.expression);
        if (expr?.type === "AssignmentExpression" && expr.left?.type === "Identifier") {
          const next = evalLocal(expr.right);
          const prev = localVars.get(expr.left.name);
          localVars.set(
            expr.left.name,
            conditionalDepth > 0 && prev ? mergeFlow(prev, next) : next
          );
        } else if (expr?.type === "CallExpression") {
          const root = getChainRootIdentifier(expr);
          if (root && localVars.has(root)) {
            localVars.set(root, mergeFlow(localVars.get(root), evalLocal(expr)));
          }
        }
        return;
      }
      case "ReturnStatement":
        returnFlow = mergeFlow(returnFlow, evalLocal(stmt.argument));
        return;
      case "IfStatement":
        walkStmt(stmt.consequent, conditionalDepth + 1);
        if (stmt.alternate) walkStmt(stmt.alternate, conditionalDepth + 1);
        return;
      case "TryStatement":
        walkStmt(stmt.block, conditionalDepth + 1);
        if (stmt.handler) walkStmt(stmt.handler.body, conditionalDepth + 1);
        if (stmt.finalizer) walkStmt(stmt.finalizer, conditionalDepth + 1);
        return;
      case "ForStatement":
      case "ForOfStatement":
      case "ForInStatement":
      case "WhileStatement":
      case "DoWhileStatement":
        walkStmt(stmt.body, conditionalDepth + 1);
        return;
      case "SwitchStatement":
        for (const c of stmt.cases) {
          for (const s of c.consequent) walkStmt(s, conditionalDepth + 1);
        }
        return;
      default:
        return;
    }
  }

  if (fnNode.body?.type === "BlockStatement") {
    walkStmt(fnNode.body, 0);
  } else {
    returnFlow = evalLocal(fnNode.body);
  }

  return {
    flags: returnFlow.flags,
    paramIndices: [...returnFlow.params],
  };
}

function extractHoistableFunction(stmt) {
  if (!stmt) return null;
  if (stmt.type === "FunctionDeclaration" && stmt.id?.name) return stmt;
  if (
    (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration") &&
    stmt.declaration?.type === "FunctionDeclaration" &&
    stmt.declaration.id?.name
  ) {
    return stmt.declaration;
  }
  return null;
}

const noPostgrestMutationOrSelect = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow combining .or() and .select() on PostgREST .update()/.delete()/.upsert() mutations (PostgREST < v14.4 bug #3707/#4619)",
    },
    schema: [],
  },
  create(context) {
    const scopeStack = [{ vars: new Map(), fns: new Map() }];
    const reportedNodes = new WeakSet();
    const ifStateByNode = new WeakMap();
    const ifConsequentExit = new WeakMap();
    const ifAlternateEnter = new WeakMap();
    let nonIfControlDepth = 0;

    function currentScope() {
      return scopeStack[scopeStack.length - 1];
    }

    function pushScope(params) {
      const vars = new Map();
      if (Array.isArray(params)) {
        for (const paramName of collectParamNames(params)) {
          if (paramName) vars.set(paramName, { flags: EMPTY_FLAGS, depth: nonIfControlDepth });
        }
      }
      scopeStack.push({ vars, fns: new Map() });
    }

    function popScope() {
      if (scopeStack.length > 1) scopeStack.pop();
    }

    function snapshotVars() {
      return scopeStack.map((scope) => {
        const copy = new Map();
        for (const [name, entry] of scope.vars.entries()) {
          copy.set(name, { flags: entry.flags, depth: entry.depth });
        }
        return copy;
      });
    }

    function restoreVars(snapshot) {
      for (let i = 0; i < snapshot.length && i < scopeStack.length; i += 1) {
        const copy = new Map();
        for (const [name, entry] of snapshot[i].entries()) {
          copy.set(name, { flags: entry.flags, depth: entry.depth });
        }
        scopeStack[i].vars = copy;
      }
    }

    function joinVars(snapshotA, snapshotB) {
      const depth = Math.min(snapshotA.length, snapshotB.length, scopeStack.length);
      for (let i = 0; i < depth; i += 1) {
        const joined = new Map();
        for (const [name, entryA] of snapshotA[i].entries()) {
          joined.set(name, { flags: entryA.flags, depth: entryA.depth });
        }
        for (const [name, entryB] of snapshotB[i].entries()) {
          if (joined.has(name)) {
            const entryA = joined.get(name);
            joined.set(name, {
              flags: mergeFlags(entryA.flags, entryB.flags),
              depth: Math.min(entryA.depth, entryB.depth),
            });
          } else {
            joined.set(name, { flags: entryB.flags, depth: entryB.depth });
          }
        }
        scopeStack[i].vars = joined;
      }
    }

    function finishIfConsequent(node) {
      const state = ifConsequentExit.get(node);
      if (state) {
        state.afterConsequent = snapshotVars();
      }
    }

    function lookupVar(name) {
      for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
        if (scopeStack[i].vars.has(name)) {
          return scopeStack[i].vars.get(name).flags;
        }
      }
      return EMPTY_FLAGS;
    }

    function lookupFn(name) {
      for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
        if (scopeStack[i].fns.has(name)) {
          return scopeStack[i].fns.get(name);
        }
      }
      return null;
    }

    const outerEval = { lookupVar, lookupFn };

    function hoistFunctions(statements) {
      if (!Array.isArray(statements)) return;
      const hoistable = [];
      for (const stmt of statements) {
        const fn = extractHoistableFunction(stmt);
        if (fn) hoistable.push(fn);
      }
      // Two passes resolve multi-hop reverse-ordered helper chains (run -> a -> b).
      for (let pass = 0; pass < 2; pass += 1) {
        for (const fn of hoistable) {
          currentScope().fns.set(fn.id.name, summarizeFunctionNode(fn, outerEval));
        }
      }
    }

    function evalExpr(rawNode) {
      const node = unwrapExpr(rawNode);
      if (!node) return EMPTY_FLAGS;
      if (node.type === "Identifier") {
        return lookupVar(node.name);
      }
      if (node.type === "ConditionalExpression") {
        return mergeFlags(evalExpr(node.consequent), evalExpr(node.alternate));
      }
      if (node.type === "LogicalExpression") {
        return mergeFlags(evalExpr(node.left), evalExpr(node.right));
      }
      if (node.type === "CallExpression") {
        if (node.callee?.type === "MemberExpression") {
          const method = getMemberMethodName(node.callee);
          if (method === "from" || method === "rpc") {
            return EMPTY_FLAGS;
          }
          const base = evalExpr(node.callee.object);
          return {
            mutation: base.mutation || MUTATION_METHODS.has(method),
            or: base.or || method === "or",
            select: base.select || method === "select",
          };
        }
        if (node.callee?.type === "Identifier") {
          const summary = lookupFn(node.callee.name);
          if (!summary) return EMPTY_FLAGS;
          let flags = summary.flags;
          for (const idx of summary.paramIndices) {
            if (idx < node.arguments.length) {
              flags = mergeFlags(flags, evalExpr(node.arguments[idx]));
            }
          }
          return flags;
        }
      }
      return EMPTY_FLAGS;
    }

    function reportOnce(node) {
      if (reportedNodes.has(node)) return;
      reportedNodes.add(node);
      context.report({ node, message: FIX_HINT });
    }

    function exitNonIfControl(node) {
      nonIfControlDepth = Math.max(0, nonIfControlDepth - 1);
      finishIfConsequent(node);
    }

    return {
      Program(node) {
        hoistFunctions(node.body);
      },
      "*"(node) {
        const state = ifAlternateEnter.get(node);
        if (state) {
          restoreVars(state.before);
        }
      },
      "*:exit"(node) {
        finishIfConsequent(node);
      },
      IfStatement(node) {
        const state = { before: snapshotVars(), afterConsequent: null };
        ifStateByNode.set(node, state);
        ifConsequentExit.set(node.consequent, state);
        if (node.alternate) {
          ifAlternateEnter.set(node.alternate, state);
        }
      },
      "IfStatement:exit"(node) {
        const state = ifStateByNode.get(node);
        if (state && state.afterConsequent) {
          const afterAlternate = node.alternate ? snapshotVars() : state.before;
          joinVars(state.afterConsequent, afterAlternate);
        }
        // Re-snapshot after joining so nested braceless `if (a) if (b) ...`
        // exposes the joined inner state to the outer IfStatement.
        finishIfConsequent(node);
      },
      SwitchStatement() {
        nonIfControlDepth += 1;
      },
      "SwitchStatement:exit": exitNonIfControl,
      TryStatement() {
        nonIfControlDepth += 1;
      },
      "TryStatement:exit": exitNonIfControl,
      ForStatement() {
        nonIfControlDepth += 1;
      },
      "ForStatement:exit": exitNonIfControl,
      ForOfStatement() {
        nonIfControlDepth += 1;
      },
      "ForOfStatement:exit": exitNonIfControl,
      ForInStatement() {
        nonIfControlDepth += 1;
      },
      "ForInStatement:exit": exitNonIfControl,
      WhileStatement() {
        nonIfControlDepth += 1;
      },
      "WhileStatement:exit": exitNonIfControl,
      DoWhileStatement() {
        nonIfControlDepth += 1;
      },
      "DoWhileStatement:exit": exitNonIfControl,
      BlockStatement(node) {
        pushScope();
        hoistFunctions(node.body);
      },
      "BlockStatement:exit"(node) {
        popScope();
        finishIfConsequent(node);
      },
      FunctionDeclaration(node) {
        if (node.id?.name) {
          currentScope().fns.set(node.id.name, summarizeFunctionNode(node, outerEval));
        }
        pushScope(node.params);
      },
      "FunctionDeclaration:exit": popScope,
      FunctionExpression(node) {
        pushScope(node.params);
      },
      "FunctionExpression:exit": popScope,
      ArrowFunctionExpression(node) {
        pushScope(node.params);
      },
      "ArrowFunctionExpression:exit": popScope,
      // Update bindings on :exit so child CallExpressions evaluate against
      // pre-mutation variable flags (catches `q = q.select("id")`, `q.select("id");`, etc.).
      "VariableDeclarator:exit"(node) {
        if (node.id?.type !== "Identifier") return;
        const init = unwrapExpr(node.init);
        if (isFunctionNode(init)) {
          currentScope().fns.set(node.id.name, summarizeFunctionNode(init, outerEval));
          currentScope().vars.set(node.id.name, { flags: EMPTY_FLAGS, depth: nonIfControlDepth });
          return;
        }
        currentScope().vars.set(node.id.name, { flags: evalExpr(init), depth: nonIfControlDepth });
      },
      "AssignmentExpression:exit"(node) {
        if (node.left?.type !== "Identifier") return;
        const name = node.left.name;
        const right = unwrapExpr(node.right);
        const nextFlags = isFunctionNode(right) ? EMPTY_FLAGS : evalExpr(right);
        for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
          if (scopeStack[i].vars.has(name)) {
            const prev = scopeStack[i].vars.get(name);
            const merged =
              nonIfControlDepth > prev.depth ? mergeFlags(prev.flags, nextFlags) : nextFlags;
            scopeStack[i].vars.set(name, { flags: merged, depth: prev.depth });
            if (isFunctionNode(right)) {
              scopeStack[i].fns.set(name, summarizeFunctionNode(right, outerEval));
            }
            return;
          }
        }
        currentScope().vars.set(name, { flags: nextFlags, depth: nonIfControlDepth });
      },
      "ExpressionStatement:exit"(node) {
        const expr = unwrapExpr(node.expression);
        if (expr?.type === "CallExpression") {
          const root = getChainRootIdentifier(expr);
          if (root) {
            for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
              if (scopeStack[i].vars.has(root)) {
                const prev = scopeStack[i].vars.get(root);
                if (hasAnyFlag(prev.flags)) {
                  scopeStack[i].vars.set(root, {
                    flags: mergeFlags(prev.flags, evalExpr(expr)),
                    depth: prev.depth,
                  });
                }
                break;
              }
            }
          }
        }
        // Re-snapshot after applying in-place mutation so braceless
        // `if (flag) q.or(...)` captures the mutated binding.
        finishIfConsequent(node);
      },
      CallExpression(node) {
        if (node.callee?.type === "MemberExpression") {
          const method = getMemberMethodName(node.callee);
          if (method === "from" || method === "rpc") return;
          const base = evalExpr(node.callee.object);
          if (isViolation(base)) return;
          const next = {
            mutation: base.mutation || MUTATION_METHODS.has(method),
            or: base.or || method === "or",
            select: base.select || method === "select",
          };
          if (isViolation(next)) {
            reportOnce(node);
          }
          return;
        }
        if (node.callee?.type === "Identifier") {
          const summary = lookupFn(node.callee.name);
          if (!summary || isViolation(summary.flags)) return;
          let anyArgViolated = false;
          let combined = summary.flags;
          for (const idx of summary.paramIndices) {
            if (idx < node.arguments.length) {
              const argFlags = evalExpr(node.arguments[idx]);
              if (isViolation(argFlags)) anyArgViolated = true;
              combined = mergeFlags(combined, argFlags);
            }
          }
          if (!anyArgViolated && isViolation(combined)) {
            reportOnce(node);
          }
        }
      },
    };
  },
};

module.exports = { noPostgrestMutationOrSelect };
