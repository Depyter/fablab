// AST-based context-boundary guard helpers and adversarial fixtures.
//
// The production context-boundary test uses these scanners instead of regex
// matching so quote styles, template literals, aliases, destructuring and
// dynamic table expressions are analyzed with the TypeScript compiler.
import ts from "typescript";

export const TABLE_ACCESS_METHODS = new Set([
  "query",
  "insert",
  "patch",
  "delete",
  "get",
  "replace",
]);

export interface TableAccess {
  file: string;
  line: number;
  method: string;
  table: string;
  dynamic: boolean;
  system: boolean;
  expression?: string;
}

export interface DbUsage {
  file: string;
  line: number;
  kind: string;
  detail: string;
}

export interface DynamicDbAccess {
  file: string;
  line: number;
  detail: string;
}

/** Hard ceiling for a statically proved `.take(n)` literal/constant bound. */
export const MAX_PROVED_TAKE_BOUND = 10000;

export type TakeBoundCategory =
  | "literal"
  | "constant"
  | "math-min"
  | "resolver-validated"
  | "validated"
  | "derived"
  | "unproved"
  | "huge";

export interface TakeBoundClassification {
  category: TakeBoundCategory;
  /** Proved numeric cap when statically known (literal/constant/Math.min). */
  value?: number;
  text: string;
}

export interface TakeCallInfo {
  line: number;
  argumentText: string;
  bound: TakeBoundClassification;
}

export interface QueryChain {
  file: string;
  line: number;
  offset: number;
  table: string;
  enclosingFunction: string;
  methods: string[];
  indexNames: string[];
  /** `.take(...)` calls seen inline in this chain, with bound classification. */
  takeBounds?: TakeCallInfo[];
  /** Variable this chain was assigned to, when directly assigned. */
  assignedTo?: string;
}

export interface QueryTerminal {
  file: string;
  line: number;
  table: string;
  enclosingFunction: string;
  kind:
    | "collect"
    | "take"
    | "first"
    | "unique"
    | "paginate"
    | "iterate"
    | "await";
  indexNames: string[];
  methods: string[];
  /** Builder variable the terminal was invoked through, when aliased. */
  viaVariable?: string;
  argumentText?: string;
  bound?: TakeBoundClassification;
  /** Synthetic `.take(...)` calls earlier in the same resolved chain. */
  priorTakes: TakeCallInfo[];
  wrappedInAssertBoundedRows: boolean;
}

export interface StorageUsage {
  file: string;
  line: number;
  kind: string;
  detail: string;
}

export interface TableIndexUse {
  file: string;
  line: number;
  table: string;
  indexName: string;
}

export interface IndexReference {
  file: string;
  line: number;
  name: string;
  dynamic: boolean;
  expression?: string;
}

export interface SourceAnalysis {
  file: string;
  tableAccesses: TableAccess[];
  dbUsages: DbUsage[];
  dynamicDbAccesses: DynamicDbAccess[];
  queryChains: QueryChain[];
  indexReferences: IndexReference[];
  queryTerminals: QueryTerminal[];
  storageUsages: StorageUsage[];
  tableIndexUses: TableIndexUse[];
}

export interface AnalyzeSourceOptions {
  /**
   * Cross-file numeric constants keyed `${repoRelativeFile}#${exportedName}`,
   * used to prove `.take(MAX_CONST)` / `.take(MAX_CONST + 1)` bounds for
   * imported constants. Build with {@link extractTopLevelNumericConstants}.
   */
  externalNumericConstants?: ReadonlyMap<string, number>;
}

interface QueryBuilderState {
  table: string;
  indexNames: string[];
  methods: string[];
  takes: TakeCallInfo[];
}

const QUERY_TERMINAL_METHODS = new Set([
  "collect",
  "take",
  "first",
  "unique",
  "paginate",
]);

interface Scope {
  parent: Scope | null;
  dbAliases: Set<string>;
  storageAliases: Set<string>;
  queryBuilders: Map<string, QueryBuilderState>;
  numericVars: Map<string, ts.Expression>;
  /**
   * Flow-sensitive validated bounds keyed by normalized expression text
   * (`limit`, `args.limit`, ...). A `null` entry invalidates an outer
   * validation after reassignment.
   */
  validatedBounds: Map<string, TakeBoundClassification | null>;
}

function createScope(parent: Scope | null): Scope {
  return {
    parent,
    dbAliases: new Set(),
    storageAliases: new Set(),
    queryBuilders: new Map(),
    numericVars: new Map(),
    validatedBounds: new Map(),
  };
}

function lookupValidatedBound(
  scope: Scope,
  key: string,
): TakeBoundClassification | undefined {
  let current: Scope | null = scope;
  while (current !== null) {
    if (current.validatedBounds.has(key)) {
      return current.validatedBounds.get(key) ?? undefined;
    }
    current = current.parent;
  }
  return undefined;
}

function scopeHasDbAlias(scope: Scope, name: string): boolean {
  let current: Scope | null = scope;
  while (current !== null) {
    if (current.dbAliases.has(name)) return true;
    current = current.parent;
  }
  return false;
}

function scopeHasStorageAlias(scope: Scope, name: string): boolean {
  let current: Scope | null = scope;
  while (current !== null) {
    if (current.storageAliases.has(name)) return true;
    current = current.parent;
  }
  return false;
}

function lookupQueryBuilder(
  scope: Scope,
  name: string,
): QueryBuilderState | undefined {
  let current: Scope | null = scope;
  while (current !== null) {
    const found = current.queryBuilders.get(name);
    if (found !== undefined) return found;
    current = current.parent;
  }
  return undefined;
}

function lookupNumericVar(
  scope: Scope,
  name: string,
): ts.Expression | undefined {
  let current: Scope | null = scope;
  while (current !== null) {
    const found = current.numericVars.get(name);
    if (found !== undefined) return found;
    current = current.parent;
  }
  return undefined;
}

function addStorageAlias(scope: Scope, name: string): void {
  if (name.length > 0) scope.storageAliases.add(name);
}

/** Numeric literal value of an (optionally negated/parenthesized) literal. */
function numericLiteralValue(
  expression: ts.Expression | undefined,
): number | null {
  if (expression === undefined) return null;
  const node = unwrapExpression(expression);
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text.replace(/_/g, ""));
    return Number.isFinite(value) ? value : null;
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(node.operand)
  ) {
    const value = Number(node.operand.text.replace(/_/g, ""));
    return Number.isFinite(value) ? -value : null;
  }
  return null;
}

/**
 * Module-level `const NAME = <numeric literal>` declarations in a source
 * file, keyed by exported/local binding name.
 */
export function extractTopLevelNumericConstants(
  source: string,
  file = "input.ts",
): Map<string, number> {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const constants = new Map<string, number>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      const value = numericLiteralValue(declaration.initializer);
      if (value !== null) constants.set(declaration.name.text, value);
    }
  }
  return constants;
}

/** Resolve a relative module specifier to a repo-relative target path. */
function resolveRelativeSpecifier(
  fromFile: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const parts = fromFile.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "." || segment === "") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  let target = parts.join("/");
  target = target.replace(/\.(?:[cm]?[jt]sx?)$/, "");
  target = target.replace(/\/index$/, "");
  return target;
}

export function tableIndexKey(table: string, indexName: string): string {
  return `${table}.${indexName}`;
}

function addDbAlias(scope: Scope, name: string): void {
  if (name.length > 0) scope.dbAliases.add(name);
}

type WrapperExpression =
  | ts.ParenthesizedExpression
  | ts.AsExpression
  | ts.NonNullExpression
  | ts.SatisfiesExpression
  | ts.TypeAssertion;

function isWrapperExpression(node: ts.Node): node is WrapperExpression {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  );
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (isWrapperExpression(current)) {
    current = current.expression;
  }
  return current;
}

