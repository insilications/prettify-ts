import type {
  CancellationToken,
  CodeAction,
  CodeActionContext,
  CodeActionKind,
  Command,
  Diagnostic,
  Disposable,
  ExtensionContext,
  Range,
  Selection,
  TextDocument,
  TextEdit,
} from "vscode";
import * as vscode from "vscode";

export const SAVE_FIXES_KIND: CodeActionKind = vscode.CodeActionKind.Source.append("prettify-ts.saveFixes");

const SUPPORTED_LANGUAGES = ["typescript", "typescriptreact", "javascript", "javascriptreact"] as const;

const QUICK_FIX_KIND: CodeActionKind = vscode.CodeActionKind.QuickFix;
const QUICK_FIX_KIND_VALUE: string = QUICK_FIX_KIND.value;

const RULE_TOKEN_PREFIX_RE_STR = "(?:^|[^a-zA-Z0-9/_-])";
const RULE_TOKEN_SUFFIX_RE_STR = "(?=$|[^a-zA-Z0-9/_-])";

const ESCAPE_REGEXP_RE = /[.*+?^${}()|[\]\\]/g;
const DISABLE_ACTION_TITLE_RE = /^Disable\b/i;

const CLOSE_PAREN_CHAR_CODE = 41; // ')'

interface CompiledRuleConfig {
  readonly rule: string;
  readonly eslintAlias: string | undefined;
  readonly exactTitle: string;
  readonly ruleTokenRe: RegExp;
  readonly titlePattern: RegExp | undefined;
}

interface CompiledRulesBundle {
  readonly rules: readonly CompiledRuleConfig[];
  readonly targetKeys: ReadonlySet<string>;
}

interface RangeSpan {
  readonly sl: number;
  readonly sc: number;
  readonly el: number;
  readonly ec: number;
  readonly isEmpty: boolean;
}

