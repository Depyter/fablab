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

export interface QueryChain {
  file: string;
  line: number;
  offset: number;
  table: string;
  enclosingFunction: string;
  methods: string[];
  indexNames: string[];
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
}

interface Scope {
  parent: Scope | null;
  dbAliases: Set<string>;
}

function createScope(parent: Scope | null): Scope {
  return { parent, dbAliases: new Set() };
}

function scopeHasDbAlias(scope: Scope, name: string): boolean {
  let current: Scope | null = scope;
  while (current !== null) {
    if (current.dbAliases.has(name)) return true;
    current = current.parent;
  }
  return false;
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

class SourceAnalyzer {
  private readonly sourceFile: ts.SourceFile;
  private readonly tableAccesses: TableAccess[] = [];
  private readonly dbUsages: DbUsage[] = [];
  private readonly dynamicDbAccesses: DynamicDbAccess[] = [];
  private readonly queryChains: QueryChain[] = [];
  private readonly indexReferences: IndexReference[] = [];

  constructor(
    source: string,
    private readonly file: string,
  ) {
    this.sourceFile = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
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
    };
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
      this.visitIdentifier(node);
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

  private visitIdentifier(node: ts.Identifier): void {
    if (node.text === "db") {
      this.recordDbUsage(node, "db-identifier", 'referenced "db" identifier');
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
    if (literal === null && this.isDbExpression(node.expression, scope)) {
      this.recordDynamic(
        node,
        `computed db property access via ${node.argumentExpression.getText(this.sourceFile)}`,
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
    if (ts.isIdentifier(declaration.name)) {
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

  private visitAssignment(node: ts.BinaryExpression, scope: Scope): void {
    this.visit(node.right, scope);
    const rightIsDb = this.isDbExpression(node.right, scope);
    const left = unwrapExpression(node.left);
    if (ts.isIdentifier(left)) {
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
          } else if (rightIsDb) {
            const detail = `destructuring assignment extracts "${key}" directly from db`;
            this.recordDynamic(property.name, detail);
            this.recordDbUsage(property.name, "destructured-db-member", detail);
          }
          continue;
        }
        if (ts.isPropertyAssignment(property)) {
          const key = propertyNameText(property.name);
          if (key === "db") {
            const target = unwrapExpression(property.initializer);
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
          this.recordQueryChain(call, methodNameNode);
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
  ): void {
    const methods: string[] = [];
    const indexNames: string[] = [];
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
      chainNode = methodCall;
    }
    const table = literalText(queryCall.arguments[0]) ?? "";
    this.queryChains.push({
      file: this.file,
      line: this.lineOf(queryNameNode),
      offset: queryCall.getStart(this.sourceFile),
      table,
      enclosingFunction: this.enclosingFunctionName(queryCall),
      methods,
      indexNames,
    });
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

export function analyzeSource(source: string, file: string): SourceAnalysis {
  return new SourceAnalyzer(source, file).analyze();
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
 * `.take(` or `.paginate(` (those bounded terminals do not need an allowlist).
 * Multiline/backtick chains are already normalized by the AST scanner.
 */
export function isUnboundedCollectChain(chain: QueryChain): boolean {
  const collectIndex = chain.methods.indexOf("collect");
  if (collectIndex === -1) return false;
  const bounded = chain.methods
    .slice(0, collectIndex)
    .some((method) => method === "take" || method === "paginate");
  return !bounded;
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
} as const;