function literalText(expression: ts.Expression | undefined): string | null {
  if (expression === undefined) return null;
  const node = unwrapExpression(expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function propertyNameText(name: ts.PropertyName | undefined): string | null {
  if (name === undefined) return null;
  if (
    ts.isIdentifier(name) ||
    ts.isPrivateIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) return literalText(name.expression);
  return null;
}

function isFunctionWithBody(
  node: ts.Node,
): node is
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

interface ResolvedChain {
  table: string;
  indexNames: string[];
  methods: string[];
  takes: TakeCallInfo[];
  rootKind: "db-query" | "variable";
  variableName?: string;
  /** Outermost builder method in the expression, when it is a call chain. */
  outermostMethod?: string;
  line: number;
}

class SourceAnalyzer {
  private readonly sourceFile: ts.SourceFile;
  private readonly tableAccesses: TableAccess[] = [];
  private readonly dbUsages: DbUsage[] = [];
  private readonly dynamicDbAccesses: DynamicDbAccess[] = [];
  private readonly queryChains: QueryChain[] = [];
  private readonly indexReferences: IndexReference[] = [];
  private readonly queryTerminals: QueryTerminal[] = [];
  private readonly storageUsages: StorageUsage[] = [];
  private readonly tableIndexUses: TableIndexUse[] = [];
  private readonly topLevelNumericConstants = new Map<string, number>();
  /** Local import binding name -> `${targetFile}#${importedName}`. */
  private readonly importNumericBindings = new Map<string, string>();
  /**
   * Same-file caller proofs keyed `${functionName}#${param}.${property}`:
   * a non-exported function declaration whose every in-file call site
   * passes a file-level-provable small bound for that object property, and
   * whose name is never referenced as a value.
   */
  private readonly helperArgBounds = new Map<string, TakeBoundClassification>();

  constructor(
    source: string,
    private readonly file: string,
    private readonly options: AnalyzeSourceOptions = {},
  ) {
    this.sourceFile = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    for (const statement of this.sourceFile.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name)) continue;
          const value = numericLiteralValue(declaration.initializer);
          if (value !== null) {
            this.topLevelNumericConstants.set(declaration.name.text, value);
          }
        }
      }
      if (ts.isImportDeclaration(statement)) {
        const specifier = ts.isStringLiteralLike(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : null;
        const namedBindings = statement.importClause?.namedBindings;
        if (
          specifier === null ||
          namedBindings === undefined ||
          !ts.isNamedImports(namedBindings)
        ) {
          continue;
        }
        const target = resolveRelativeSpecifier(file, specifier);
        if (target === null) continue;
        for (const element of namedBindings.elements) {
          const importedName = (element.propertyName ?? element.name).text;
          this.importNumericBindings.set(
            element.name.text,
            `${target}#${importedName}`,
          );
        }
      }
    }
    this.collectHelperArgBounds();
  }

  /** File-level bound proof for call-site arguments (no scope tracking). */
  private proveFileLevelBound(
    expression: ts.Expression,
    depth = 0,
  ): { value?: number; huge: boolean } | undefined {
    if (depth > 8) return undefined;
    const node = unwrapExpression(expression);
    const literal = numericLiteralValue(node);
    if (literal !== null) {
      return { value: literal, huge: literal > MAX_PROVED_TAKE_BOUND };
    }
    if (ts.isIdentifier(node)) {
      const moduleConstant = this.topLevelNumericConstants.get(node.text);
      if (moduleConstant !== undefined) {
        return {
          value: moduleConstant,
          huge: moduleConstant > MAX_PROVED_TAKE_BOUND,
        };
      }
      const importedKey = this.importNumericBindings.get(node.text);
      const external = this.options.externalNumericConstants;
      if (external !== undefined) {
        const direct =
          importedKey !== undefined ? external.get(importedKey) : undefined;
        if (direct !== undefined) {
          return { value: direct, huge: direct > MAX_PROVED_TAKE_BOUND };
        }
        const suffix = `#${node.text}`;
        const values = new Set<number>();
        for (const [key, value] of external) {
          if (key.endsWith(suffix)) values.add(value);
        }
        if (values.size === 1) {
          const value = [...values][0] as number;
          return { value, huge: value > MAX_PROVED_TAKE_BOUND };
        }
      }
      return undefined;
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op !== ts.SyntaxKind.PlusToken && op !== ts.SyntaxKind.MinusToken) {
        return undefined;
      }
      const sign = op === ts.SyntaxKind.PlusToken ? 1 : -1;
      const rightLiteral = numericLiteralValue(node.right);
      if (rightLiteral !== null) {
        const left = this.proveFileLevelBound(node.left, depth + 1);
        if (left === undefined) return undefined;
        if (left.huge) return left;
        return {
          value:
            left.value !== undefined
              ? left.value + sign * rightLiteral
              : undefined,
          huge: false,
        };
      }
      const leftLiteral = numericLiteralValue(node.left);
      if (leftLiteral !== null && op === ts.SyntaxKind.PlusToken) {
        const right = this.proveFileLevelBound(node.right, depth + 1);
        if (right === undefined) return undefined;
        if (right.huge) return right;
        return {
          value:
            right.value !== undefined ? leftLiteral + right.value : undefined,
          huge: false,
        };
      }
      return undefined;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.name) &&
        callee.name.text === "min" &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Math"
      ) {
        const caps: number[] = [];
        let anySmall = false;
        for (const argument of node.arguments) {
          const bound = this.proveFileLevelBound(argument, depth + 1);
          if (bound !== undefined && !bound.huge) {
            anySmall = true;
            if (bound.value !== undefined) caps.push(bound.value);
          }
        }
        return anySmall
          ? {
              value: caps.length > 0 ? Math.min(...caps) : undefined,
              huge: false,
            }
          : undefined;
      }
      return undefined;
    }
    if (ts.isConditionalExpression(node)) {
      const whenTrue = this.proveFileLevelBound(node.whenTrue, depth + 1);
      const whenFalse = this.proveFileLevelBound(node.whenFalse, depth + 1);
      if (whenTrue === undefined || whenFalse === undefined) return undefined;
      if (whenTrue.huge || whenFalse.huge) return { huge: true };
      return { huge: false };
    }
    return undefined;
  }

  private collectHelperArgBounds(): void {
    const functions = new Map<
      string,
      { node: ts.FunctionDeclaration; exported: boolean }
    >();
    const duplicateNames = new Set<string>();
    const collectFunctions = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
        const name = node.name.text;
        if (functions.has(name)) duplicateNames.add(name);
        functions.set(name, {
          node,
          exported:
            node.modifiers?.some(
              (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
            ) ?? false,
        });
      }
      ts.forEachChild(node, collectFunctions);
    };
    collectFunctions(this.sourceFile);
    if (functions.size === 0) return;

    const referencedAsValue = new Set<string>();
    const calledNames = new Set<string>();
    const poisonedParams = new Set<string>();
    const callArgExprs = new Map<string, ts.Expression[]>();
    const recordCallArg = (key: string, expr: ts.Expression): void => {
      const list = callArgExprs.get(key);
      if (list === undefined) callArgExprs.set(key, [expr]);
      else list.push(expr);
    };
    const collectCalls = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        const isDeclName =
          parent !== undefined &&
          ts.isFunctionDeclaration(parent) &&
          parent.name === node;
        const isCallee =
          parent !== undefined &&
          ts.isCallExpression(parent) &&
          unwrapExpression(parent.expression) === node;
        if (functions.has(node.text) && !isDeclName && !isCallee) {
          referencedAsValue.add(node.text);
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpression(node.expression);
        if (ts.isIdentifier(callee)) {
          const decl = functions.get(callee.text);
          if (decl !== undefined && !decl.exported) {
            calledNames.add(callee.text);
            decl.node.parameters.forEach((parameter, index) => {
              if (!ts.isIdentifier(parameter.name)) return;
              const paramName = parameter.name.text;
              const argument = node.arguments[index];
              if (argument === undefined) {
                poisonedParams.add(`${callee.text}#${paramName}`);
                return;
              }
              const argNode = unwrapExpression(argument);
              if (!ts.isObjectLiteralExpression(argNode)) {
                poisonedParams.add(`${callee.text}#${paramName}`);
                return;
              }
              for (const property of argNode.properties) {
                if (ts.isPropertyAssignment(property)) {
                  const prop = propertyNameText(property.name);
                  if (prop !== null) {
                    recordCallArg(
                      `${callee.text}#${paramName}.${prop}`,
                      property.initializer,
                    );
                  }
                } else if (ts.isShorthandPropertyAssignment(property)) {
                  recordCallArg(
                    `${callee.text}#${paramName}.${property.name.text}`,
                    property.name,
                  );
                } else {
                  poisonedParams.add(`${callee.text}#${paramName}`);
                }
              }
            });
          }
        }
      }
      ts.forEachChild(node, collectCalls);
    };
    collectCalls(this.sourceFile);

    for (const [key, exprs] of callArgExprs) {
      const hash = key.indexOf("#");
      const fnName = key.slice(0, hash);
      const paramAndProp = key.slice(hash + 1);
      const paramName = paramAndProp.slice(0, paramAndProp.indexOf("."));
      if (
        duplicateNames.has(fnName) ||
        referencedAsValue.has(fnName) ||
        !calledNames.has(fnName) ||
        poisonedParams.has(`${fnName}#${paramName}`)
      ) {
        continue;
      }
      let classification: TakeBoundClassification | undefined;
      let disqualified = false;
      for (const expr of exprs) {
        const proved = this.proveFileLevelBound(expr);
        if (proved === undefined) {
          disqualified = true;
          break;
        }
        if (proved.huge) {
          classification = {
            category: "huge",
            value: proved.value,
            text: key,
          };
          break;
        }
        classification = {
          category: "constant",
          value: proved.value,
          text: key,
        };
      }
      if (!disqualified && classification !== undefined) {
        this.helperArgBounds.set(key, classification);
      }
    }
  }

  analyze(): SourceAnalysis {
    const rootScope = createScope(null);
    this.visit(this.sourceFile, rootScope);
    return {
      file: this.file,
      tableAccesses: this.tableAccesses,
      dbUsages: this.dbUsages,
      dynamicDbAccesses: this.dynamicDbAccesses,
      queryChains: this.queryChains,
      indexReferences: this.indexReferences,
      queryTerminals: this.queryTerminals,
      storageUsages: this.storageUsages,
      tableIndexUses: this.tableIndexUses,
    };
  }

  private recordStorageUsage(
    node: ts.Node,
    kind: string,
    detail: string,
  ): void {
    this.storageUsages.push({
      file: this.file,
      line: this.lineOf(node),
      kind,
      detail,
    });
  }

  private isStorageExpression(
    expression: ts.Expression | undefined,
    scope: Scope,
  ): boolean {
    if (expression === undefined) return false;
    const node = unwrapExpression(expression);
    if (ts.isPropertyAccessExpression(node)) {
      return (
        ts.isIdentifier(node.name) &&
        node.name.text === "storage" &&
        ts.isIdentifier(unwrapExpression(node.expression))
      );
    }
    if (ts.isElementAccessExpression(node)) {
      return (
        literalText(node.argumentExpression) === "storage" &&
        ts.isIdentifier(unwrapExpression(node.expression))
      );
    }
    if (ts.isIdentifier(node)) {
      return node.text === "storage" || scopeHasStorageAlias(scope, node.text);
    }
    return false;
  }

  /**
   * Classify a `.take(...)` bound expression. Proved categories:
   * - `literal`: numeric literal <= {@link MAX_PROVED_TAKE_BOUND}
   * - `constant`: local/module/imported numeric constant <= bound
   * - `math-min`: `Math.min(...)` with a proved <= bound argument
   * - `resolver-validated`: call to a `resolve*Limit(...)` helper (the
   *   codebase convention for helpers that validate an integer range and
   *   throw outside it; name-pattern heuristic, see adversarial fixtures)
   * - `validated`: the identifier/member was range-validated earlier in the
   *   same function scope by an `X > CAP` throw-guard or an
   *   `assertLimit(X[, CAP])` statement, with no reassignment since
   * - `constant` (helper): the member is `args.<prop>` of a non-exported
   *   same-file function whose every in-file call site passes a
   *   file-level-provable small bound for `<prop>` (batch-size constants)
   *   and whose name is never referenced as a value
   * - `derived`: proved bound +/- literal, count subtraction from a proved
   *   bound, or a conditional whose branches are all proved
   * `huge` is a proved bound > {@link MAX_PROVED_TAKE_BOUND} (or derived
   * from one); everything else (parameters, `args.limit`, arbitrary calls)
   * is `unproved`.
   */
  private proveTakeBound(
    expression: ts.Expression | undefined,
    scope: Scope,
    depth = 0,
  ): TakeBoundClassification {
    if (expression === undefined) {
      return { category: "unproved", text: "<missing>" };
    }
    const text = expression
      .getText(this.sourceFile)
      .replace(/\s+/g, " ")
      .slice(0, 80);
    const unproved = (): TakeBoundClassification => ({
      category: "unproved",
      text,
    });
    const fromValue = (value: number, category: TakeBoundCategory) =>
      value <= MAX_PROVED_TAKE_BOUND
        ? { category, value, text }
        : { category: "huge" as const, value, text };
    const node = unwrapExpression(expression);
    const literal = numericLiteralValue(node);
    if (literal !== null) return fromValue(literal, "literal");
    if (depth > 8) return unproved();
    if (ts.isIdentifier(node)) {
      const localInit = lookupNumericVar(scope, node.text);
      if (localInit !== undefined) {
        const inner = this.proveTakeBound(localInit, scope, depth + 1);
        if (inner.category !== "unproved") return { ...inner, text };
        const validated = lookupValidatedBound(scope, node.text);
        if (validated !== undefined) return { ...validated, text };
        return { ...inner, text };
      }
      const validated = lookupValidatedBound(scope, node.text);
      if (validated !== undefined) return { ...validated, text };
      const moduleConstant = this.topLevelNumericConstants.get(node.text);
      if (moduleConstant !== undefined) {
        return fromValue(moduleConstant, "constant");
      }
      const importedKey = this.importNumericBindings.get(node.text);
      const external = this.options.externalNumericConstants;
      if (external !== undefined) {
        const direct =
          importedKey !== undefined ? external.get(importedKey) : undefined;
        if (direct !== undefined) return fromValue(direct, "constant");
        // Barrel re-exports (`service.ts` -> `service/<file>`) hide the
        // defining file; fall back to a unique-by-value name lookup.
        const suffix = `#${node.text}`;
        const values = new Set<number>();
        for (const [key, value] of external) {
          if (key.endsWith(suffix)) values.add(value);
        }
        if (values.size === 1) {
          return fromValue([...values][0] as number, "constant");
        }
      }
      return unproved();
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.MinusToken) {
        const sign = op === ts.SyntaxKind.PlusToken ? 1 : -1;
        const rightLiteral = numericLiteralValue(node.right);
        if (rightLiteral !== null) {
          const left = this.proveTakeBound(node.left, scope, depth + 1);
          if (left.category === "huge") {
            return { category: "huge", value: left.value, text };
          }
          if (left.category !== "unproved") {
            return {
              category: "derived",
              value:
                left.value !== undefined
                  ? left.value + sign * rightLiteral
                  : undefined,
              text,
            };
          }
          return unproved();
        }
        const leftLiteral = numericLiteralValue(node.left);
        if (leftLiteral !== null && op === ts.SyntaxKind.PlusToken) {
          const right = this.proveTakeBound(node.right, scope, depth + 1);
          if (right.category === "huge") {
            return { category: "huge", value: right.value, text };
          }
          if (right.category !== "unproved") {
            return {
              category: "derived",
              value:
                right.value !== undefined
                  ? leftLiteral + right.value
                  : undefined,
              text,
            };
          }
        }
        // Count subtraction from a proved bound: `limit - rows.length`,
        // `limit - removed`. The subtrahend is a count/length by the
        // codebase convention for these scan-limit helpers.
        if (op === ts.SyntaxKind.MinusToken) {
          const left = this.proveTakeBound(node.left, scope, depth + 1);
          if (left.category === "huge") {
            return { category: "huge", value: left.value, text };
          }
          if (left.category !== "unproved") {
            const right = unwrapExpression(node.right);
            const isCount =
              ts.isIdentifier(right) ||
              (ts.isPropertyAccessExpression(right) &&
                ts.isIdentifier(right.name) &&
                right.name.text === "length");
            if (
              isCount ||
              this.proveTakeBound(node.right, scope, depth + 1).category !==
                "unproved"
            ) {
              return { category: "derived", value: left.value, text };
            }
          }
        }
        return unproved();
      }
      if (op === ts.SyntaxKind.QuestionQuestionToken) {
        const left = this.proveTakeBound(node.left, scope, depth + 1);
        const right = this.proveTakeBound(node.right, scope, depth + 1);
        if (left.category !== "unproved" && right.category !== "unproved") {
          if (left.category === "huge" || right.category === "huge") {
            return { category: "unproved", text };
          }
          return { category: "derived", text };
        }
        return unproved();
      }
      return unproved();
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.name) &&
        callee.name.text === "min" &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Math"
      ) {
        const caps: number[] = [];
        let anyProved = false;
        for (const argument of node.arguments) {
          const bound = this.proveTakeBound(argument, scope, depth + 1);
          if (bound.category !== "unproved" && bound.category !== "huge") {
            anyProved = true;
            if (bound.value !== undefined) caps.push(bound.value);
          }
        }
        if (anyProved) {
          return {
            category: "math-min",
            value: caps.length > 0 ? Math.min(...caps) : undefined,
            text,
          };
        }
        return unproved();
      }
      if (ts.isIdentifier(callee) && /^resolve\w*Limit$/.test(callee.text)) {
        return { category: "resolver-validated", text };
      }
      return unproved();
    }
    if (ts.isConditionalExpression(node)) {
      const whenTrue = this.proveTakeBound(node.whenTrue, scope, depth + 1);
      const whenFalse = this.proveTakeBound(node.whenFalse, scope, depth + 1);
      if (
        whenTrue.category !== "unproved" &&
        whenFalse.category !== "unproved" &&
        whenTrue.category !== "huge" &&
        whenFalse.category !== "huge"
      ) {
        return { category: "derived", text };
      }
      if (whenTrue.category === "huge" || whenFalse.category === "huge") {
        // One proved-small branch still needs the other branch proved.
        return unproved();
      }
      return unproved();
    }
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const validated = lookupValidatedBound(scope, this.exprKey(node));
      if (validated !== undefined) return { ...validated, text };
      // Same-file private-helper proof: every in-file caller passes a
      // file-level-provable bound for this args property (see
      // collectHelperArgBounds). Exported helpers never qualify.
      const helperBound = this.helperArgBounds.get(
        `${this.enclosingFunctionName(node)}#${this.exprKey(node)}`,
      );
      if (helperBound !== undefined) return { ...helperBound, text };
    }
    return unproved();
  }

  private exprKey(expression: ts.Expression): string {
    return unwrapExpression(expression)
      .getText(this.sourceFile)
      .replace(/\s+/g, "");
  }

  private containsTopLevelThrow(node: ts.Statement): boolean {
    if (ts.isThrowStatement(node)) return true;
    if (ts.isBlock(node)) {
      return node.statements.some((statement) =>
        ts.isThrowStatement(statement),
      );
    }
    return false;
  }

  /**
   * Detect an upper-bound throw-guard in an `if` condition: a top-level
   * `||` component (or the whole condition) of the form `X > CAP`,
   * `X >= CAP`, or reversed `CAP < X`, where the consequent definitely
   * throws. Returns the validated expression key and its classification.
   */
  private validationFromIf(
    node: ts.IfStatement,
    scope: Scope,
  ): { key: string; classification: TakeBoundClassification } | null {
    if (!this.containsTopLevelThrow(node.thenStatement)) return null;
    const components: ts.Expression[] = [];
    const flatten = (expr: ts.Expression): void => {
      const unwrapped = unwrapExpression(expr);
      if (
        ts.isBinaryExpression(unwrapped) &&
        unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken
      ) {
        flatten(unwrapped.left);
        flatten(unwrapped.right);
        return;
      }
      components.push(unwrapped);
    };
    flatten(node.expression);
    for (const component of components) {
      if (!ts.isBinaryExpression(component)) continue;
      const op = component.operatorToken.kind;
      let subject: ts.Expression | undefined;
      let cap: ts.Expression | undefined;
      if (
        op === ts.SyntaxKind.GreaterThanToken ||
        op === ts.SyntaxKind.GreaterThanEqualsToken
      ) {
        subject = component.left;
        cap = component.right;
      } else if (
        op === ts.SyntaxKind.LessThanToken ||
        op === ts.SyntaxKind.LessThanEqualsToken
      ) {
        subject = component.right;
        cap = component.left;
      }
      if (subject === undefined || cap === undefined) continue;
      const subjectNode = unwrapExpression(subject);
      if (
        !ts.isIdentifier(subjectNode) &&
        !ts.isPropertyAccessExpression(subjectNode) &&
        !ts.isElementAccessExpression(subjectNode)
      ) {
        continue;
      }
      const capBound = this.proveTakeBound(cap, scope);
      if (capBound.category === "unproved") continue;
      return {
        key: this.exprKey(subjectNode),
        classification:
          capBound.category === "huge"
            ? {
                category: "huge",
                value: capBound.value,
                text: capBound.text,
              }
            : {
                category: "validated",
                value: capBound.value,
                text: capBound.text,
              },
      };
    }
    return null;
  }

  /**
   * Resolve a query-builder expression to its root `db.query(...)` chain or
   * to a tracked builder variable, collecting builder methods, index names
   * and synthetic `.take(...)` calls along the way. Returns null for
   * terminal results (awaited calls), non-query receivers and untracked
   * identifiers (e.g. builders passed in as parameters).
   */
  private resolveChainExpression(
    expression: ts.Expression,
    scope: Scope,
  ): ResolvedChain | null {
    const segments: Array<{ method: string; call: ts.CallExpression }> = [];
    let current: ts.Expression = unwrapExpression(expression);
    let rootQueryCall: ts.CallExpression | undefined;
    while (ts.isCallExpression(current)) {
      const callee = unwrapExpression(current.expression);
      let receiver: ts.Expression | undefined;
      let methodName: string | null = null;
      if (ts.isPropertyAccessExpression(callee)) {
        receiver = callee.expression;
        if (ts.isIdentifier(callee.name)) methodName = callee.name.text;
      } else if (ts.isElementAccessExpression(callee)) {
        receiver = callee.expression;
        methodName = literalText(callee.argumentExpression);
      }
      if (receiver === undefined || methodName === null) break;
      if (methodName === "query" && this.isDbExpression(receiver, scope)) {
        rootQueryCall = current;
        break;
      }
      segments.unshift({ method: methodName, call: current });
      current = unwrapExpression(receiver);
    }
    const collectSegments = (
      segmentList: Array<{ method: string; call: ts.CallExpression }>,
    ) => {
      const indexNames: string[] = [];
      const takes: TakeCallInfo[] = [];
      for (const segment of segmentList) {
        if (
          segment.method === "withIndex" ||
          segment.method === "withSearchIndex"
        ) {
          const literal = literalText(segment.call.arguments[0]);
          if (literal !== null) indexNames.push(literal);
        }
        if (segment.method === "take") {
          takes.push({
            line: this.lineOf(segment.call),
            argumentText: (
              segment.call.arguments[0]?.getText(this.sourceFile) ?? ""
            )
              .replace(/\s+/g, " ")
              .slice(0, 80),
            bound: this.proveTakeBound(segment.call.arguments[0], scope),
          });
        }
      }
      return { indexNames, takes };
    };
    if (rootQueryCall !== undefined) {
      const { indexNames, takes } = collectSegments(segments);
      return {
        table: literalText(rootQueryCall.arguments[0]) ?? "",
        indexNames,
        methods: segments.map((segment) => segment.method),
        takes,
        rootKind: "db-query",
        // Segments are stored root-to-leaf; the outermost (top) call is last.
        outermostMethod: segments[segments.length - 1]?.method,
        line: this.lineOf(rootQueryCall),
      };
    }
    if (ts.isIdentifier(current)) {
      const base = lookupQueryBuilder(scope, current.text);
      if (base === undefined) return null;
      const { indexNames, takes } = collectSegments(segments);
      return {
        table: base.table,
        indexNames: [...base.indexNames, ...indexNames],
        methods: [...base.methods, ...segments.map((s) => s.method)],
        takes: [...base.takes, ...takes],
        rootKind: "variable",
        variableName: current.text,
        outermostMethod: segments[segments.length - 1]?.method,
        line: this.lineOf(current),
      };
    }
    return null;
  }

  private registerQueryBuilder(
    name: string,
    resolved: ResolvedChain,
    scope: Scope,
    node: ts.Node,
  ): void {
    scope.queryBuilders.set(name, {
      table: resolved.table,
      indexNames: [...resolved.indexNames],
      methods: [...resolved.methods],
      takes: [...resolved.takes],
    });
    for (const indexName of resolved.indexNames) {
      this.tableIndexUses.push({
        file: this.file,
        line: this.lineOf(node),
        table: resolved.table,
        indexName,
      });
    }
  }

  private isWrappedInAssertBoundedRows(call: ts.CallExpression): boolean {
    let node: ts.Node = call;
    let parent: ts.Node | undefined = node.parent;
    while (
      parent !== undefined &&
      (ts.isAwaitExpression(parent) || isWrapperExpression(parent))
    ) {
      node = parent;
      parent = parent.parent;
    }
    if (parent === undefined || !ts.isCallExpression(parent)) return false;
    const callee = unwrapExpression(parent.expression);
    return ts.isIdentifier(callee) && callee.text === "assertBoundedRows";
  }

  private lineOf(node: ts.Node): number {
    const start = node.getStart(this.sourceFile);
    return this.sourceFile.getLineAndCharacterOfPosition(start).line + 1;
  }

  private recordDbUsage(node: ts.Node, kind: string, detail: string): void {
    this.dbUsages.push({
      file: this.file,
      line: this.lineOf(node),
      kind,
      detail,
    });
  }

  private recordDynamic(node: ts.Node, detail: string): void {
    this.dynamicDbAccesses.push({
      file: this.file,
      line: this.lineOf(node),
      detail,
    });
  }

  private isDbExpression(
    expression: ts.Expression | undefined,
    scope: Scope,
  ): boolean {
    if (expression === undefined) return false;
    const node = unwrapExpression(expression);
    if (ts.isPropertyAccessExpression(node)) {
      return ts.isIdentifier(node.name) && node.name.text === "db";
    }
    if (ts.isElementAccessExpression(node)) {
      return literalText(node.argumentExpression) === "db";
    }
    if (ts.isIdentifier(node)) {
      return node.text === "db" || scopeHasDbAlias(scope, node.text);
    }
    return false;
  }

  private isDbSystemExpression(
    expression: ts.Expression | undefined,
    scope: Scope,
  ): boolean {
    if (expression === undefined) return false;
    const node = unwrapExpression(expression);
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "system"
    ) {
      return this.isDbExpression(node.expression, scope);
    }
    if (
      ts.isElementAccessExpression(node) &&
      literalText(node.argumentExpression) === "system"
    ) {
      return this.isDbExpression(node.expression, scope);
    }
    return false;
  }

  private visit(node: ts.Node, scope: Scope): void {
    if (ts.isTypeNode(node)) return;
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node)
    ) {
      return;
    }
    if (ts.isSourceFile(node)) {
      for (const statement of node.statements) {
        this.visit(statement, scope);
      }
      return;
    }
    if (ts.isBlock(node)) {
      const blockScope = createScope(scope);
      for (const statement of node.statements) {
        this.visit(statement, blockScope);
      }
      return;
    }
    if (isFunctionWithBody(node)) {
      this.visitFunctionLike(node, scope);
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      this.visitVariableDeclaration(node, scope);
      return;
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      this.visitAssignment(node, scope);
      return;
    }
    if (ts.isForOfStatement(node)) {
      const resolved = this.resolveChainExpression(node.expression, scope);
      if (
        resolved !== null &&
        (resolved.outermostMethod === undefined ||
          !QUERY_TERMINAL_METHODS.has(resolved.outermostMethod))
      ) {
        this.queryTerminals.push({
          file: this.file,
          line: this.lineOf(node),
          table: resolved.table,
          enclosingFunction: this.enclosingFunctionName(node),
          kind: "iterate",
          indexNames: [...resolved.indexNames],
          methods: [...resolved.methods],
          viaVariable: resolved.variableName,
          priorTakes: [...resolved.takes],
          wrappedInAssertBoundedRows: false,
        });
      }
      this.visit(node.expression, scope);
      this.visit(node.initializer, scope);
      this.visit(node.statement, scope);
      return;
    }
    if (ts.isAwaitExpression(node)) {
      const resolved = this.resolveChainExpression(node.expression, scope);
      if (
        resolved !== null &&
        (resolved.outermostMethod === undefined ||
          !QUERY_TERMINAL_METHODS.has(resolved.outermostMethod))
      ) {
        this.queryTerminals.push({
          file: this.file,
          line: this.lineOf(node),
          table: resolved.table,
          enclosingFunction: this.enclosingFunctionName(node),
          kind: "await",
          indexNames: [...resolved.indexNames],
          methods: [...resolved.methods],
          viaVariable: resolved.variableName,
          priorTakes: [...resolved.takes],
          wrappedInAssertBoundedRows: false,
        });
      }
      this.visit(node.expression, scope);
      return;
    }
    if (ts.isIfStatement(node)) {
      const validation = this.validationFromIf(node, scope);
      this.visit(node.expression, scope);
      if (validation !== null) {
        scope.validatedBounds.set(validation.key, validation.classification);
      }
      this.visit(node.thenStatement, scope);
      if (node.elseStatement !== undefined) {
        this.visit(node.elseStatement, scope);
      }
      return;
    }
    if (ts.isExpressionStatement(node)) {
      this.visit(node.expression, scope);
      const call = unwrapExpression(node.expression);
      if (ts.isCallExpression(call)) {
        const callee = unwrapExpression(call.expression);
        const calleeName = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee) &&
              ts.isIdentifier(callee.name)
            ? callee.name.text
            : null;
        if (calleeName === "assertLimit" && call.arguments[0] !== undefined) {
          const subject = unwrapExpression(call.arguments[0]);
          if (
            ts.isIdentifier(subject) ||
            ts.isPropertyAccessExpression(subject) ||
            ts.isElementAccessExpression(subject)
          ) {
            const capBound =
              call.arguments[1] !== undefined
                ? this.proveTakeBound(call.arguments[1], scope)
                : undefined;
            scope.validatedBounds.set(
              this.exprKey(subject),
              capBound?.category === "huge"
                ? {
                    category: "huge",
                    value: capBound.value,
                    text: capBound.text,
                  }
                : {
                    category: "validated",
                    value: capBound?.value,
                    text: capBound?.text ?? this.exprKey(subject),
                  },
            );
          }
        }
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      this.visitCallExpression(node, scope);
      return;
    }
    if (ts.isPropertyAccessExpression(node)) {
      this.visitPropertyAccess(node, scope);
      return;
    }
    if (ts.isElementAccessExpression(node)) {
      this.visitElementAccess(node, scope);
      return;
    }
    if (ts.isIdentifier(node)) {
      this.visitIdentifier(node, scope);
      return;
    }
    if (ts.isPropertyAssignment(node)) {
      this.visit(node.initializer, scope);
      return;
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      this.visit(node.name, scope);
      if (node.objectAssignmentInitializer !== undefined) {
        this.visit(node.objectAssignmentInitializer, scope);
      }
      return;
    }
    if (ts.isLabeledStatement(node)) {
      this.visit(node.statement, scope);
      return;
    }
    ts.forEachChild(node, (child) => this.visit(child, scope));
  }

  private visitIdentifier(node: ts.Identifier, scope: Scope): void {
    if (node.text === "db") {
      this.recordDbUsage(node, "db-identifier", 'referenced "db" identifier');
    }
    if (node.text === "storage") {
      this.recordStorageUsage(
        node,
        "storage-identifier",
        'referenced "storage" identifier',
      );
    } else if (scopeHasStorageAlias(scope, node.text)) {
      this.recordStorageUsage(
        node,
        "aliased-storage",
        `referenced storage alias "${node.text}"`,
      );
    }
  }

  private visitPropertyAccess(
    node: ts.PropertyAccessExpression,
    scope: Scope,
  ): void {
    this.visit(node.expression, scope);
    if (ts.isIdentifier(node.name) && node.name.text === "db") {
      this.recordDbUsage(node.name, "direct-property", ".db property access");
    }
    if (
      ts.isIdentifier(node.name) &&
      node.name.text === "storage" &&
      ts.isIdentifier(unwrapExpression(node.expression))
    ) {
      this.recordStorageUsage(
        node.name,
        "direct-storage-property",
        ".storage property access",
      );
    }
  }

  private visitElementAccess(
    node: ts.ElementAccessExpression,
    scope: Scope,
  ): void {
    this.visit(node.expression, scope);
    this.visit(node.argumentExpression, scope);
    const literal = literalText(node.argumentExpression);
    if (literal === "db") {
      this.recordDbUsage(node, "direct-computed-property", '["db"] access');
      return;
    }
    if (
      literal === "storage" &&
      ts.isIdentifier(unwrapExpression(node.expression))
    ) {
      this.recordStorageUsage(
        node,
        "direct-computed-storage",
        '["storage"] access',
      );
      return;
    }
    if (literal === null && this.isDbExpression(node.expression, scope)) {
      this.recordDynamic(
        node,
        `computed db property access via ${node.argumentExpression.getText(this.sourceFile)}`,
      );
    }
    if (literal === null && this.isStorageExpression(node.expression, scope)) {
      this.recordStorageUsage(
        node,
        "dynamic-storage-access",
        `computed storage access via ${node.argumentExpression.getText(this.sourceFile)}`,
      );
    }
  }

  private visitFunctionLike(
    node:
      | ts.FunctionDeclaration
      | ts.FunctionExpression
      | ts.ArrowFunction
      | ts.MethodDeclaration
      | ts.ConstructorDeclaration
      | ts.GetAccessorDeclaration
      | ts.SetAccessorDeclaration,
    outerScope: Scope,
  ): void {
    const functionScope = createScope(outerScope);
    for (const parameter of node.parameters) {
      this.processParameter(parameter, functionScope);
    }
    if (node.body !== undefined) {
      this.visit(node.body, functionScope);
    }
  }

  private processParameter(
    parameter: ts.ParameterDeclaration,
    scope: Scope,
  ): void {
    if (parameter.initializer !== undefined) {
      this.visit(parameter.initializer, scope);
    }
    if (ts.isIdentifier(parameter.name)) {
      if (parameter.name.text === "db") {
        addDbAlias(scope, "db");
        this.recordDbUsage(
          parameter.name,
          "parameter-db",
          'parameter binding named "db"',
        );
      } else if (parameter.name.text === "storage") {
        addStorageAlias(scope, "storage");
        this.recordStorageUsage(
          parameter.name,
          "parameter-storage",
          'parameter binding named "storage"',
        );
      } else if (
        parameter.initializer !== undefined &&
        this.isStorageExpression(parameter.initializer, scope)
      ) {
        addStorageAlias(scope, parameter.name.text);
        this.recordStorageUsage(
          parameter.name,
          "alias",
          `parameter alias "${parameter.name.text}"`,
        );
      } else if (
        parameter.initializer !== undefined &&
        this.isDbExpression(parameter.initializer, scope)
      ) {
        addDbAlias(scope, parameter.name.text);
        this.recordDbUsage(
          parameter.name,
          "alias",
          `parameter alias "${parameter.name.text}"`,
        );
      }
      return;
    }
    this.processBindingPattern(parameter.name, scope, false, "parameter");
  }

  private visitVariableDeclaration(
    declaration: ts.VariableDeclaration,
    scope: Scope,
  ): void {
    if (declaration.initializer !== undefined) {
      this.visit(declaration.initializer, scope);
    }
    const initializerIsDb =
      declaration.initializer !== undefined &&
      this.isDbExpression(declaration.initializer, scope);
    const initializerIsStorage =
      declaration.initializer !== undefined &&
      this.isStorageExpression(declaration.initializer, scope);
    if (ts.isIdentifier(declaration.name)) {
      const name = declaration.name.text;
      if (declaration.initializer !== undefined) {
        scope.numericVars.set(name, declaration.initializer);
        scope.validatedBounds.set(name, null);
        const resolvedBuilder = this.resolveChainExpression(
          declaration.initializer,
          scope,
        );
        if (
          resolvedBuilder !== null &&
          (resolvedBuilder.outermostMethod === undefined ||
            !QUERY_TERMINAL_METHODS.has(resolvedBuilder.outermostMethod))
        ) {
          this.registerQueryBuilder(
            name,
            resolvedBuilder,
            scope,
            declaration.name,
          );
        }
      }
      if (initializerIsDb) {
        addDbAlias(scope, declaration.name.text);
        this.recordDbUsage(
          declaration.name,
          "alias",
          `aliases db as "${declaration.name.text}"`,
        );
      } else if (declaration.name.text === "db") {
        addDbAlias(scope, "db");
        this.recordDbUsage(
          declaration.name,
          "db-declaration",
          'declares identifier "db"',
        );
      }
      if (initializerIsStorage) {
        addStorageAlias(scope, declaration.name.text);
        this.recordStorageUsage(
          declaration.name,
          "alias",
          `aliases storage as "${declaration.name.text}"`,
        );
      } else if (declaration.name.text === "storage") {
        addStorageAlias(scope, "storage");
        this.recordStorageUsage(
          declaration.name,
          "storage-declaration",
          'declares identifier "storage"',
        );
      }
      return;
    }
    this.processBindingPattern(
      declaration.name,
      scope,
      initializerIsDb,
      "variable",
    );
  }

  private processBindingPattern(
    pattern: ts.ObjectBindingPattern | ts.ArrayBindingPattern,
    scope: Scope,
    sourceIsDb: boolean,
    context: "variable" | "parameter" | "assignment",
  ): void {
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const key = ts.isObjectBindingPattern(pattern)
        ? (propertyNameText(element.propertyName) ??
          (ts.isIdentifier(element.name) ? element.name.text : null))
        : null;
      if (element.initializer !== undefined) {
        this.visit(element.initializer, scope);
      }
      if (key === "db") {
        this.markBindingAsDbAlias(
          element.name,
          scope,
          context === "assignment"
            ? "destructuring-assignment"
            : "destructured-db",
          `${context} destructures db`,
        );
        continue;
      }
      if (key === "storage") {
        this.markBindingAsStorageAlias(
          element.name,
          scope,
          context === "assignment"
            ? "destructuring-assignment"
            : "destructured-storage",
          `${context} destructures storage`,
        );
        continue;
      }
      if (sourceIsDb) {
        this.recordDynamic(
          element.name,
          `${context} destructures member "${key ?? "<element>"}" directly from db`,
        );
        this.recordDbUsage(
          element.name,
          "destructured-db-member",
          `${context} destructures member "${key ?? "<element>"}" directly from db`,
        );
        continue;
      }
      if (
        element.initializer !== undefined &&
        this.isDbExpression(element.initializer, scope)
      ) {
        this.markBindingAsDbAlias(
          element.name,
          scope,
          "alias",
          `${context} default aliases db`,
        );
        continue;
      }
      if (ts.isIdentifier(element.name)) {
        if (element.name.text === "db") {
          addDbAlias(scope, "db");
          this.recordDbUsage(
            element.name,
            "db-declaration",
            `${context} binds identifier "db"`,
          );
        } else if (element.name.text === "storage") {
          addStorageAlias(scope, "storage");
          this.recordStorageUsage(
            element.name,
            "storage-declaration",
            `${context} binds identifier "storage"`,
          );
        }
      } else {
        this.processBindingPattern(element.name, scope, false, context);
      }
    }
  }

  private markBindingAsDbAlias(
    name: ts.BindingName,
    scope: Scope,
    kind: string,
    detail: string,
  ): void {
    if (ts.isIdentifier(name)) {
      addDbAlias(scope, name.text);
      this.recordDbUsage(name, kind, `${detail} as "${name.text}"`);
      return;
    }
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      this.markBindingAsDbAlias(element.name, scope, kind, detail);
    }
  }

  private markBindingAsStorageAlias(
    name: ts.BindingName,
    scope: Scope,
    kind: string,
    detail: string,
  ): void {
    if (ts.isIdentifier(name)) {
      addStorageAlias(scope, name.text);
      this.recordStorageUsage(name, kind, `${detail} as "${name.text}"`);
      return;
    }
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      this.markBindingAsStorageAlias(element.name, scope, kind, detail);
    }
  }

  private visitAssignment(node: ts.BinaryExpression, scope: Scope): void {
    this.visit(node.right, scope);
    const rightIsDb = this.isDbExpression(node.right, scope);
    const rightIsStorage = this.isStorageExpression(node.right, scope);
    const left = unwrapExpression(node.left);
    if (
      ts.isPropertyAccessExpression(left) ||
      ts.isElementAccessExpression(left)
    ) {
      scope.validatedBounds.set(this.exprKey(left), null);
    }
    if (ts.isIdentifier(left)) {
      scope.numericVars.set(left.text, node.right);
      scope.validatedBounds.set(left.text, null);
      const resolvedBuilder = this.resolveChainExpression(node.right, scope);
      if (
        resolvedBuilder !== null &&
        (resolvedBuilder.outermostMethod === undefined ||
          !QUERY_TERMINAL_METHODS.has(resolvedBuilder.outermostMethod))
      ) {
        this.registerQueryBuilder(left.text, resolvedBuilder, scope, left);
      }
      if (rightIsDb) {
        addDbAlias(scope, left.text);
        this.recordDbUsage(
          left,
          "alias",
          `assignment aliases db as "${left.text}"`,
        );
      } else if (left.text === "db") {
        addDbAlias(scope, "db");
        this.recordDbUsage(left, "db-assignment", 'assignment to "db"');
      }
      if (rightIsStorage) {
        addStorageAlias(scope, left.text);
        this.recordStorageUsage(
          left,
          "alias",
          `assignment aliases storage as "${left.text}"`,
        );
      } else if (left.text === "storage") {
        addStorageAlias(scope, "storage");
        this.recordStorageUsage(
          left,
          "storage-assignment",
          'assignment to "storage"',
        );
      }
      return;
    }
    if (ts.isObjectLiteralExpression(left)) {
      for (const property of left.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          const key = property.name.text;
          if (key === "db") {
            addDbAlias(scope, key);
            this.recordDbUsage(
              property.name,
              "destructuring-assignment",
              "destructuring assignment extracts db",
            );
          } else if (key === "storage") {
            addStorageAlias(scope, key);
            this.recordStorageUsage(
              property.name,
              "destructuring-assignment",
              "destructuring assignment extracts storage",
            );
          } else if (rightIsDb) {
            const detail = `destructuring assignment extracts "${key}" directly from db`;
            this.recordDynamic(property.name, detail);
            this.recordDbUsage(property.name, "destructured-db-member", detail);
          }
          continue;
        }
        if (ts.isPropertyAssignment(property)) {
          const key = propertyNameText(property.name);
          if (key === "db" || key === "storage") {
            const target = unwrapExpression(property.initializer);
            if (key === "db") {
              if (ts.isIdentifier(target)) {
                addDbAlias(scope, target.text);
                this.recordDbUsage(
                  target,
                  "destructuring-assignment",
                  `destructuring assignment extracts db as "${target.text}"`,
                );
              } else {
                this.recordDbUsage(
                  property.name,
                  "destructuring-assignment",
                  "destructuring assignment extracts db",
                );
              }
            } else if (ts.isIdentifier(target)) {
              addStorageAlias(scope, target.text);
              this.recordStorageUsage(
                target,
                "destructuring-assignment",
                `destructuring assignment extracts storage as "${target.text}"`,
              );
            } else {
              this.recordStorageUsage(
                property.name,
                "destructuring-assignment",
                "destructuring assignment extracts storage",
              );
            }
          } else if (rightIsDb) {
            const detail = `destructuring assignment extracts "${key ?? "<computed>"}" directly from db`;
            this.recordDynamic(property.name, detail);
            this.recordDbUsage(property.name, "destructured-db-member", detail);
          }
        }
      }
    }
  }

  private visitCallExpression(call: ts.CallExpression, scope: Scope): void {
    const callee = unwrapExpression(call.expression);
    let receiver: ts.Expression | undefined;
    let methodName: string | null = null;
    let methodNameNode: ts.Node = call;
    let dynamicMethod = false;
    if (ts.isPropertyAccessExpression(callee)) {
      receiver = callee.expression;
      if (ts.isIdentifier(callee.name)) {
        methodName = callee.name.text;
        methodNameNode = callee.name;
      } else {
        dynamicMethod = true;
      }
    } else if (ts.isElementAccessExpression(callee)) {
      receiver = callee.expression;
      const literal = literalText(callee.argumentExpression);
      if (literal !== null) {
        methodName = literal;
        methodNameNode = callee.argumentExpression;
      } else {
        dynamicMethod = true;
        methodNameNode = callee.argumentExpression;
      }
    }

    if (receiver !== undefined) {
      const dbReceiver = this.isDbExpression(receiver, scope);
      const systemReceiver =
        !dbReceiver && this.isDbSystemExpression(receiver, scope);
      if (dbReceiver || systemReceiver) {
        if (dynamicMethod) {
          this.recordDynamic(
            methodNameNode,
            `dynamic db method access via ${callee.getText(this.sourceFile)}`,
          );
        } else if (
          methodName !== null &&
          TABLE_ACCESS_METHODS.has(methodName)
        ) {
          const firstArgument = call.arguments[0];
          const table = literalText(firstArgument);
          const line = this.lineOf(methodNameNode);
          if (table !== null) {
            this.tableAccesses.push({
              file: this.file,
              line,
              method: methodName,
              table,
              dynamic: false,
              system: systemReceiver,
            });
          } else {
            const expression = firstArgument
              ? firstArgument.getText(this.sourceFile)
              : "<missing>";
            this.tableAccesses.push({
              file: this.file,
              line,
              method: methodName,
              table: "",
              dynamic: true,
              system: systemReceiver,
              expression,
            });
            this.recordDynamic(
              methodNameNode,
              `non-literal table argument "${expression}" for db.${methodName}`,
            );
          }
        }
        if (dbReceiver && methodName === "query") {
          this.recordQueryChain(call, methodNameNode, scope);
        }
      }
    }

    if (
      receiver !== undefined &&
      methodName !== null &&
      QUERY_TERMINAL_METHODS.has(methodName)
    ) {
      const resolved = this.resolveChainExpression(receiver, scope);
      if (resolved !== null) {
        const bound =
          methodName === "take"
            ? this.proveTakeBound(call.arguments[0], scope)
            : undefined;
        this.queryTerminals.push({
          file: this.file,
          line: this.lineOf(methodNameNode),
          table: resolved.table,
          enclosingFunction: this.enclosingFunctionName(call),
          kind: methodName as QueryTerminal["kind"],
          indexNames: [...resolved.indexNames],
          methods: [...resolved.methods],
          viaVariable: resolved.variableName,
          argumentText:
            methodName === "take"
              ? (call.arguments[0]?.getText(this.sourceFile) ?? "<missing>")
                  .replace(/\s+/g, " ")
                  .slice(0, 80)
              : undefined,
          bound,
          priorTakes: [...resolved.takes],
          wrappedInAssertBoundedRows:
            methodName === "take"
              ? this.isWrappedInAssertBoundedRows(call)
              : false,
        });
        for (const indexName of resolved.indexNames) {
          this.tableIndexUses.push({
            file: this.file,
            line: this.lineOf(methodNameNode),
            table: resolved.table,
            indexName,
          });
        }
      }
    }

    if (methodName === "withIndex" || methodName === "withSearchIndex") {
      const firstArgument = call.arguments[0];
      const literal = literalText(firstArgument);
      if (literal !== null) {
        this.indexReferences.push({
          file: this.file,
          line: this.lineOf(methodNameNode),
          name: literal,
          dynamic: false,
        });
      } else {
        const expression = firstArgument
          ? firstArgument.getText(this.sourceFile)
          : "<missing>";
        this.indexReferences.push({
          file: this.file,
          line: this.lineOf(methodNameNode),
          name: "",
          dynamic: true,
          expression,
        });
        this.recordDynamic(
          methodNameNode,
          `non-literal ${methodName} index argument "${expression}"`,
        );
      }
    }

    if (receiver !== undefined) {
      this.visit(receiver, scope);
      for (const argument of call.arguments) {
        this.visit(argument, scope);
      }
      if (ts.isElementAccessExpression(callee)) {
        this.visit(callee.argumentExpression, scope);
      }
    } else {
      this.visit(call.expression, scope);
      for (const argument of call.arguments) {
        this.visit(argument, scope);
      }
    }
  }

  private recordQueryChain(
    queryCall: ts.CallExpression,
    queryNameNode: ts.Node,
    scope: Scope,
  ): void {
    const methods: string[] = [];
    const indexNames: string[] = [];
    const takeBounds: TakeCallInfo[] = [];
    let chainNode: ts.Node = queryCall;
    while (true) {
      let parent = chainNode.parent;
      while (
        parent !== undefined &&
        isWrapperExpression(parent) &&
        parent.expression === chainNode
      ) {
        chainNode = parent;
        parent = parent.parent;
      }
      if (
        parent === undefined ||
        !ts.isPropertyAccessExpression(parent) ||
        parent.expression !== chainNode ||
        !ts.isIdentifier(parent.name)
      ) {
        break;
      }
      const methodCall = parent.parent;
      if (
        methodCall === undefined ||
        !ts.isCallExpression(methodCall) ||
        methodCall.expression !== parent
      ) {
        break;
      }
      const methodName = parent.name.text;
      methods.push(methodName);
      if (methodName === "withIndex" || methodName === "withSearchIndex") {
        const literal = literalText(methodCall.arguments[0]);
        if (literal !== null) indexNames.push(literal);
      }
      if (methodName === "take") {
        takeBounds.push({
          line: this.lineOf(methodCall),
          argumentText: (
            methodCall.arguments[0]?.getText(this.sourceFile) ?? ""
          )
            .replace(/\s+/g, " ")
            .slice(0, 80),
          bound: this.proveTakeBound(methodCall.arguments[0], scope),
        });
      }
      chainNode = methodCall;
    }
    const table = literalText(queryCall.arguments[0]) ?? "";
    let assignedTo: string | undefined;
    const chainParent = chainNode.parent;
    if (
      chainParent !== undefined &&
      ts.isVariableDeclaration(chainParent) &&
      ts.isIdentifier(chainParent.name)
    ) {
      assignedTo = chainParent.name.text;
    } else if (
      chainParent !== undefined &&
      ts.isBinaryExpression(chainParent) &&
      chainParent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(unwrapExpression(chainParent.left))
    ) {
      assignedTo = (unwrapExpression(chainParent.left) as ts.Identifier).text;
    }
    this.queryChains.push({
      file: this.file,
      line: this.lineOf(queryNameNode),
      offset: queryCall.getStart(this.sourceFile),
      table,
      enclosingFunction: this.enclosingFunctionName(queryCall),
      methods,
      indexNames,
      takeBounds,
      assignedTo,
    });
    for (const indexName of indexNames) {
      this.tableIndexUses.push({
        file: this.file,
        line: this.lineOf(queryNameNode),
        table,
        indexName,
      });
    }
  }

  private enclosingFunctionName(node: ts.Node): string {
    let current = node.parent;
    while (current !== undefined) {
      if (ts.isFunctionDeclaration(current) && current.name !== undefined) {
        return current.name.text;
      }
      if (ts.isMethodDeclaration(current) && ts.isIdentifier(current.name)) {
        return current.name.text;
      }
      if (ts.isFunctionExpression(current) && current.name !== undefined) {
        return current.name.text;
      }
      if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
        const parent = current.parent;
        if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
          return parent.name.text;
        }
        if (ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) {
          return parent.name.text;
        }
      }
      current = current.parent;
    }
    return "<top-level>";
  }
}