export function registerSaveFixesActionProvider(context: ExtensionContext): void {
  const inFlight = new Set<string>();
  const configCache = new Map<string, CompiledRulesBundle>();

  const getCompiledRules = (document: TextDocument): CompiledRulesBundle => {
    const folderUri: string = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() ?? "";
    const cacheKey = `${folderUri}\0${document.languageId}`;
    const cached: CompiledRulesBundle | undefined = configCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const compiled: CompiledRulesBundle = compileConfiguredRules(document);
    configCache.set(cacheKey, compiled);
    return compiled;
  };

  const configWatcher: Disposable = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("prettify-ts.saveFixes.rules")) {
      configCache.clear();
    }
  });

  const folderWatcher: Disposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    configCache.clear();
  });

  const provider: vscode.CodeActionProvider = {
    async provideCodeActions(
      document: TextDocument,
      _range: Range | Selection,
      actionContext: CodeActionContext,
      token: CancellationToken,
    ): Promise<CodeAction[] | undefined> {
      // Only run when explicitly requested (e.g. editor.codeActionsOnSave or Source Action menu).
      // This avoids work on normal lightbulb queries and prevents recursion on QuickFix calls below.
      if (!actionContext.only?.contains(SAVE_FIXES_KIND) || token.isCancellationRequested) {
        return undefined;
      }

      const uriKey: string = document.uri.toString();
      if (inFlight.has(uriKey)) {
        return undefined;
      }

      const { rules: configuredRules, targetKeys } = getCompiledRules(document);
      if (configuredRules.length === 0) {
        return undefined;
      }

      const allDiagnostics: Diagnostic[] = vscode.languages.getDiagnostics(document.uri);
      if (allDiagnostics.length === 0) {
        return undefined;
      }

      // Single-pass index of Oxc diagnostics matching at least one configured rule.
      const diagnosticsByRule = new Map<string, Diagnostic[]>();
      for (const diagnostic of allDiagnostics) {
        if (diagnostic.source !== "oxc") {
          continue;
        }
        const rawCode: string | undefined = getDiagnosticCode(diagnostic);
        if (!rawCode) {
          continue;
        }
        const normalizedCode: string = normalizeRuleId(rawCode);
        if (!targetKeys.has(normalizedCode)) {
          continue;
        }
        const bucket: Diagnostic[] | undefined = diagnosticsByRule.get(normalizedCode);
        if (bucket !== undefined) {
          bucket.push(diagnostic);
        } else {
          diagnosticsByRule.set(normalizedCode, [diagnostic]);
        }
      }

      if (diagnosticsByRule.size === 0) {
        return undefined;
      }

      inFlight.add(uriKey);
      try {
        const initialVersion: number = document.version;
        const acceptedSpans: RangeSpan[] = [];
        const collectedEdits: TextEdit[] = [];
        const rangeCandidateCache = new Map<string, readonly CodeAction[]>();

        for (const ruleConfig of configuredRules) {
          const directMatches: Diagnostic[] | undefined = diagnosticsByRule.get(ruleConfig.rule);
          const aliasMatches: Diagnostic[] | undefined =
            ruleConfig.eslintAlias !== undefined ? diagnosticsByRule.get(ruleConfig.eslintAlias) : undefined;

          if (directMatches === undefined && aliasMatches === undefined) {
            continue;
          }

          for (let groupIdx = 0; groupIdx < 2; groupIdx++) {
            const matching: Diagnostic[] | undefined = groupIdx === 0 ? directMatches : aliasMatches;
            if (matching === undefined) {
              continue;
            }

            for (const diagnostic of matching) {
              if (token.isCancellationRequested || document.version !== initialVersion) {
                return undefined;
              }

              const diagnosticSpan: RangeSpan = toRangeSpan(diagnostic.range);

              // Skip diagnostics already covered by an accepted edit (e.g. multiple
              // sort-classes diagnostics inside the same class rewrite).
              if (findNonOverlappingInsertIndex(acceptedSpans, diagnosticSpan) === -1) {
                continue;
              }

              const cacheKey: string = spanKey(diagnosticSpan);
              let candidates: readonly CodeAction[] | undefined = rangeCandidateCache.get(cacheKey);
              if (candidates === undefined) {
                try {
                  const fetched: (Command | CodeAction)[] | undefined = await vscode.commands.executeCommand<
                    (Command | CodeAction)[] | undefined
                  >("vscode.executeCodeActionProvider", document.uri, diagnostic.range, QUICK_FIX_KIND_VALUE, 50);
                  candidates = fetched !== undefined && fetched.length > 0 ? filterFixCandidates(fetched) : [];
                } catch {
                  // Don't fail save if the language server is restarting.
                  candidates = [];
                }
                rangeCandidateCache.set(cacheKey, candidates);
              }

              if (token.isCancellationRequested || document.version !== initialVersion) {
                return undefined;
              }
              if (candidates.length === 0) {
                continue;
              }

              const action: CodeAction | undefined = selectFixAction(
                candidates,
                ruleConfig,
                allDiagnostics,
                diagnosticSpan,
              );

              // Only merge single-file WorkspaceEdits so we never half-apply a multi-file edit.
              const edit: vscode.WorkspaceEdit | undefined = action?.edit;
              if (!edit || edit.size !== 1) {
                continue;
              }

              const textEdits: TextEdit[] = edit.get(document.uri);
              const editCount: number = textEdits.length;
              if (editCount === 0) {
                continue;
              }

              if (editCount === 1) {
                const onlyEdit: TextEdit | undefined = textEdits[0];
                if (onlyEdit === undefined) {
                  continue;
                }
                const editSpan: RangeSpan = toRangeSpan(onlyEdit.range);
                const insertIdx: number = findNonOverlappingInsertIndex(acceptedSpans, editSpan);
                if (insertIdx === -1) {
                  continue;
                }
                insertAt(acceptedSpans, insertIdx, editSpan);
                collectedEdits.push(onlyEdit);
              } else {
                const editSpans: RangeSpan[] = [];
                let conflicts = false;
                for (const textEdit of textEdits) {
                  const editSpan: RangeSpan = toRangeSpan(textEdit.range);
                  if (findNonOverlappingInsertIndex(acceptedSpans, editSpan) === -1) {
                    conflicts = true;
                    break;
                  }
                  const localIdx: number = findNonOverlappingInsertIndex(editSpans, editSpan);
                  if (localIdx === -1) {
                    conflicts = true;
                    break;
                  }
                  insertAt(editSpans, localIdx, editSpan);
                }
                if (conflicts) {
                  continue;
                }
                for (const editSpan of editSpans) {
                  insertAt(acceptedSpans, lowerBoundByStart(acceptedSpans, editSpan.sl, editSpan.sc), editSpan);
                }
                for (const textEdit of textEdits) {
                  collectedEdits.push(textEdit);
                }
              }
            }
          }
        }

        if (collectedEdits.length === 0) {
          return undefined;
        }

        const mergedEdit = new vscode.WorkspaceEdit();
        mergedEdit.set(document.uri, collectedEdits);
        const result = new vscode.CodeAction("Apply configured save fixes", SAVE_FIXES_KIND);
        result.edit = mergedEdit;
        return [result];
      } finally {
        inFlight.delete(uriKey);
      }
    },
  };

  const providerDisposable: Disposable = vscode.languages.registerCodeActionsProvider(SUPPORTED_LANGUAGES, provider, {
    providedCodeActionKinds: [SAVE_FIXES_KIND],
  });

  context.subscriptions.push(providerDisposable, configWatcher, folderWatcher);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function compileConfiguredRules(document: TextDocument): CompiledRulesBundle {
  const raw: unknown = vscode.workspace.getConfiguration("prettify-ts", document).get<unknown>("saveFixes.rules", []);

  if (!Array.isArray(raw)) {
    return { rules: [], targetKeys: new Set<string>() };
  }

  const seen = new Set<string>();
  const targetKeys = new Set<string>();
  const rules: CompiledRuleConfig[] = [];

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

    // Allow bare core rule names like "no-debugger" to match "eslint(no-debugger)".
    const eslintAlias: string | undefined = rule.includes("/") ? undefined : `eslint/${rule}`;
    targetKeys.add(rule);
    if (eslintAlias !== undefined) {
      targetKeys.add(eslintAlias);
    }

    let titlePattern: RegExp | undefined;
    if (rawTitlePattern?.trim()) {
      try {
        titlePattern = new RegExp(rawTitlePattern, "i");
      } catch {
        // Ignore malformed regex in settings rather than breaking save.
      }
    }

    rules.push({
      rule,
      eslintAlias,
      exactTitle: `Fix ${rule} problem`,
      ruleTokenRe: new RegExp(`${RULE_TOKEN_PREFIX_RE_STR}${escapeRegExp(rule)}${RULE_TOKEN_SUFFIX_RE_STR}`),
      titlePattern,
    });
  }

  return { rules, targetKeys };
}

