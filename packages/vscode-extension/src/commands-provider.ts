import * as vscode from "vscode";
import { renderTypeInfo } from "@prettify-ts/core/src/stringify";
import { reportedLimits } from "@prettify-ts/core/src/preview";
import { toggleEnabled, readSettings, supportedLanguages } from "./configuration";
import { sourceFor } from "./hover-provider";
import type { TypeClient } from "./type-client";
import type { TsgoClient } from "./tsgo-client";
// import type { InlayHint } from "@prettify-ts/core/src/tsgo/api-types";
// import type { TypeInfo } from "@prettify-ts/core/src/types";
import type { CodeAction, Command, Diagnostic, Disposable, TextEditor } from "vscode";

export const INSERT_INFERRED_TYPE_COMMAND = "prettify-ts.insertInferredType";
// export const RUN_ACTIONS_TYPE_COMMAND = "prettify-ts.runActions";
export const RUN_FIX_TYPE_COMMAND = "prettify-ts.runFix";
const EXECUTE_CODE_ACTION_PROVIDER_COMMAND = "vscode.executeCodeActionProvider";
const MAX_DISTANCE_PROXIMITY_CHARS = 3;

const NORMALIZE_RULE_ID_REGEX = /^([^()]+)\(([^()]+)\)$/;
const DISABLE_ITEM_REGEX = /^Disable\b/i;
const RULE_TOKEN_PREFIX_REGEX_STR = "(?:^|\\s)";
const RULE_TOKEN_SUFFIX_REGEX_STR = "(?:\\s|$)";
export type OxlintFixScope = "cursor" | "line" | "nearest";

export interface ApplyOxlintFixArgs {
  /** Rule ID in either "perfectionist/sort-classes" or "perfectionist(sort-classes)" form. */
  rule: string;
  /** Where to look for a matching diagnostic. Defaults to "cursor". */
  scope?: OxlintFixScope;
  /** Optional exact or regex fallback if a native rule uses a custom fix title on an overlapping range. */
  titlePattern?: string;
}

export function registerApplyOxlintFixCommand(context: vscode.ExtensionContext): void {
  const disposable: Disposable = vscode.commands.registerCommand(
    RUN_FIX_TYPE_COMMAND,
    async (rawArgs?: string | ApplyOxlintFixArgs): Promise<boolean> => {
      const editor: TextEditor | undefined = vscode.window.activeTextEditor;
      if (!editor) {
        return false;
      }

      const args: ApplyOxlintFixArgs | undefined = parseArgs(rawArgs);
      if (!args) {
        vscode.window.showWarningMessage(
          `${RUN_FIX_TYPE_COMMAND} requires a rule name (e.g. "perfectionist/sort-classes").`,
        );
        return false;
      }

      const { document, selection } = editor;
      const targetRule: string = normalizeRuleId(args.rule);
      const allDiagnostics: Diagnostic[] = vscode.languages.getDiagnostics(document.uri);

      const diagnostic: Diagnostic | undefined = findTargetDiagnostic(
        allDiagnostics,
        document,
        selection,
        targetRule,
        args.scope ?? "cursor",
      );
      if (!diagnostic) {
        return false;
      }

      const initialVersion: number = document.version;

      // Pass QuickFix as a string (.value) and a non-zero itemResolveCount
      // (omitting itemResolveCount defaults to 0 and leaves lazy edits unresolved).
      const items: (vscode.Command | vscode.CodeAction)[] = await vscode.commands.executeCommand<
        (vscode.Command | vscode.CodeAction)[]
      >(EXECUTE_CODE_ACTION_PROVIDER_COMMAND, document.uri, diagnostic.range, vscode.CodeActionKind.QuickFix.value, 50);

      // Bail out if the document changed while waiting on the language server.
      if (document.version !== initialVersion || !items?.length) {
        return false;
      }

      const overlappingCount: number = allDiagnostics.filter(
        (d: Diagnostic): boolean => d.range.intersection(diagnostic.range) !== undefined,
      ).length;

      const action: vscode.CodeAction | undefined = selectFixAction(items, targetRule, {
        isSoleDiagnosticAtRange: overlappingCount === 1,
        titlePattern: args.titlePattern,
      });

      if (!action) {
        return false;
      }

      return applyCodeAction(action);
    },
  );

  context.subscriptions.push(disposable);
}