export function analyzeSource(
  source: string,
  file: string,
  options: AnalyzeSourceOptions = {},
): SourceAnalysis {
  return new SourceAnalyzer(source, file, options).analyze();
}

export function unindexedChainKey(chain: QueryChain): string {
  return `${chain.file}#${chain.enclosingFunction}#${chain.table}`;
}

/** Stable allowlist key for unbounded `.collect()` chains. */
export function collectChainKey(chain: QueryChain): string {
  return `${chain.file}#${chain.enclosingFunction}#${chain.table}`;
}

/**
 * True for a query chain that performs a `.collect()` without an earlier
 * proved-bound `.take(` or a `.paginate(`. When the analyzer recorded
 * take-bound classifications, an unproved/huge earlier take does not bound
 * the collect. Multiline/backtick chains are normalized by the AST scanner.
 */
export function isUnboundedCollectChain(chain: QueryChain): boolean {
  const collectIndex = chain.methods.indexOf("collect");
  if (collectIndex === -1) return false;
  const before = chain.methods.slice(0, collectIndex);
  if (before.includes("paginate")) return false;
  if (!before.includes("take")) return true;
  if (chain.takeBounds === undefined) return false;
  return !chain.takeBounds.some(
    (take) =>
      take.bound.category !== "unproved" && take.bound.category !== "huge",
  );
}

