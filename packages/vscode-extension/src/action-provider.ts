import * as vscode from "vscode";
import type { CodeAction, CodeActionKind } from "vscode";
import type { TsgoClient } from "./tsgo-client";
import type { TypeClient } from "./type-client";
import { supportedLanguages } from "./configuration";
import type { DocumentUri, InlayHint } from "@prettify-ts/core/src/tsgo/api-types";
import { INSERT_INFERRED_TYPE_COMMAND } from "./commands-provider";

export const HINT_ACTION_KIND: CodeActionKind = vscode.CodeActionKind.QuickFix.append(
  "prettify-ts.insertInferredTypeAction",
);

const MAX_DISTANCE_PROXIMITY_CHARS = 3;
const INSERT_INFERRED_TYPE_TITLE = "Insert Inferred Type";

function findNearestHint(inlayEntries: readonly InlayHint[], cursor: vscode.Position): InlayHint | undefined {
  let best: InlayHint | undefined;
  let bestDist: number = Infinity;

  for (const entry of inlayEntries) {
    if (entry.position.line !== cursor.line) continue;
    const dist: number = Math.abs(entry.position.character - cursor.character);
    if (dist <= MAX_DISTANCE_PROXIMITY_CHARS && dist < bestDist) {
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
        const action = new vscode.CodeAction(INSERT_INFERRED_TYPE_TITLE, HINT_ACTION_KIND);
        const label: string = getInlayHintLabel(nearest);
        this.client.log(`document.uri: ${document.uri.toString()} - label: ${label}`);
        action.command = {
          title: action.title,
          command: INSERT_INFERRED_TYPE_COMMAND,
          arguments: [document.uri, nearest.position, label],
        };
        action.isPreferred = true;
        actions.push(action);
      }
    }
    return actions;
  }
}

export function registerActionProvider(context: vscode.ExtensionContext, client: TypeClient, tsgo: TsgoClient): void {
  for (const language of supportedLanguages) {
    context.subscriptions.push(
      vscode.languages.registerCodeActionsProvider({ language }, new RangeScopedHintCodeActionProvider(client, tsgo), {
        providedCodeActionKinds: RangeScopedHintCodeActionProvider.providedCodeActionKinds,
      }),
    );
  }
}
