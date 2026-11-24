// Oxlint JS plugin: the mechanical rules of CODING_STANDARDS.md that a filename or a
// string literal can decide. Registered in .oxlintrc.json as `standards`.
import { basename } from "node:path";

const GRAB_BAG_STEMS = new Set(["utils", "helpers"]);
const TEST_FILE = /\.test\.[cm]?[jt]s$/;
// A path segment `.env`, the generated `.husky/_` directory, or the CI-only variable.
const UNTRACKED_INPUT =
  /(?<![\w$])\.env(?![\w$-])|\.husky\/_(?![\w-])|\bGITHUB_HEAD_REF\b/;

type Node = { type: string; [key: string]: unknown };
type Context = {
  filename: string;
  report(descriptor: { node: Node; message: string }): void;
};

function stringValue(node: Node): string | undefined {
  if (node.type === "Literal" && typeof node["value"] === "string") {
    return node["value"];
  }
  if (node.type === "TemplateElement") {
    return (node["value"] as { cooked?: string }).cooked;
  }
  return undefined;
}

export default {
  rules: {
    "no-grab-bag-filename": {
      create(context: Context) {
        const stem = basename(context.filename).split(".")[0] ?? "";
        return {
          Program(node: Node) {
            if (!GRAB_BAG_STEMS.has(stem)) return;
            context.report({
              node,
              message: `Name the file for its responsibility; "${stem}" is a grab-bag name.`,
            });
          },
        };
      },
    },
    "no-untracked-test-input": {
      create(context: Context) {
        if (!TEST_FILE.test(context.filename)) return {};
        const message =
          "A test must pass in a clean `npm ci --ignore-scripts` checkout: do not depend on `.env`, `.husky/_` or GITHUB_HEAD_REF.";
        const check = (node: Node) => {
          const value = stringValue(node);
          if (value !== undefined && UNTRACKED_INPUT.test(value)) {
            context.report({ node, message });
          }
        };
        return {
          Literal: check,
          TemplateElement: check,
          Identifier(node: Node) {
            if (node["name"] === "GITHUB_HEAD_REF") {
              context.report({ node, message });
            }
          },
        };
      },
    },
  },
};
