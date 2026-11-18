import { basename } from "node:path";

const argumentAPIs = new Set([
  "execFile",
  "execFileSync",
  "spawn",
  "spawnSync",
]);
const shellAPIs = new Set(["exec", "execSync"]);
const replacements = new Map([
  ["stat", "Use fs.statSync and mask the mode with 0o777 for permissions."],
  [
    "sed -i",
    "Read, replace, and write with fs.readFileSync and fs.writeFileSync.",
  ],
  ["readlink -f", "Resolve the path with fs.realpathSync."],
  ["date", "Use Date arithmetic."],
  ["mktemp", "Use fs.mkdtempSync with a prefix under os.tmpdir()."],
  ["base64", "Decode with Buffer.from using the base64 encoding."],
]);

function literal(node) {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
}

function shellSource(node) {
  if (node?.type === "TemplateLiteral") {
    return node.quasis.map((part) => part.value.cooked).join("$__operand");
  }
  return literal(node);
}

// Read words and command separators in a literal shell command. Quoted and
// escaped separators stay inside words. Expansions are never evaluated.
function* shellCommands(source) {
  const tokens =
    /\r?\n|[^\S\n]+|#[^\n]*|\d*(?:>>?|<<?|>&|<&)|[;&|()]|(?:'[^']*'|"(?:\\.|[^"\\])*"|\\[^\n]|[^\s'";&|()<>\\])+/g;
  let words = [];
  let redirect = false;
  for (const [token] of source.matchAll(tokens)) {
    if (/^[\t ]|^#/.test(token)) continue;
    if (/^[\r\n;&|()]$/.test(token) || token === "\r\n") {
      yield words;
      words = [];
      redirect = false;
    } else if (/^\d*[<>]/.test(token)) {
      redirect = true;
    } else if (redirect) {
      redirect = false;
    } else {
      words.push(
        token.replace(
          /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
          (_, single, double, escaped) =>
            single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped
        )
      );
    }
  }
  yield words;
}

function hasFlag(args, flag, long, optionsWithValues = "") {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (arg === long || arg?.startsWith(`${long}=`)) return true;
    if (optionsWithValues && ["--expression", "--file"].includes(arg)) {
      index++;
    }
    if (!/^-[a-z]/i.test(arg ?? "")) continue;
    const options = arg.slice(1);
    for (const [offset, option] of [...options].entries()) {
      if (option === flag) return true;
      if (optionsWithValues.includes(option)) {
        if (offset === options.length - 1) index++;
        break;
      }
    }
  }
  return false;
}

function shellCommandIndex(args) {
  for (const [index, arg] of args.entries()) {
    if (!/^-[a-z]+$/i.test(arg ?? "")) return -1;
    if (arg.includes("c")) return index + 1;
  }
  return -1;
}

function* invocations(executable, args, sources = args) {
  const command = basename(executable ?? "");
  if (command === "sed") {
    if (hasFlag(args, "i", "--in-place", "ef")) yield "sed -i";
  } else if (command === "readlink") {
    if (hasFlag(args, "f", "--canonicalize")) yield "readlink -f";
  } else if (replacements.has(command)) {
    yield command;
  } else if (["sh", "bash", "dash", "zsh", "ksh"].includes(command)) {
    const index = shellCommandIndex(args);
    if (index >= 0) yield* shellInvocations(sources[index] ?? "");
  }
}

function* shellInvocations(source) {
  for (const words of shellCommands(source)) {
    const index = words.findIndex(
      (word) =>
        !/^[a-z_][a-z\d_]*=/i.test(word) &&
        !["exec", "command", "then", "do", "else", "if", "!"].includes(word)
    );
    if (index >= 0) yield* invocations(words[index], words.slice(index + 1));
  }
}

function* processInvocations(name, [command, argv, options]) {
  if (shellAPIs.has(name)) {
    yield* shellInvocations(shellSource(command) ?? "");
    return;
  }
  if (!argumentAPIs.has(name)) return;

  const elements = argv?.type === "ArrayExpression" ? argv.elements : [];
  const settings = argv?.type === "ArrayExpression" ? options : argv;
  const shell =
    settings?.type === "ObjectExpression" &&
    settings.properties.some(
      (property) =>
        property.type === "Property" &&
        (property.key.name === "shell" || literal(property.key) === "shell") &&
        (property.value.value === true || literal(property.value))
    );
  if (shell) {
    const source = [command, ...elements]
      .map((argument) => shellSource(argument) ?? "$__operand")
      .join(" ");
    yield* shellInvocations(source);
  } else {
    yield* invocations(
      literal(command),
      elements.map(literal),
      elements.map(shellSource)
    );
  }
}

export default {
  rules: {
    "portable-test-commands": {
      create(context) {
        if (!context.filename.endsWith(".test.mjs")) return {};
        const bindings = new Map();
        return {
          Program(program) {
            for (const node of program.body) {
              if (
                node.type !== "ImportDeclaration" ||
                !["child_process", "node:child_process"].includes(
                  node.source.value
                )
              )
                continue;
              for (const specifier of node.specifiers) {
                const name =
                  specifier.type === "ImportSpecifier"
                    ? specifier.imported.name
                    : null;
                for (const variable of context.sourceCode.getDeclaredVariables(
                  specifier
                )) {
                  for (const reference of variable.references) {
                    bindings.set(reference.identifier, name);
                  }
                }
              }
            }
          },
          CallExpression(node) {
            const { callee } = node;
            const name =
              bindings.get(callee) ??
              (callee.type === "MemberExpression" &&
              bindings.get(callee.object) === null
                ? callee.computed
                  ? literal(callee.property)
                  : callee.property.name
                : undefined);
            for (const violation of new Set(
              processInvocations(name, node.arguments)
            )) {
              context.report({
                node,
                message: `Avoid ${violation} in tests. ${replacements.get(violation)}`,
              });
            }
          },
        };
      },
    },
  },
};
