import fs from "node:fs";
import ts from "typescript";

function source(file) {
  return fs.readFileSync(file, "utf8");
}
function fail(message) {
  throw new Error(`Structural check failed: ${message}`);
}
function ast(file, kind) {
  return ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest, true, kind);
}
function children(node, predicate) {
  const found = [];
  function scan(current) {
    if (predicate(current)) found.push(current);
    ts.forEachChild(current, scan);
  }
  scan(node);
  return found;
}
function calls(node, name) {
  return children(node, current => ts.isCallExpression(current) && ts.isIdentifier(current.expression) && current.expression.text === name);
}
function propertyCalls(node, receiver, property) {
  return children(node, current => ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression) &&
    ts.isIdentifier(current.expression.expression) && current.expression.expression.text === receiver && current.expression.name.text === property);
}
function handlersOf(pi) {
  const result = new Map();
  for (const call of propertyCalls(pi, "pi", "on")) {
    const event = call.arguments[0];
    const callback = call.arguments[1];
    if (event && ts.isStringLiteral(event) && callback) result.set(event.text, callback);
  }
  return result;
}
function handler(handlers, name) {
  const node = handlers.get(name);
  if (!node) fail(`missing ${name} registration`);
  return node;
}
function requireCall(node, name, label) {
  if (calls(node, name).length === 0) fail(label);
}
function requirePropertyAccess(node, receiver, property, label) {
  const match = children(node, current => ts.isPropertyAccessExpression(current) && ts.isIdentifier(current.expression) &&
    current.expression.text === receiver && current.name.text === property);
  if (match.length === 0) fail(label);
}
function variable(pi, name, initializerKind, label) {
  const match = children(pi, node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer && initializerKind(node.initializer));
  if (match.length === 0) fail(label);
}
function mapOrSetAccess(node, name, method, label) {
  const match = children(node, current => ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression) &&
    ts.isIdentifier(current.expression.expression) && current.expression.expression.text === name && current.expression.name.text === method);
  if (match.length === 0) fail(label);
}
function namedFunction(js, name, label) {
  const match = children(js, node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (match.length === 0) fail(label);
}

const pi = ast("adapters/pi.ts", ts.ScriptKind.TS);
const handlers = handlersOf(pi);
for (const name of ["tool_call", "turn_end", "session_compact", "session_compact_failed", "session_shutdown"]) handler(handlers, name);
variable(pi, "compactInFlight", ts.isNewExpression, "session-keyed in-flight state");
variable(pi, "pendingAutoCompactEpoch", ts.isNewExpression, "session-keyed pending epoch state");
const compactInFlight = children(pi, node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "compactInFlight")[0].initializer;
const pending = children(pi, node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "pendingAutoCompactEpoch")[0].initializer;
if (!ts.isNewExpression(compactInFlight) || !ts.isIdentifier(compactInFlight.expression) || compactInFlight.expression.text !== "Set") fail("in-flight state is not a Set");
if (!ts.isNewExpression(pending) || !ts.isIdentifier(pending.expression) || pending.expression.text !== "Map") fail("pending state is not a Map");
const compactHandler = handler(handlers, "session_compact");
requireCall(compactHandler, "acknowledgeAutoCompaction", "session_compact acknowledges pending auto compaction");
requireCall(compactHandler, "resetEpoch", "session_compact resets its session");
for (const name of ["session_compact_failed", "session_shutdown"]) requireCall(handler(handlers, name), "clearCompactionState", `${name} clears matching state`);
const turn = handler(handlers, "turn_end");
mapOrSetAccess(turn, "compactInFlight", "has", "turn checks session-owned in-flight state");
mapOrSetAccess(turn, "pendingAutoCompactEpoch", "set", "turn stores session-owned pending epoch");
requireCall(turn, "acknowledgeAutoCompaction", "completion acknowledges the session epoch");
requireCall(turn, "clearCompactionState", "completion and failure clear state");
requirePropertyAccess(turn, "ctx", "compact", "turn invokes compaction");
requireCall(handler(handlers, "tool_call"), "replaceInputInPlace", "tool_call performs fullInput replacement");
requirePropertyAccess(handler(handlers, "turn_end"), "u", "cost", "turn_end reads usage cost");
requireCall(turn, "recordTurnUsage", "turn_end records usage");
requireCall(pi, "acknowledgeAutoCompaction", "one session-keyed acknowledgement function exists");
requireCall(pi, "markCompactionComplete", "acknowledgement records compacted epoch");

const engine = ast("src/engine.mjs", ts.ScriptKind.JS);
for (const name of ["pruneSessionGroups", "evictOldestEntry", "normalizeSnapshot"]) namedFunction(engine, name, `${name} is required`);
const loadSession = children(engine, node => ts.isFunctionDeclaration(node) && node.name?.text === "loadSessionState")[0];
if (!loadSession) fail("loadSessionState is required");
const normalizeCall = calls(loadSession, "normalizeSnapshot")[0];
if (!normalizeCall) fail("loadSessionState normalizes snapshots");
const eventReplay = children(loadSession, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "applyEvent")[0];
if (!eventReplay || normalizeCall.pos > eventReplay.pos) fail("snapshot normalization precedes event replay");
const normalizer = children(engine, node => ts.isFunctionDeclaration(node) && node.name?.text === "normalizeSnapshot")[0];
for (const name of ["residentFiles", "residentQueries", "residentUrls", "recentRefusals", "editedFiles"]) {
  if (children(normalizer, node => ts.isStringLiteral(node) && node.text === name).length === 0) fail(`normalizer structurally defaults ${name}`);
}
if (children(normalizer, node => ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "snapshot" && node.name.text === "stats").length === 0) fail("normalizer structurally defaults stats");
for (const name of ["MAX_SESSIONS_KEPT", "MAX_RESIDENT_FILES", "MAX_EDITED_FILES"]) {
  if (children(engine, node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name).length === 0) fail(`${name} bound is required`);
}
if (children(engine, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "evictOldestEntry" && ts.isPropertyAccessExpression(node.arguments[0]) && ts.isIdentifier(node.arguments[0].expression) && node.arguments[0].expression.text === "state" && ts.isIdentifier(node.arguments[0].name) && node.arguments[0].name.text === "residentFiles").length === 0) fail("bounded resident ledger eviction");
if (children(engine, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "evictOldestEntry" && ts.isPropertyAccessExpression(node.arguments[0]) && ts.isIdentifier(node.arguments[0].expression) && node.arguments[0].expression.text === "state" && ts.isIdentifier(node.arguments[0].name) && node.arguments[0].name.text === "editedFiles").length === 0) fail("bounded edit ledger eviction");
if (children(normalizer, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "evictOldestEntry" && ts.isPropertyAccessExpression(node.arguments[0]) && ts.isIdentifier(node.arguments[0].expression) && node.arguments[0].expression.text === "snapshot" && ts.isIdentifier(node.arguments[0].name) && node.arguments[0].name.text === "residentFiles").length === 0) fail("normalizer bounds restored resident ledger");
if (children(normalizer, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "evictOldestEntry" && ts.isPropertyAccessExpression(node.arguments[0]) && ts.isIdentifier(node.arguments[0].expression) && node.arguments[0].expression.text === "snapshot" && ts.isIdentifier(node.arguments[0].name) && node.arguments[0].name.text === "editedFiles").length === 0) fail("normalizer bounds restored edit ledger");
if (children(normalizer, node => ts.isIdentifier(node) && node.text === "removeResidentFile").length === 0) fail("normalizer accounts for evicted restored residents");
const residentAccounting = children(engine, node => ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "accounting");
if (residentAccounting.length === 0) fail("resident insertion stores accounting classification");
const removalFunction = children(engine, node => ts.isFunctionDeclaration(node) && node.name?.text === "removeResidentFile")[0];
if (!removalFunction || children(removalFunction, node => ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "resident" && node.name.text === "accounting").length === 0) fail("resident removal reads accounting classification");
if (!removalFunction || children(removalFunction, node => ts.isIfStatement(node) && children(node.expression, current => ts.isIdentifier(current) && current.text === "accounting").length > 0).length === 0) fail("resident removal branches on accounting classification");
if (children(pi, node => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "getSessionFile").length === 0) fail("session fallback reads manager identity");
if (children(pi, node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "randomUUID").length === 0) fail("adapter instance nonce");
const pkg = JSON.parse(source("package.json"));
if (pkg.version !== "1.1.1") fail("package release invariant");
const requiredPackageFiles = ["README.md", "LICENSE", "package.json", "install.mjs", "src", "adapters", "hooks", "hooks.json", "plugin.json", ".claude-plugin"];
if (!Array.isArray(pkg.files) || pkg.files.length !== requiredPackageFiles.length || requiredPackageFiles.some((file, index) => pkg.files[index] !== file)) fail("package allowlist must contain the required distributable shape");
for (const excluded of [".pi", "scripts", "package-lock.json", "node_modules"]) {
  if (pkg.files.includes(excluded)) fail(`package allowlist includes local artifact ${excluded}`);
}
console.log("AST structural checks passed: session-owned compaction lifecycle, handler relationships, safe input replacement, cost flow, and bounded state.");
