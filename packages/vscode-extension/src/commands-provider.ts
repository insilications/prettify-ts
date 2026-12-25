import * as vscode from "vscode";
import { renderTypeInfo } from "@prettify-ts/core/src/stringify";
import { reportedLimits } from "@prettify-ts/core/src/preview";
import { toggleEnabled, readSettings, supportedLanguages } from "./configuration";
import { sourceFor } from "./hover-provider";
import type { TypeClient } from "./type-client";
import type { TsgoClient } from "./tsgo-client";
import type { InlayHint } from "@prettify-ts/core/src/tsgo/api-types";
import type { TypeInfo } from "@prettify-ts/core/src/types";

export const INSERT_INFERRED_TYPE_COMMAND = "prettify-ts.insertInferredType";
export const RUN_ACTIONS_TYPE_COMMAND = "prettify-ts.runActions";
// export const INSERT_INFERRED_TYPE_COMMAND2 = "prettify-ts.insertInferredType2";
const MAX_DISTANCE_PROXIMITY_CHARS = 3;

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
  context.subscriptions.push(
    vscode.commands.registerCommand(RUN_ACTIONS_TYPE_COMMAND, async (): Promise<void> => {
      const editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }

      const uri: vscode.Uri = editor.document.uri;
      const selection: vscode.Selection = editor.selection;

      // 1. Inspect diagnostics intersecting the current selection/cursor
      const diagnostics: vscode.Diagnostic[] = vscode.languages
        .getDiagnostics(uri)
        .filter((d: vscode.Diagnostic): boolean => d.range.intersection(selection) !== undefined);

      client.log(`=== Diagnostics at cursor (${diagnostics.length}) ===`);
      for (const d of diagnostics) {
        client.log(
          JSON.stringify(
            {
              source: d.source,
              code: typeof d.code === "object" ? d.code.value : d.code,
              message: d.message,
              range: `${d.range.start.line + 1}:${d.range.start.character + 1}`,
            },
            null,
            2,
          ),
        );
      }
      // 2. Inspect all code actions returned at the current selection
      const actions: (vscode.CodeAction | vscode.Command)[] = await vscode.commands.executeCommand<
        (vscode.Command | vscode.CodeAction)[]
      >(
        "vscode.executeCodeActionProvider",
        uri,
        selection,
        undefined, // Omit kind to see QuickFix, Source, Refactor, etc.
        20,
      );

      client.log(`\n=== Code Actions (${actions?.length ?? 0}) ===`);
      for (const item of actions ?? []) {
        if ("kind" in item || "edit" in item || "diagnostics" in item) {
          const action = item as vscode.CodeAction;
          client.log(
            JSON.stringify(
              {
                title: action.title,
                kind: action.kind?.value,
                isPreferred: action.isPreferred ?? false,
                hasEdit: Boolean(action.edit),
                editCount: action.edit?.get(uri).length ?? 0,
                command: action.command?.command,
                diagnostics: action.diagnostics?.map(
                  (d: vscode.Diagnostic): { source: string | undefined; code: string | number | undefined } => ({
                    source: d.source,
                    code: typeof d.code === "object" ? d.code.value : d.code,
                  }),
                ),
              },
              null,
              2,
            ),
          );
        } else {
          client.log(JSON.stringify({ legacyCommand: item.command, title: item.title }, null, 2));
        }
      }
    }),
  );
}