function isProvedBound(bound: TakeBoundClassification | undefined): boolean {
  return (
    bound !== undefined &&
    bound.category !== "unproved" &&
    bound.category !== "huge"
  );
}

function terminalLabel(terminal: QueryTerminal): string {
  const via =
    terminal.viaVariable !== undefined
      ? ` via variable "${terminal.viaVariable}"`
      : "";
  return `${terminal.file}:${terminal.line} ${terminal.table} in ${terminal.enclosingFunction}${via}`;
}

/** Huge literal/constant `.take(...)` bounds (> MAX_PROVED_TAKE_BOUND). */
export function findHugeTakeViolations(
  terminals: ReadonlyArray<QueryTerminal>,
): string[] {
  return terminals
    .filter(
      (terminal) =>
        terminal.kind === "take" && terminal.bound?.category === "huge",
    )
    .map(
      (terminal) =>
        `${terminalLabel(terminal)} huge .take(${terminal.argumentText ?? "?"}) bound ${terminal.bound?.value ?? "?"} exceeds ${MAX_PROVED_TAKE_BOUND}`,
    );
}

/**
 * `.take(...)` calls whose bound is not statically proved (parameter,
 * `args.limit`, arbitrary call, ...). Takes directly wrapped in
 * `assertBoundedRows(...)` are treated as contract-evident when
 * `allowAssertBoundedRowsWrapper` is set (the default): the wrapper fails
 * closed on over-bound results, though it does not bound the DB scan —
 * huge literal bounds are still hard-flagged by
 * {@link findHugeTakeViolations} regardless of wrapping.
 */