function parseArgs(raw?: string | ApplyOxlintFixArgs): ApplyOxlintFixArgs | undefined {
  if (typeof raw === "string") {
    const rule: string = raw.trim();
    return rule ? { rule } : undefined;
  }
  if (raw && typeof raw.rule === "string" && raw.rule.trim()) {
    return { ...raw, rule: raw.rule.trim() };
  }
  return undefined;
}

/** Normalizes Oxlint's "plugin(rule)" diagnostic code to "plugin/rule". */
function normalizeRuleId(rule: string): string {
  const match: RegExpExecArray | null = NORMALIZE_RULE_ID_REGEX.exec(rule.trim());
  return match ? `${match[1]}/${match[2]}` : rule.trim();
}

function getDiagnosticCode(diagnostic: vscode.Diagnostic): string | undefined {
  if (diagnostic.code === undefined) {
    return undefined;
  }
  const value: string | number = typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code;
  return String(value);
}

function matchesOxlintRule(diagnostic: vscode.Diagnostic, normalizedTarget: string): boolean {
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

function findTargetDiagnostic(
  allDiagnostics: readonly vscode.Diagnostic[],
  document: vscode.TextDocument,
  selection: vscode.Selection,
  normalizedTarget: string,
  scope: OxlintFixScope,
): vscode.Diagnostic | undefined {
  const matching: Diagnostic[] = allDiagnostics.filter((d: Diagnostic): boolean =>
    matchesOxlintRule(d, normalizedTarget),
  );
  if (matching.length === 0) {
    return undefined;
  }

  const atCursor: Diagnostic | undefined = matching.find(
    (d: Diagnostic): boolean => d.range.intersection(selection) !== undefined,
  );
  if (scope === "cursor") {
    return atCursor;
  }

  if (atCursor) {
    return atCursor;
  }

  if (scope === "line") {
    const lineRange: vscode.Range = document.lineAt(selection.active.line).range;
    return matching.find((d: Diagnostic): boolean => d.range.intersection(lineRange) !== undefined);
  }

  // scope === 'nearest': pick the closest matching diagnostic by line distance
  const activeLine: number = selection.active.line;
  return matching.reduce((closest: Diagnostic, current: Diagnostic): Diagnostic =>
    lineDistance(current.range, activeLine) < lineDistance(closest.range, activeLine) ? current : closest,
  );
}

function lineDistance(range: vscode.Range, line: number): number {
  if (line < range.start.line) {
    return range.start.line - line;
  }
  if (line > range.end.line) {
    return line - range.end.line;
  }
  return 0;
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
  normalizedTarget: string,
  options: { isSoleDiagnosticAtRange: boolean; titlePattern?: string },
): vscode.CodeAction | undefined {
  const candidates: vscode.CodeAction[] = items.filter((item: CodeAction | Command): item is vscode.CodeAction => {
    if (!isCodeAction(item) || item.disabled) {
      return false;
    }
    if (!item.edit && !item.command) {
      return false;
    }
    if (item.kind && !vscode.CodeActionKind.QuickFix.contains(item.kind)) {
      return false;
    }
    // Never pick Oxlint's suppressions ("Disable ... for this line / whole file").
    if (DISABLE_ITEM_REGEX.test(item.title)) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return undefined;
  }

  // 1. Explicit title override if configured in keybindings.json
  if (options.titlePattern) {
    const customRe = new RegExp(options.titlePattern, "i");
    const customMatch: CodeAction | undefined = candidates.find((a: CodeAction): boolean => customRe.test(a.title));
    if (customMatch) {
      return customMatch;
    }
  }

  // 2. If Oxlint starts populating action.diagnostics in the future, prefer that
  const byDiagnostic: CodeAction[] = candidates.filter((a: CodeAction): boolean | undefined =>
    a.diagnostics?.some((d: Diagnostic): boolean => matchesOxlintRule(d, normalizedTarget)),
  );
  if (byDiagnostic.length > 0) {
    return byDiagnostic.find((a: CodeAction): boolean | undefined => a.isPreferred) ?? byDiagnostic[0];
  }

  // 3. Exact or token-bounded title match (handles "Fix perfectionist/sort-classes problem")
  const exactTitle = `Fix ${normalizedTarget} problem`;
  const exactMatch: CodeAction | undefined = candidates.find((a: CodeAction): boolean => a.title === exactTitle);
  if (exactMatch) {
    return exactMatch;
  }

  const ruleTokenRe = new RegExp(
    `${RULE_TOKEN_PREFIX_REGEX_STR}${escapeRegExp(normalizedTarget)}${RULE_TOKEN_SUFFIX_REGEX_STR}`,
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

async function applyCodeAction(action: vscode.CodeAction): Promise<boolean> {
  if (action.edit) {
    const applied = await vscode.workspace.applyEdit(action.edit);
    if (!applied) {
      return false;
    }
  }

  if (action.command) {
    await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments ?? []));
  }

  return true;
}

// function findNearestHint(
//   inlayEntries: readonly vscode.InlayHint[],
//   cursor: vscode.Position,
// ): vscode.InlayHint | undefined {
//   let best: vscode.InlayHint | undefined;
//   let bestDist: number = Infinity;

//   for (const entry of inlayEntries) {
//     if (entry.position.line !== cursor.line) continue;
//     const dist: number = Math.abs(entry.position.character - cursor.character);
//     if (dist <= MAX_DISTANCE_PROXIMITY_CHARS && dist < bestDist) {
//       best = entry;
//       bestDist = dist;
//     }
//   }
//   return best;
// }

// function findNearestHint(
//   inlayEntries: readonly vscode.InlayHint[],
//   cursor: vscode.Position,
// ): vscode.InlayHint | undefined {
//   const { line, character } = cursor;
//   let low: number = 0;
//   let high: number = inlayEntries.length;

//   while (low < high) {
//     const mid: number = Math.floor((low + high) / 2);
//     const position: vscode.Position = inlayEntries[mid]!.position;

//     if (position.line < line || (position.line === line && position.character <= character)) {
//       low = mid + 1;
//     } else {
//       high = mid;
//     }
//   }

//   const hint: vscode.InlayHint | undefined = inlayEntries[low];
//   if (hint === undefined || hint.position.line !== line) {
//     return undefined;
//   }

//   return hint.position.character - character <= MAX_DISTANCE_PROXIMITY_CHARS ? hint : undefined;
// }

// function findNearestHint(
//   inlayEntries: readonly vscode.InlayHint[],
//   cursorPositionToLineEnd: vscode.Range,
// ): vscode.InlayHint | undefined {
//   const character: number = cursorPositionToLineEnd.start.character;

//   if (inlayEntries[0]!.position.character - character <= MAX_DISTANCE_PROXIMITY_CHARS) {
//     return inlayEntries[0];
//   }
//   return undefined;
// }

export function getInlayHintLabel({ label }: vscode.InlayHint): string {
  if (typeof label === "string") {
    return label;
  }

  let result: string = "";
  for (const part of label) {
    result += part.value;
  }
  return result;
}

export function registerCommands(context: vscode.ExtensionContext, client: TypeClient, tsgo: TsgoClient): void {
  // registerApplyOxlintFixCommand(context);
  // async function insertInferredType(uri: vscode.Uri, position: vscode.Position, label: string): Promise<void> {
  //   const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
  //   if (!editor || editor.document.uri.toString() !== uri.toString()) {
  //     return;
  //   }

  //   await editor.edit((editBuilder: vscode.TextEditorEdit): void => {
  //     editBuilder.insert(position, label);
  //   });
  // }

  async function insertInferredType(editor: vscode.TextEditor): Promise<void> {
    const { document, selection } = editor;
    const activeSelectionPosition: vscode.Position = selection.active;
    const cursorPositionToLineEnd: vscode.Range = new vscode.Range(
      activeSelectionPosition,
      document.lineAt(activeSelectionPosition.line).range.end,
    );
    // const settings = readSettings(document, true);

    // await vscode.window.withProgress(
    //   {
    //     location: vscode.ProgressLocation.Notification,
    //     title: "Inserting inferred type",
    //     cancellable: true,
    //   },
    //   async (_, token) => {
    const inlayHintsFromProvider: vscode.InlayHint[] = await vscode.commands.executeCommand<vscode.InlayHint[]>(
      "vscode.executeInlayHintProvider",
      document.uri,
      cursorPositionToLineEnd,
    );
    const inlaysToCheck: vscode.InlayHint[] = [];
    const inlayHintsFromProviderLength: number = inlayHintsFromProvider.length;
    for (let i: number = 0; i < inlayHintsFromProviderLength; i++) {
      const hint: vscode.InlayHint = inlayHintsFromProvider[i]!;
      if (hint.kind === 1) {
        inlaysToCheck.push(hint);
      }
    }
    if (!inlaysToCheck?.length) {
      client.log("No inlay hints found for the current line.");
      return;
    }

    // client.log(`Active Selection: ${JSON.stringify(activeSelectionPosition, null, 2)}`);
    // client.log(`Cursor Position to Line End: ${JSON.stringify(cursorPositionToLineEnd, null, 2)}`);
    // client.log(`Inlay hint targets: ${JSON.stringify(hints, null, 2)}`);

    const nearestHintCandidate: vscode.InlayHint = inlaysToCheck[0]!;

    if (
      !(
        nearestHintCandidate.position.character - cursorPositionToLineEnd.start.character <=
        MAX_DISTANCE_PROXIMITY_CHARS
      )
    ) {
      client.log("No nearest inlay hint found for the current line.");
      return;
    }

    // client.log(`Nearest Inlay hint target: ${JSON.stringify(nearestHintCandidate, null, 2)}`);
    // const info: TypeInfo | undefined = await tsgo.request(
    //   document,
    //   nearHintCandidate.position,
    //   settings.options,
    //   token,
    // );
    // if (token.isCancellationRequested) {
    //   return;
    // }
    // if (!info) {
    //   void vscode.window.showErrorMessage(
    //     "No type information found. See the Prettify TS output for request errors.",
    //   );
    //   return;
    // }
    // Copies are never cut by Max Characters; that setting only limits hover previews.
    // const text: string = renderTypeInfo(info, settings.indentation);
    // const limits: string[] = reportedLimits(info);
    // client.log(text + (limits.length ? "\n/* Expansion limited: " + limits.join(", ") + " */" : ""));
    // await vscode.env.clipboard.writeText(
    //   text + (limits.length ? "\n/* Expansion limited: " + limits.join(", ") + " */" : ""),
    // );
    // void vscode.window.showInformationMessage(
    //   limits.length ? "Type copied with expansion limits." : "Type copied to clipboard",
    // );

    const nearestHintCandidateLabel: string = getInlayHintLabel(nearestHintCandidate);
    // edit.insert(nearestHintCandidate.position, nearestHintCandidateLabel);
    await editor.edit((editBuilder: vscode.TextEditorEdit): void => {
      editBuilder.insert(nearestHintCandidate.position, nearestHintCandidateLabel);
    });
    // },
    // );
  }

  async function copyType(full: boolean): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !supportedLanguages.includes(editor.document.languageId)) {
      void vscode.window.showInformationMessage("Open a TypeScript, JavaScript, or Vue document to copy its type.");
      return;
    }
    const document = editor.document;
    const position = editor.selection.active;
    const settings = readSettings(document, full, true);
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: full ? "Expanding type" : "Copying type",
        cancellable: true,
      },
      async (_, token) => {
        const info = await sourceFor(document, client, tsgo).request(document, position, settings.options, token);
        if (token.isCancellationRequested) return;
        if (!info) {
          void vscode.window.showErrorMessage(
            "No type information found. See the Prettify TS output for request errors.",
          );
          return;
        }
        // Copies are never cut by Max Characters; that setting only limits hover previews.
        const text = renderTypeInfo(info, settings.indentation);
        const limits = reportedLimits(info);
        await vscode.env.clipboard.writeText(
          text + (limits.length ? "\n/* Expansion limited: " + limits.join(", ") + " */" : ""),
        );
        void vscode.window.showInformationMessage(
          limits.length ? "Type copied with expansion limits." : "Type copied to clipboard",
        );
      },
    );
  }
  for (const [command, full] of [
    ["prettify-ts.copyPrettifiedType", false],
    ["prettify-ts.fullCopyPrettifiedType", true],
  ] as const) {
    context.subscriptions.push(
      vscode.commands.registerCommand(command, () =>
        copyType(full).catch((error: unknown) => {
          client.log(error);
          void vscode.window.showErrorMessage("Failed to copy type. See the Prettify TS output for details.");
        }),
      ),
    );
  }
  context.subscriptions.push(vscode.commands.registerCommand("prettify-ts.toggle", toggleEnabled));

  // context.subscriptions.push(
  //   vscode.commands.registerCommand(
  //     INSERT_INFERRED_TYPE_COMMAND,
  //     (uri: vscode.Uri, position: vscode.Position, label: string): Promise<void> =>
  //       insertInferredType(uri, position, label).catch((error: unknown): void => {
  //         client.log(error);
  //         void vscode.window.showErrorMessage(
  //           "Failed to insert inferred type. See the Prettify TS output for details.",
  //         );
  //       }),
  //   ),
  // );
  context.subscriptions.push(
    vscode.commands.registerCommand(INSERT_INFERRED_TYPE_COMMAND, async (): Promise<void> => {
      const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }

      try {
        await insertInferredType(editor);
      } catch (error: unknown) {
        client.log(error);
        void vscode.window.showErrorMessage("Failed to insert inferred type. See the Prettify TS output for details.");
      }
    }),
  );
  // context.subscriptions.push(
  //   vscode.commands.registerCommand(RUN_ACTIONS_TYPE_COMMAND, async (): Promise<void> => {
  //     const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
  //     if (!editor) {
  //       return;
  //     }

  //     const uri: vscode.Uri = editor.document.uri;
  //     const selection: vscode.Selection = editor.selection;

  //     // 1. Inspect diagnostics intersecting the current selection/cursor
  //     const diagnostics: vscode.Diagnostic[] = vscode.languages
  //       .getDiagnostics(uri)
  //       .filter((d: vscode.Diagnostic): boolean => d.range.intersection(selection) !== undefined);

  //     client.log(`=== Diagnostics at cursor (${diagnostics.length}) ===`);
  //     for (const d of diagnostics) {
  //       client.log(
  //         JSON.stringify(
  //           {
  //             source: d.source,
  //             code: typeof d.code === "object" ? d.code.value : d.code,
  //             message: d.message,
  //             range: `${d.range.start.line + 1}:${d.range.start.character + 1}`,
  //           },
  //           null,
  //           2,
  //         ),
  //       );
  //     }
  //     // 2. Inspect all code actions returned at the current selection
  //     const actions: (vscode.CodeAction | vscode.Command)[] = await vscode.commands.executeCommand<
  //       (vscode.Command | vscode.CodeAction)[]
  //     >(
  //       "vscode.executeCodeActionProvider",
  //       uri,
  //       selection,
  //       undefined, // Omit kind to see QuickFix, Source, Refactor, etc.
  //       20,
  //     );

  //     client.log(`\n=== Code Actions (${actions?.length ?? 0}) ===`);
  //     for (const item of actions ?? []) {
  //       if ("kind" in item || "edit" in item || "diagnostics" in item) {
  //         const action = item as vscode.CodeAction;
  //         client.log(
  //           JSON.stringify(
  //             {
  //               title: action.title,
  //               kind: action.kind?.value,
  //               isPreferred: action.isPreferred ?? false,
  //               hasEdit: Boolean(action.edit),
  //               editCount: action.edit?.get(uri).length ?? 0,
  //               command: action.command?.command,
  //               diagnostics: action.diagnostics?.map(
  //                 (d: vscode.Diagnostic): { source: string | undefined; code: string | number | undefined } => ({
  //                   source: d.source,
  //                   code: typeof d.code === "object" ? d.code.value : d.code,
  //                 }),
  //               ),
  //             },
  //             null,
  //             2,
  //           ),
  //         );
  //       } else {
  //         client.log(JSON.stringify({ legacyCommand: item.command, title: item.title }, null, 2));
  //       }
  //     }
  //   }),
  // );
}
