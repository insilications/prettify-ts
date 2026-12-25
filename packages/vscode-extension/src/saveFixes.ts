import type {
  CancellationToken,
  CodeAction,
  CodeActionContext,
  CodeActionKind,
  Command,
  Diagnostic,
  Range,
  TextDocument,
} from "vscode";
import * as vscode from "vscode";

export const SAVE_FIXES_KIND: CodeActionKind = vscode.CodeActionKind.Source.append("prettify-ts.saveFixes");

const SUPPORTED_LANGUAGES = ["typescript", "typescriptreact", "javascript", "javascriptreact"] as const;

const RULE_TOKEN_PREFIX_RE_STR: string = "(?:^|[^a-zA-Z0-9/_-])";
const RULE_TOKEN_SUFFIX_RE_STR: string = "(?=$|[^a-zA-Z0-9/_-])";

interface NormalizedRuleConfig {
  rule: string;
  titlePattern?: RegExp;
}

export function registerSaveFixesActionProvider(context: vscode.ExtensionContext): void {
  const inFlight = new Set<string>();

  const provider: vscode.CodeActionProvider = {
    async provideCodeActions(
      document: TextDocument,
      _range: Range | Selection,
      actionContext: CodeActionContext,
      token: CancellationToken,
    ): Promise<CodeAction[] | undefined> {
      // Only run when explicitly requested (e.g. editor.codeActionsOnSave or Source Action menu).
      // This avoids work on normal lightbulb queries and prevents recursion on QuickFix calls below.
      if (!actionContext.only?.contains(SAVE_FIXES_KIND)) {
        return undefined;
      }

      const uriKey: string = document.uri.toString();
      if (inFlight.has(uriKey) || token.isCancellationRequested) {
        return undefined;
      }

      const configuredRules: NormalizedRuleConfig[] = getConfiguredRules(document);
      if (configuredRules.length === 0) {
        return undefined;
      }

      const allDiagnostics: Diagnostic[] = vscode.languages.getDiagnostics(document.uri);
      const oxcDiagnostics: Diagnostic[] = allDiagnostics.filter((d: Diagnostic) => d.source === "oxc");
      if (oxcDiagnostics.length === 0) {
        return undefined;
      }

      inFlight.add(uriKey);
      try {
        const initialVersion: number = document.version;
        const mergedEdit = new vscode.WorkspaceEdit();
        const acceptedRanges: vscode.Range[] = [];
        const rangeActionCache = new Map<string, readonly (vscode.Command | vscode.CodeAction)[]>();
        let hasEdits: boolean = false;

        for (const ruleConfig of configuredRules) {
          const matching: Diagnostic[] = oxcDiagnostics.filter((d: Diagnostic): boolean =>
            matchesLintRule(d, ruleConfig.rule),
          );

          for (const diagnostic of matching) {
            if (token.isCancellationRequested || document.version !== initialVersion) {
              return undefined;
            }

            // Skip diagnostics already covered by an accepted edit (e.g. multiple
            // sort-classes diagnostics inside the same class rewrite).
            if (acceptedRanges.some((r: Range): boolean => rangesOverlap(r, diagnostic.range))) {
              continue;
            }

            const cacheKey: string = rangeKey(diagnostic.range);
            let items: readonly (CodeAction | Command)[] | undefined = rangeActionCache.get(cacheKey);
            if (!items) {
              try {
                const fetched: (CodeAction | Command)[] | undefined = await vscode.commands.executeCommand<
                  (vscode.Command | vscode.CodeAction)[] | undefined
                >(
                  "vscode.executeCodeActionProvider",
                  document.uri,
                  diagnostic.range,
                  vscode.CodeActionKind.QuickFix.value,
                  50,
                );
                items = fetched ?? [];
              } catch {
                // Don't fail save if the language server is restarting.
                items = [];
              }
              rangeActionCache.set(cacheKey, items);
            }

            if (token.isCancellationRequested || document.version !== initialVersion || items.length === 0) {
              continue;
            }

            const overlappingCount: number = allDiagnostics.filter(
              (d: vscode.Diagnostic): boolean => d.range.intersection(diagnostic.range) !== undefined,
            ).length;

            const action: CodeAction | undefined = selectFixAction(items, ruleConfig, {
              isSoleDiagnosticAtRange: overlappingCount === 1,
            });

            // Only merge single-file WorkspaceEdits so we never half-apply a multi-file edit.
            const edit: vscode.WorkspaceEdit | undefined = action?.edit;
            if (!edit || edit.size !== 1) {
              continue;
            }

            const textEdits: vscode.TextEdit[] = edit.get(document.uri);
            if (textEdits.length === 0) {
              continue;
            }

            const conflicts: boolean = textEdits.some((e: vscode.TextEdit): boolean =>
              acceptedRanges.some((accepted: Range): boolean => rangesOverlap(e.range, accepted)),
            );
            if (conflicts) {
              continue;
            }

            for (const textEdit of textEdits) {
              mergedEdit.replace(document.uri, textEdit.range, textEdit.newText);
              acceptedRanges.push(textEdit.range);
              hasEdits = true;
            }
          }
        }

        if (!hasEdits) {
          return undefined;
        }

        const result = new vscode.CodeAction("Apply configured save fixes", SAVE_FIXES_KIND);
        result.edit = mergedEdit;
        return [result];
      } finally {
        inFlight.delete(uriKey);
      }
    },
  };

  const disposable: vscode.Disposable = vscode.languages.registerCodeActionsProvider(SUPPORTED_LANGUAGES, provider, {
    providedCodeActionKinds: [SAVE_FIXES_KIND],
  });

  context.subscriptions.push(disposable);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getConfiguredRules(document: vscode.TextDocument): NormalizedRuleConfig[] {
  const raw: unknown = vscode.workspace.getConfiguration("prettify-ts", document).get<unknown>("saveFixes.rules", []);

  if (!Array.isArray(raw)) {
    return [];
  }

  const seen = new Set<string>();
  const result: NormalizedRuleConfig[] = [];

  for (const entry of raw) {
    let rawRule: string | undefined;
    let rawTitlePattern: string | undefined;

    if (typeof entry === "string") {
      rawRule = entry;
    } else if (isRecord(entry)) {
      if (typeof entry["rule"] === "string") {
        rawRule = entry["rule"];
      }
      if (typeof entry["titlePattern"] === "string") {
        rawTitlePattern = entry["titlePattern"];
      }
    }

    if (!rawRule?.trim()) {
      continue;
    }

    const rule: string = normalizeRuleId(rawRule);
    if (seen.has(rule)) {
      continue;
    }
    seen.add(rule);

    let titlePattern: RegExp | undefined;
    if (rawTitlePattern?.trim()) {
      try {
        titlePattern = new RegExp(rawTitlePattern, "i");
      } catch {
        // Ignore malformed regex in settings rather than breaking save.
      }
    }

    result.push({ rule, titlePattern });
  }

  return result;
}

/** Normalizes Oxlint's "plugin(rule)" diagnostic code to "plugin/rule". */
function normalizeRuleId(rule: string): string {
  const trimmed: string = rule.trim();
  const match: RegExpExecArray | null = /^([^()]+)\(([^()]+)\)$/.exec(trimmed);
  return match?.[1] && match[2] ? `${match[1]}/${match[2]}` : trimmed;
}

function getDiagnosticCode(diagnostic: vscode.Diagnostic): string | undefined {
  if (diagnostic.code === undefined) {
    return undefined;
  }
  const value: string | number = typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code;
  return String(value);
}

function matchesLintRule(diagnostic: vscode.Diagnostic, normalizedTarget: string): boolean {
  if (diagnostic.source !== "oxc") {
    return false;
  }
  const rawCode: string | undefined = getDiagnosticCode(diagnostic);
  if (!rawCode) {
    return false;
  }
  const normalizedCode: string = normalizeRuleId(rawCode);
  if (normalizedCode === normalizedTarget) {
    return true;
  }
  // Allow bare core rule names like "no-debugger" to match "eslint(no-debugger)".
  if (!normalizedTarget.includes("/")) {
    return normalizedCode === `eslint/${normalizedTarget}`;
  }
  return false;
}

function isCodeAction(item: vscode.Command | vscode.CodeAction): item is vscode.CodeAction {
  // Legacy vscode.Command always has a string `command`; CodeAction has `command?: Command`.
  return typeof item.command !== "string";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function selectFixAction(
  items: readonly (vscode.Command | vscode.CodeAction)[],
  ruleConfig: NormalizedRuleConfig,
  options: { isSoleDiagnosticAtRange: boolean },
): vscode.CodeAction | undefined {
  const candidates: CodeAction[] = items.filter(
    (item: vscode.CodeAction | vscode.Command): item is vscode.CodeAction => {
      if (!isCodeAction(item) || item.disabled) {
        return false;
      }
      // Only merge pure WorkspaceEdit fixes; skip command-backed actions we can't merge safely.
      if (!item.edit || item.command) {
        return false;
      }
      if (item.kind && !vscode.CodeActionKind.QuickFix.contains(item.kind)) {
        return false;
      }
      // Never pick Oxlint's suppressions ("Disable ... for this line / whole file").
      if (/^Disable\b/i.test(item.title)) {
        return false;
      }
      return true;
    },
  );

  if (candidates.length === 0) {
    return undefined;
  }

  // 1. Explicit title override configured in settings.json
  if (ruleConfig.titlePattern) {
    const { titlePattern } = ruleConfig;
    const customMatch: CodeAction | undefined = candidates.find((a: CodeAction): boolean => titlePattern.test(a.title));
    if (customMatch) {
      return customMatch;
    }
  }

  // 2. If Oxlint populates action.diagnostics, prefer matching on that
  const byDiagnostic: CodeAction[] = candidates.filter((a: CodeAction): boolean | undefined =>
    a.diagnostics?.some((d: Diagnostic): boolean => matchesLintRule(d, ruleConfig.rule)),
  );
  if (byDiagnostic.length > 0) {
    return byDiagnostic.find((a: CodeAction): boolean | undefined => a.isPreferred) ?? byDiagnostic[0];
  }

  // 3. Exact or token-bounded title match (handles "Fix perfectionist/sort-classes problem")
  const exactTitle = `Fix ${ruleConfig.rule} problem`;
  const exactMatch: CodeAction | undefined = candidates.find((a: CodeAction): boolean => a.title === exactTitle);
  if (exactMatch) {
    return exactMatch;
  }

  const ruleTokenRe = new RegExp(
    `${RULE_TOKEN_PREFIX_RE_STR}${escapeRegExp(ruleConfig.rule)}${RULE_TOKEN_SUFFIX_RE_STR}`,
  );
  const byTitle: CodeAction[] = candidates.filter((a: CodeAction): boolean => ruleTokenRe.test(a.title));
  if (byTitle.length > 0) {
    return byTitle.find((a: CodeAction): boolean | undefined => a.isPreferred) ?? byTitle[0];
  }

  // 4. Safe fallback for native rules with custom titles (e.g. "Remove the debugger statement."):
  // only apply if no other diagnostic overlaps this range and there is an unambiguous preferred fix.
  if (options.isSoleDiagnosticAtRange) {
    const preferred: CodeAction[] = candidates.filter((a: CodeAction): boolean | undefined => a.isPreferred);
    if (preferred.length === 1) {
      return preferred[0];
    }
  }

  return undefined;
}

function rangeKey(range: vscode.Range): string {
  return `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`;
}

/**
 * True overlap check — unlike Range.intersection(), adjacent non-empty ranges
 * such as [10:0, 20:0] and [20:0, 30:0] do NOT count as overlapping.
 */
function rangesOverlap(a: vscode.Range, b: vscode.Range): boolean {
  if (a.isEmpty && b.isEmpty) {
    return a.start.isEqual(b.start);
  }
  if (a.isEmpty) {
    return !a.start.isBefore(b.start) && !a.start.isAfter(b.end);
  }
  if (b.isEmpty) {
    return !b.start.isBefore(a.start) && !b.start.isAfter(a.end);
  }
  return a.start.isBefore(b.end) && b.start.isBefore(a.end);
}