/** Normalizes Oxlint's "plugin(rule)" diagnostic code to "plugin/rule". */
function normalizeRuleId(rule: string): string {
  const trimmed: string = rule.trim();
  const len: number = trimmed.length;
  if (len < 4 || trimmed.charCodeAt(len - 1) !== CLOSE_PAREN_CHAR_CODE) {
    return trimmed;
  }

  const openIdx: number = trimmed.indexOf("(");
  if (openIdx <= 0 || openIdx === len - 2) {
    return trimmed;
  }

  // Match /^([^()]+)\(([^()]+)\)$/ without regex/capture-array overhead.
  if (trimmed.indexOf("(", openIdx + 1) !== -1 || trimmed.indexOf(")") !== len - 1) {
    return trimmed;
  }

  return `${trimmed.slice(0, openIdx)}/${trimmed.slice(openIdx + 1, len - 1)}`;
}

function getDiagnosticCode(diagnostic: Diagnostic): string | undefined {
  const { code } = diagnostic;
  if (code === undefined) {
    return undefined;
  }
  const value: string | number = typeof code === "object" ? code.value : code;
  return typeof value === "string" ? value : String(value);
}

function matchesLintRule(diagnostic: Diagnostic, ruleConfig: CompiledRuleConfig): boolean {
  if (diagnostic.source !== "oxc") {
    return false;
  }
  const rawCode: string | undefined = getDiagnosticCode(diagnostic);
  if (!rawCode) {
    return false;
  }
  const normalizedCode: string = normalizeRuleId(rawCode);
  return normalizedCode === ruleConfig.rule || normalizedCode === ruleConfig.eslintAlias;
}

