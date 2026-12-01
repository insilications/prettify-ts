import * as vscode from "vscode";
import type { CodeAction, CodeActionKind } from "vscode";
import type { TsgoClient } from "./tsgo-client";
import type { TypeClient } from "./type-client";
import { supportedLanguages } from "./configuration";
import type { DocumentUri, InlayHint } from "@prettify-ts/core/src/tsgo/api-types";

export const HINT_ACTION_KIND: CodeActionKind = vscode.CodeActionKind.QuickFix.append(
  "prettify-ts.insertInferredTypeAction",
);

const PROXIMITY_CHARS = 3;

function findNearestHint(
  inlayEntries: readonly InlayHint[],
  cursor: vscode.Position,
  maxDistance: number = PROXIMITY_CHARS,
): InlayHint | undefined {
  let best: InlayHint | undefined;
  let bestDist: number = Infinity;

  for (const entry of inlayEntries) {
    if (entry.position.line !== cursor.line) continue;
    const dist: number = Math.abs(entry.position.character - cursor.character);
    if (dist <= maxDistance && dist < bestDist) {
      best = entry;
      bestDist = dist;
    }
  }
  return best;
}

export function getInlayHintLabel({ label }: InlayHint): string {
  if (typeof label === "string") {
    return label;
  }

  let result: string = "";
  for (const part of label) {
    result += part.value;
  }
  return result;
}

class RangeScopedHintCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds: CodeActionKind[] = [HINT_ACTION_KIND];

  constructor(
    private readonly client: TypeClient,
    readonly tsgo: TsgoClient,
  ) {}

  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): CodeAction[] {
    // If VS Code requested a specific kind, check with intersects() — not contains()
    if (context.only && !context.only.intersects(HINT_ACTION_KIND)) {
      return [];
    }

    const actions: vscode.CodeAction[] = [];
    const nativeInlays: Map<DocumentUri, InlayHint[]> = this.tsgo.nativeInlays;
    const inlaysForDocument: InlayHint[] | undefined = nativeInlays.get(document.uri.toString());
    if (inlaysForDocument) {
      const nearest: InlayHint | undefined = findNearestHint(inlaysForDocument, range.start);
      if (nearest) {
        const action = new vscode.CodeAction("Insert Inferred Type", HINT_ACTION_KIND);
        const label: string = getInlayHintLabel(nearest);
        this.client.log(`document.uri: ${document.uri.toString()} - label: ${label}`);
        action.command = {
          title: action.title,
          command: "prettify-ts.insertInferredType",
          arguments: [document.uri, nearest.position, label],
        };
        action.isPreferred = true;
        actions.push(action);
      }
    }
    // // If VS Code requested a specific kind, check with intersects() — not contains()
    // if (context.only && !context.only.intersects(HINT_ACTION_KIND)) {
    //   return [];
    // }
    // const actions: vscode.CodeAction[] = [];
    // for (const region of this.getRegions(document.uri)) {
    //   // For a collapsed cursor, contains() checks if cursor is inside/at edges.
    //   // For a selection, intersection() matches partial overlaps; use contains() for strict containment.
    //   const matches: boolean = range.isEmpty
    //     ? region.targetRange.contains(range.start)
    //     : Boolean(region.targetRange.intersection(range));
    //   if (!matches) continue;
    //   const action = new vscode.CodeAction(region.title, HINT_ACTION_KIND);
    //   action.command = region.command;
    //   actions.push(action);
    // }
    return actions;
  }
}

export function registerActionProvider(context: vscode.ExtensionContext, client: TypeClient, tsgo: TsgoClient) {
  for (const language of supportedLanguages) {
    vscode.languages.registerCodeActionsProvider({ language }, new RangeScopedHintCodeActionProvider(client, tsgo), {
      providedCodeActionKinds: RangeScopedHintCodeActionProvider.providedCodeActionKinds,
    });
  }
}
// Registration
// vscode.languages.registerCodeActionsProvider({ scheme: "file" }, new RangeScopedHintCodeActionProvider(getRegions), {
//   providedCodeActionKinds: RangeScopedHintCodeActionProvider.providedCodeActionKinds,
// });