export function findUnprovedTakeViolations(
  terminals: ReadonlyArray<QueryTerminal>,
  options: { allowAssertBoundedRowsWrapper?: boolean } = {},
): string[] {
  const allowWrapper = options.allowAssertBoundedRowsWrapper ?? true;
  return terminals
    .filter(
      (terminal) =>
        terminal.kind === "take" &&
        terminal.bound?.category === "unproved" &&
        !(allowWrapper && terminal.wrappedInAssertBoundedRows),
    )
    .map(
      (terminal) =>
        `${terminalLabel(terminal)} unproved .take(${terminal.argumentText ?? "?"}) bound`,
    );
}

/** Stable key for a take terminal, used for pinned unproved-bound exemptions. */
export function takeTerminalKey(terminal: QueryTerminal): string {
  return `${terminal.file}#${terminal.enclosingFunction}#${terminal.table}#${terminal.argumentText ?? ""}`;
}

/**
 * `.collect()` terminals (inline chains AND variable-bound aliases) not
 * proved bounded by an earlier proved `.take(...)` / `.paginate(...)` in
 * the same resolved chain.
 */
export function findUnboundedCollectTerminalViolations(
  terminals: ReadonlyArray<QueryTerminal>,
): string[] {
  return terminals
    .filter((terminal) => terminal.kind === "collect")
    .filter((terminal) => {
      if (terminal.methods.includes("paginate")) return false;
      if (terminal.priorTakes.some((take) => isProvedBound(take.bound))) {
        return false;
      }
      return true;
    })
    .map(
      (terminal) => `${terminalLabel(terminal)} unbounded .collect() terminal`,
    );
}