function isCodeAction(item: Command | CodeAction): item is CodeAction {
  // Legacy vscode.Command always has a string `command`; CodeAction has `command?: Command`.
  return typeof item.command !== "string";
}

function escapeRegExp(value: string): string {
  return value.replace(ESCAPE_REGEXP_RE, "\\$&");
}

function filterFixCandidates(items: readonly (Command | CodeAction)[]): CodeAction[] {
  const candidates: CodeAction[] = [];
  for (const item of items) {
    if (!isCodeAction(item) || item.disabled) {
      continue;
    }
    // Only merge pure WorkspaceEdit fixes; skip command-backed actions we can't merge safely.
    if (!item.edit || item.command) {
      continue;
    }
    if (item.kind && !QUICK_FIX_KIND.contains(item.kind)) {
      continue;
    }
    // Never pick Oxlint's suppressions ("Disable ... for this line / whole file").
    if (DISABLE_ACTION_TITLE_RE.test(item.title)) {
      continue;
    }
    candidates.push(item);
  }
  return candidates;
}

function selectFixAction(
  candidates: readonly CodeAction[],
  ruleConfig: CompiledRuleConfig,
  allDiagnostics: readonly Diagnostic[],
  diagnosticSpan: RangeSpan,
): CodeAction | undefined {
  // 1. Explicit title override configured in settings.json
  if (ruleConfig.titlePattern !== undefined) {
    const { titlePattern } = ruleConfig;
    for (const candidate of candidates) {
      if (titlePattern.test(candidate.title)) {
        return candidate;
      }
    }
  }

  // 2. If Oxlint populates action.diagnostics, prefer matching on that
  let firstDiagMatch: CodeAction | undefined;
  for (const candidate of candidates) {
    const { diagnostics } = candidate;
    if (diagnostics !== undefined) {
      let matched: boolean = false;
      for (const d of diagnostics) {
        if (matchesLintRule(d, ruleConfig)) {
          matched = true;
          break;
        }
      }
      if (matched) {
        if (candidate.isPreferred) {
          return candidate;
        }
        firstDiagMatch ??= candidate;
      }
    }
  }
  if (firstDiagMatch !== undefined) {
    return firstDiagMatch;
  }

  // 3. Exact or token-bounded title match (handles "Fix perfectionist/sort-classes problem")
  const { exactTitle, ruleTokenRe } = ruleConfig;
  for (const candidate of candidates) {
    if (candidate.title === exactTitle) {
      return candidate;
    }
  }

  let firstTitleMatch: CodeAction | undefined;
  for (const candidate of candidates) {
    if (ruleTokenRe.test(candidate.title)) {
      if (candidate.isPreferred) {
        return candidate;
      }
      firstTitleMatch ??= candidate;
    }
  }
  if (firstTitleMatch !== undefined) {
    return firstTitleMatch;
  }

  // 4. Safe fallback for native rules with custom titles (e.g. "Remove the debugger statement."):
  // only apply if no other diagnostic overlaps this range and there is an unambiguous preferred fix.
  let solePreferred: CodeAction | undefined;
  for (const candidate of candidates) {
    if (candidate.isPreferred) {
      if (solePreferred !== undefined) {
        return undefined;
      }
      solePreferred = candidate;
    }
  }
  if (solePreferred !== undefined && isSoleDiagnosticAtRange(allDiagnostics, diagnosticSpan)) {
    return solePreferred;
  }

  return undefined;
}

