// Oxlint JS plugin: the mechanical rules of CODING_STANDARDS.md that a filename or one
// expression can decide. Registered in .oxlintrc.json as `standards`.
import { basename } from "node:path";

const GRAB_BAG_STEMS = new Set(["utils", "helpers"]);
const TEST_FILE = /\.test\.[cm]?[jt]s$/;
// A path segment `.env` or the generated `.husky/_` directory: untracked, so a clean checkout lacks it.
const UNTRACKED_PATH = /(?<![\w$])\.env(?![\w$-])|\.husky\/_(?![\w-])/;
// The CI-only variable: a clean local checkout never sets it.
const CI_ONLY_VARIABLE = /\bGITHUB_HEAD_REF\b/;
// Calls whose first argument is a path they read, in fs, fs/promises and their destructured forms.
const FILESYSTEM_READS = new Set([
  "readFile",
  "readFileSync",
  "existsSync",
  "access",
  "accessSync",
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "createReadStream",
  "opendir",
  "opendirSync",
  "readdir",
  "readdirSync",
]);
const PATH_BUILDERS = new Set(["join", "resolve"]);

type Node = { type: string; [key: string]: unknown };
// What both of the repository's plugins read of a rule context; oxlint exports no type for it.
export interface RuleContext<Reported> {
  filename: string;
  report(descriptor: { node: Reported; message: string }): void;
}
type Context = RuleContext<Node>;

function stringValue(node: Node): string | undefined {
  if (node.type === "Literal" && typeof node["value"] === "string") {
    return node["value"];
  }
  if (node.type === "TemplateElement") {
    return (node["value"] as { cooked?: string }).cooked;
  }
  return undefined;
}

function calleeName(callee: Node): string | undefined {
  if (callee.type === "Identifier") return callee["name"] as string;
  if (callee.type === "MemberExpression" && !callee["computed"]) {
    return (callee["property"] as Node)["name"] as string | undefined;
  }
  return undefined;
}

/** A string, a template, or a join or resolve of them that spells an untracked path. */
function namesUntrackedPath(node: Node): boolean {
  const value = stringValue(node);
  if (value !== undefined) return UNTRACKED_PATH.test(value);
  if (node.type === "TemplateLiteral") {
    return (node["quasis"] as Node[]).some(namesUntrackedPath);
  }
  if (node.type === "CallExpression") {
    const name = calleeName(node["callee"] as Node);
    return (
      name !== undefined &&
      PATH_BUILDERS.has(name) &&
      (node["arguments"] as Node[]).some(namesUntrackedPath)
    );
  }
  return false;
}

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value;

/** `x.name` or `x["name"]`. */
function propertyName(node: Node): unknown {
  const property = node["property"];
  if (!isNode(property)) return undefined;
  return node["computed"] ? stringValue(property) : property["name"];
}

const isImportMetaUrl = (node: unknown) =>
  isNode(node) &&
  node.type === "MemberExpression" &&
  isNode(node["object"]) &&
  node["object"].type === "MetaProperty" &&
  propertyName(node) === "url";

/** `new URL(..., import.meta.url)`. */
function isModuleUrl(node: unknown): boolean {
  if (!isNode(node) || node.type !== "NewExpression") return false;
  const { callee, arguments: args } = node;
  return (
    isNode(callee) &&
    calleeName(callee) === "URL" &&
    Array.isArray(args) &&
    args.some(isImportMetaUrl)
  );
}

export default {
  rules: {
    "no-file-url-pathname": {
      create(context: Context) {
        return {
          MemberExpression(node: Node) {
            if (
              propertyName(node) === "pathname" &&
              isModuleUrl(node["object"])
            ) {
              context.report({
                node,
                message:
                  "`.pathname` stays percent-encoded, so a checkout path with a space, ~ or % breaks it; use fileURLToPath from node:url.",
              });
            }
          },
        };
      },
    },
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
          "A test must pass in a clean `pnpm install --frozen-lockfile --ignore-scripts` checkout: do not read `.env` or `.husky/_`, or depend on GITHUB_HEAD_REF.";
        const report = (node: Node) => context.report({ node, message });
        const check = (node: Node) => {
          const value = stringValue(node);
          if (value !== undefined && CI_ONLY_VARIABLE.test(value)) report(node);
        };
        return {
          Literal: check,
          TemplateElement: check,
          Identifier(node: Node) {
            if (node["name"] === "GITHUB_HEAD_REF") report(node);
          },
          CallExpression(node: Node) {
            const name = calleeName(node["callee"] as Node);
            const [path] = node["arguments"] as Node[];
            if (
              name !== undefined &&
              FILESYSTEM_READS.has(name) &&
              path &&
              namesUntrackedPath(path)
            ) {
              report(path);
            }
          },
        };
      },
    },
  },
};