/** `for await`/`for...of` iteration and bare `await` of a query builder. */
export function findQueryIterationViolations(
  terminals: ReadonlyArray<QueryTerminal>,
): string[] {
  return terminals
    .filter(
      (terminal) => terminal.kind === "iterate" || terminal.kind === "await",
    )
    .map(
      (terminal) =>
        `${terminalLabel(terminal)} unbounded query ${terminal.kind === "iterate" ? "iteration" : "await"}`,
    );
}

/** Storage usages outside files allowed by `isAllowedFile` (deduped by line). */
export function findStorageBoundaryViolations(
  usages: ReadonlyArray<StorageUsage>,
  isAllowedFile: (file: string) => boolean,
): string[] {
  const seen = new Set<string>();
  const violations: string[] = [];
  for (const usage of usages) {
    if (isAllowedFile(usage.file)) continue;
    const key = `${usage.file}:${usage.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    violations.push(
      `${usage.file}:${usage.line} storage usage outside filesGateway service: ${usage.kind} ${usage.detail}`,
    );
  }
  return violations;
}

/** All `(table, index)` pairs used by the given analyses, as `table.index`. */
export function collectTableIndexUses(
  analyses: ReadonlyArray<SourceAnalysis>,
): Set<string> {
  const used = new Set<string>();
  for (const analysis of analyses) {
    for (const use of analysis.tableIndexUses) {
      used.add(tableIndexKey(use.table, use.indexName));
    }
    for (const chain of analysis.queryChains) {
      for (const indexName of chain.indexNames) {
        used.add(tableIndexKey(chain.table, indexName));
      }
    }
    for (const terminal of analysis.queryTerminals) {
      for (const indexName of terminal.indexNames) {
        used.add(tableIndexKey(terminal.table, indexName));
      }
    }
  }
  return used;
}

/**
 * Schema `(table, index)` pairs never used on their own table.
 * `exemptPairs` are pinned, documented retentions (see the production
 * test); every other unused pair is reported.
 */
export function findDeadSchemaTableIndexes(
  schemaTableIndexes: ReadonlyMap<string, ReadonlySet<string>>,
  usedPairs: ReadonlySet<string>,
  exemptPairs: ReadonlySet<string> = new Set(),
): string[] {
  const dead: string[] = [];
  for (const [table, indexes] of schemaTableIndexes) {
    for (const indexName of indexes) {
      const key = tableIndexKey(table, indexName);
      if (!usedPairs.has(key) && !exemptPairs.has(key)) dead.push(key);
    }
  }
  return dead.sort();
}

export function schemaTableIndexKeys(
  schemaTableIndexes: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const keys = new Set<string>();
  for (const [table, indexes] of schemaTableIndexes) {
    for (const indexName of indexes) keys.add(tableIndexKey(table, indexName));
  }
  return keys;
}

/**
 * Direct `.collect()` discipline: every unbounded collect chain must be
 * explicitly allowlisted by `file#enclosingFunction#table`; bounded
 * `.take()`/`.paginate()` chains are exempt.
 */
export function findUnboundedCollectViolations(
  chains: ReadonlyArray<QueryChain>,
  allowedChainKeys: ReadonlySet<string>,
): string[] {
  return chains
    .filter(
      (chain) =>
        isUnboundedCollectChain(chain) &&
        !allowedChainKeys.has(collectChainKey(chain)),
    )
    .map(
      (chain) =>
        `${chain.file}:${chain.line} unbounded .collect() on ${chain.table} in ${chain.enclosingFunction}`,
    );
}

export function findDynamicDbAccessViolations(
  analyses: ReadonlyArray<SourceAnalysis>,
  allowedFiles: ReadonlySet<string> = new Set(),
): string[] {
  const violations: string[] = [];
  for (const analysis of analyses) {
    if (allowedFiles.has(analysis.file)) continue;
    for (const access of analysis.dynamicDbAccesses) {
      violations.push(
        `${access.file}:${access.line} dynamic db access: ${access.detail}`,
      );
    }
  }
  return violations;
}

export interface TableOwnershipRules {
  ownerOfTable: (access: TableAccess) => string | undefined;
  topLevelContext: (file: string) => string | null;
  isServiceFileForContext: (file: string, context: string) => boolean;
  sharedAuditWriter: string;
}

export function findTableOwnershipViolations(
  file: string,
  accesses: ReadonlyArray<TableAccess>,
  rules: TableOwnershipRules,
): string[] {
  const violations: string[] = [];
  const context = rules.topLevelContext(file);
  for (const access of accesses) {
    if (access.dynamic) continue;
    const owner = rules.ownerOfTable(access);
    if (owner === undefined) {
      violations.push(
        `${file}:${access.line} accesses unknown table "${access.table}"`,
      );
      continue;
    }
    const isAuditWriter = owner === "lib" && file === rules.sharedAuditWriter;
    const isOwnedService =
      owner === context &&
      context !== null &&
      rules.isServiceFileForContext(file, context);
    if (isAuditWriter || isOwnedService) continue;
    violations.push(
      `${file}:${access.line} ${context ?? "<root>"} directly accesses ${access.table} owned by ${owner}`,
    );
  }
  return violations;
}

export interface DbBoundaryRules {
  isServiceFile: (file: string) => boolean;
  sharedAuditWriter: string;
  devOnlyExemptions: ReadonlySet<string>;
}

export function findUnauthorizedDbUsageViolations(
  file: string,
  usages: ReadonlyArray<DbUsage>,
  rules: DbBoundaryRules,
): string[] {
  if (usages.length === 0) return [];
  if (
    rules.isServiceFile(file) ||
    file === rules.sharedAuditWriter ||
    rules.devOnlyExemptions.has(file)
  ) {
    return [];
  }
  return usages.map(
    (usage) => `${file}:${usage.line} ${usage.kind} db usage: ${usage.detail}`,
  );
}

export function findUnindexedQueryViolations(
  chains: ReadonlyArray<QueryChain>,
  allowedChainKeys: ReadonlySet<string>,
): string[] {
  return chains
    .filter(
      (chain) =>
        chain.indexNames.length === 0 &&
        !allowedChainKeys.has(unindexedChainKey(chain)),
    )
    .map(
      (chain) =>
        `${chain.file}:${chain.line} unindexed query on ${chain.table} in ${chain.enclosingFunction}`,
    );
}

export function findDynamicIndexViolations(
  references: ReadonlyArray<IndexReference>,
): string[] {
  return references
    .filter((reference) => reference.dynamic)
    .map(
      (reference) =>
        `${reference.file}:${reference.line} dynamic index argument ${reference.expression ?? "<missing>"}`,
    );
}

export function findUnknownSchemaIndexViolations(
  references: ReadonlyArray<IndexReference>,
  schemaIndexNames: ReadonlySet<string>,
): string[] {
  return references
    .filter(
      (reference) =>
        !reference.dynamic && !schemaIndexNames.has(reference.name),
    )
    .map(
      (reference) =>
        `${reference.file}:${reference.line} references unknown schema index "${reference.name}"`,
    );
}

export function findTableIndexMismatchViolations(
  chains: ReadonlyArray<QueryChain>,
  tableIndexes: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const violations: string[] = [];
  for (const chain of chains) {
    const indexes = tableIndexes.get(chain.table);
    if (indexes === undefined) {
      violations.push(
        `${chain.file}:${chain.line} queries unknown table "${chain.table}"`,
      );
      continue;
    }
    for (const indexName of chain.indexNames) {
      if (!indexes.has(indexName)) {
        violations.push(
          `${chain.file}:${chain.line} ${chain.table} has no index "${indexName}"`,
        );
      }
    }
  }
  return violations;
}

/**
 * Legacy name-only dead-index check, superseded by
 * {@link findDeadSchemaTableIndexes}: comparing bare index names masks a
 * dead index when the same name is used on a different table (e.g.
 * `by_org` on `domainEvents` hiding a dead `auditEvents.by_org`). Kept
 * only so the masking failure mode stays pinned by a fixture.
 */
export function findDeadSchemaIndexes(
  references: ReadonlyArray<IndexReference>,
  schemaIndexNames: ReadonlySet<string>,
): string[] {
  const referencedNames = new Set(
    references
      .filter((reference) => !reference.dynamic)
      .map((reference) => reference.name),
  );
  return [...schemaIndexNames]
    .filter((name) => !referencedNames.has(name))
    .sort();
}

export const ADVERSARIAL_FIXTURES = {
  handlerFile: "convex/bookings/handler.ts",
  serviceFile: "convex/bookings/service/guardFixture.ts",
  singleQuotedAccess: `
    export const handler = async (ctx: any) => {
      return await ctx.db.get('organizations', 'org_1');
    };
  `,
  templateLiteralAccess: `
    export const handler = async (ctx: any) => {
      return await ctx.db.insert(\`organizations\`, { name: 'Org' });
    };
  `,
  templateSubstitutionTable: `
    export const handler = async (ctx: any, table: string) => {
      return await ctx.db.query(\`\${table}_events\`).collect();
    };
  `,
  dynamicTableVariable: `
    const table = "organizations";
    export const handler = async (ctx: any) => {
      return await ctx.db.delete(table, 'org_1');
    };
  `,
  destructuredDbInHandler: `
    export const handler = async (ctx: any) => {
      const { db } = ctx;
      return await db.query("organizations")
        .withIndex("by_slug", (q: any) => q.eq("slug", "x"))
        .collect();
    };
  `,
  aliasedDb: `
    export const handler = async (ctx: any) => {
      const database = ctx.db;
      return await database.get("organizations", "org_1");
    };
  `,
  parameterDb: `
    export const handler = async (ctx: any, database: any, db: any) => {
      void database;
      return await db.get("organizations", "org_1");
    };
  `,
  destructuringAssignment: `
    export const handler = async (ctx: any) => {
      let database: any;
      ({ db: database } = ctx);
      return await database.get("organizations", "org_1");
    };
  `,
  unindexedCollect: `
    export const fixture = async (ctx: any) => {
      return await ctx.db.query("bookings").collect();
    };
  `,
  indexedUnboundedCollect: `
    export const fixture = async (ctx: any) => {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .order("desc")
        .collect();
    };
  `,
  boundedTake: `
    export const fixture = async (ctx: any) => {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(10);
    };
  `,
  queryIndexMismatch: `
    export const fixture = async (ctx: any) => {
      return await ctx.db
        .query("bookings")
        .withIndex("by_slug", (q: any) => q.eq("slug", "x"))
        .collect();
    };
  `,
  dynamicMethodAccess: `
    export const handler = async (ctx: any, method: string) => {
      return await ctx.db[method]("bookings", "id");
    };
  `,
  // --- Query-builder dataflow fixtures (variable-bound terminals) ---
  variableBoundCollect: `
    export const fixture = async (ctx: any) => {
      const query = ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"));
      return await query.collect();
    };
  `,
  variableBoundReassignedCollect: `
    export const fixture = async (ctx: any, flag: boolean) => {
      let query = ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"));
      if (flag) {
        query = query.filter((q: any) => q.eq("status", "paid"));
      }
      return await query.collect();
    };
  `,
  variableBoundTake: `
    const MAX_FIXTURE_SCAN = 500;
    export const fixture = async (ctx: any) => {
      const limit = resolveFixtureScanLimit(undefined);
      const query = ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"));
      return await query.take(limit + 1);
    };
    function resolveFixtureScanLimit(limit: number | undefined): number {
      const resolved = limit ?? MAX_FIXTURE_SCAN;
      if (!Number.isInteger(resolved) || resolved < 1 || resolved > MAX_FIXTURE_SCAN) {
        throw new Error("limit out of range");
      }
      return resolved;
    }
  `,
  variableBoundHugeTake: `
    export const fixture = async (ctx: any) => {
      const query = ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"));
      return await query.take(50000);
    };
  `,
  forAwaitOverQuery: `
    export const fixture = async (ctx: any) => {
      for await (const row of ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))) {
        void row;
      }
    };
  `,
  forAwaitOverVariableQuery: `
    export const fixture = async (ctx: any) => {
      const query = ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"));
      for await (const row of query) {
        void row;
      }
    };
  `,
  awaitedBuilder: `
    export const fixture = async (ctx: any) => {
      const query = ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"));
      return await query;
    };
  `,
  hugeLiteralTake: `
    export const fixture = async (ctx: any) => {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(20000);
    };
  `,
  hugeConstantTake: `
    const MAX_HUGE_SCAN = 50000;
    export const fixture = async (ctx: any) => {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(MAX_HUGE_SCAN);
    };
  `,
  unprovedTake: `
    export const fixture = async (ctx: any, args: any) => {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(args.limit);
    };
  `,
  unprovedTakeWrappedInAssertBoundedRows: `
    declare function assertBoundedRows(rows: any, max: number, label: string): any;
    export const fixture = async (ctx: any, args: any) => {
      return assertBoundedRows(
        await ctx.db
          .query("bookings")
          .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
          .take(args.limit + 1),
        500,
        "fixture rows",
      );
    };
  `,
  mathMinTake: `
    export const fixture = async (ctx: any, args: any) => {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(Math.min(args.limit * 4, 800));
    };
  `,
  validatedTake: `
    const MAX_FIXTURE_LIST = 200;
    export const fixture = async (ctx: any, args: any) => {
      const limit = args.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FIXTURE_LIST) {
        throw new Error("limit out of range");
      }
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(limit + 1);
    };
  `,
  validatedMemberTake: `
    const MAX_FIXTURE_ROWS = 300;
    export const fixture = async (ctx: any, args: any) => {
      if (!Number.isSafeInteger(args.maxRows) || args.maxRows < 1) {
        throw new Error("maxRows must be a positive integer");
      }
      if (args.maxRows > MAX_FIXTURE_ROWS) {
        throw new Error("maxRows too large");
      }
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(args.maxRows + 1);
    };
  `,
  assertLimitTake: `
    declare function assertLimit(limit: number, max: number): void;
    export const fixture = async (ctx: any, args: any) => {
      const limit = args.limit ?? 50;
      assertLimit(limit, 200);
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(limit);
    };
  `,
  privateHelperBatchTake: `
    const FIXTURE_BATCH = 100;
    async function batch(ctx: any, args: any) {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(args.limit);
    }
    export const fixture = async (ctx: any) => {
      return await batch(ctx, { limit: FIXTURE_BATCH });
    };
  `,
  exportedHelperBatchTake: `
    const FIXTURE_BATCH = 100;
    export async function batch(ctx: any, args: any) {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(args.limit);
    }
    export const fixture = async (ctx: any) => {
      return await batch(ctx, { limit: FIXTURE_BATCH });
    };
  `,
  privateHelperUnprovedCallerTake: `
    async function batch(ctx: any, args: any) {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(args.limit);
    }
    export const fixture = async (ctx: any, args: any) => {
      return await batch(ctx, { limit: args.limit });
    };
  `,
  privateHelperEscapedTake: `
    const FIXTURE_BATCH = 100;
    async function batch(ctx: any, args: any) {
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(args.limit);
    }
    export const fixture = async (ctx: any) => {
      const escaped = batch;
      void escaped;
      return await batch(ctx, { limit: FIXTURE_BATCH });
    };
  `,
  invalidatedValidationTake: `
    const MAX_FIXTURE_LIST = 200;
    export const fixture = async (ctx: any, args: any) => {
      let limit = args.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FIXTURE_LIST) {
        throw new Error("limit out of range");
      }
      limit = args.otherLimit;
      return await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(limit);
    };
  `,
  constantTake: `
    const MAX_FIXTURE_ROWS = 250;
    export const fixture = async (ctx: any) => {
      const rows = await ctx.db
        .query("bookings")
        .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
        .take(MAX_FIXTURE_ROWS + 1);
      return assertBoundedRows(rows, MAX_FIXTURE_ROWS, "fixture rows");
    };
    declare function assertBoundedRows(rows: any, max: number, label: string): any;
  `,
  tableQualifiedDeadIndexMasking: `
    export const fixture = async (ctx: any) => {
      const domainRows = await ctx.db
        .query("domainEvents")
        .withIndex("by_org", (q: any) => q.eq("organizationId", "org"))
        .take(10);
      void domainRows;
      return await ctx.db
        .query("bookings")
        .withIndex("by_org_status", (q: any) => q.eq("organizationId", "org"))
        .take(10);
    };
  `,
  // --- Storage-boundary fixtures ---
  filesGatewayServiceFile: "convex/filesGateway/service/guardFixture.ts",
  directStorageInHandler: `
    export const handler = async (ctx: any, storageId: any) => {
      return await ctx.storage.getUrl(storageId);
    };
  `,
  aliasedStorageInHandler: `
    export const handler = async (ctx: any, storageId: any) => {
      const store = ctx.storage;
      return await store.getUrl(storageId);
    };
  `,
  destructuredStorageInHandler: `
    export const handler = async (ctx: any, storageId: any) => {
      const { storage } = ctx;
      return await storage.getUrl(storageId);
    };
  `,
  bracketStorageInHandler: `
    export const handler = async (ctx: any, storageId: any) => {
      return await ctx["storage"].getUrl(storageId);
    };
  `,
  storageInNonGatewayService: `
    export const fixture = async (ctx: any, storageId: any) => {
      return await ctx.storage.getUrl(storageId);
    };
  `,
} as const;