function isSoleDiagnosticAtRange(allDiagnostics: readonly Diagnostic[], target: RangeSpan): boolean {
  let hits = 0;
  for (const d of allDiagnostics) {
    const { start, end } = d.range;
    // Equivalent to d.range.intersection(targetRange) !== undefined without allocating a Range.
    if (
      comparePos(start.line, start.character, target.el, target.ec) <= 0 &&
      comparePos(target.sl, target.sc, end.line, end.character) <= 0
    ) {
      if (++hits > 1) {
        return false;
      }
    }
  }
  return hits === 1;
}

function toRangeSpan(range: Range): RangeSpan {
  const { start, end } = range;
  const sl: number = start.line;
  const sc: number = start.character;
  const el: number = end.line;
  const ec: number = end.character;
  return { sl, sc, el, ec, isEmpty: sl === el && sc === ec };
}

function spanKey(span: RangeSpan): string {
  return `${span.sl}:${span.sc}-${span.el}:${span.ec}`;
}

function comparePos(l1: number, c1: number, l2: number, c2: number): number {
  return l1 !== l2 ? l1 - l2 : c1 - c2;
}

/**
 * True overlap check — unlike Range.intersection(), adjacent non-empty ranges
 * such as [10:0, 20:0] and [20:0, 30:0] do NOT count as overlapping.
 */
function spansOverlap(a: RangeSpan, b: RangeSpan): boolean {
  if (a.isEmpty) {
    if (b.isEmpty) {
      return a.sl === b.sl && a.sc === b.sc;
    }
    return comparePos(a.sl, a.sc, b.sl, b.sc) >= 0 && comparePos(a.sl, a.sc, b.el, b.ec) <= 0;
  }
  if (b.isEmpty) {
    return comparePos(b.sl, b.sc, a.sl, a.sc) >= 0 && comparePos(b.sl, b.sc, a.el, a.ec) <= 0;
  }
  return comparePos(a.sl, a.sc, b.el, b.ec) < 0 && comparePos(b.sl, b.sc, a.el, a.ec) < 0;
}

function lowerBoundByStart(spans: readonly RangeSpan[], sl: number, sc: number): number {
  let lo: number = 0;
  let hi: number = spans.length;
  while (lo < hi) {
    const mid: number = (lo + hi) >>> 1;
    const s: RangeSpan | undefined = spans[mid];
    if (s !== undefined && comparePos(s.sl, s.sc, sl, sc) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Returns the sorted insertion index if `target` does not overlap any span in
 * `spans` (which must be sorted and mutually non-overlapping), or `-1` on overlap.
 */
function findNonOverlappingInsertIndex(spans: readonly RangeSpan[], target: RangeSpan): number {
  const len: number = spans.length;
  if (len === 0) {
    return 0;
  }
  const idx: number = lowerBoundByStart(spans, target.sl, target.sc);
  if (idx > 0) {
    const prev: RangeSpan | undefined = spans[idx - 1];
    if (prev !== undefined && spansOverlap(prev, target)) {
      return -1;
    }
  }
  if (idx < len) {
    const next: RangeSpan | undefined = spans[idx];
    if (next !== undefined && spansOverlap(next, target)) {
      return -1;
    }
  }
  return idx;
}

function insertAt(spans: RangeSpan[], index: number, span: RangeSpan): void {
  if (index === spans.length) {
    spans.push(span);
  } else {
    spans.splice(index, 0, span);
  }
}
