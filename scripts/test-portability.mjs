import { basename } from "node:path";
import { parse, ParseError, walk } from "sh-syntax/sync";

const dynamicOperand = "${__operand}";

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
    return node.quasis.map((part) => part.value.cooked).join(dynamicOperand);
  }
  return literal(node);
}

function shellWord(parts, { quoted = false, allowDynamic = false } = {}) {
  let value = "";
  for (const part of parts) {
    if (part.type === "Lit") {
      const escapes = quoted ? /\\(["\\$`])/g : /\\(.)/gs;
      value += part.value.replace(escapes, "$1");
    } else if (part.type === "SglQuoted" && !part.dollar) {
      value += part.value;
    } else if (part.type === "DblQuoted" && !part.dollar) {
      const inner = shellWord(part.parts, { quoted: true, allowDynamic });
      if (inner === undefined) return undefined;
      value += inner;
    } else if (quoted && allowDynamic) {
      value += dynamicOperand;
    } else {
      return undefined;
    }
  }
  return value;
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
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") continue;
    if (!/^[+-][a-z]+$/i.test(arg ?? "")) return -1;
    if (arg.startsWith("-") && arg.includes("c")) return index + 1;
    if (arg.includes("o") || arg.includes("O")) index++;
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

function shellInvocationIndex(words) {
  if (words[0] === "command") {
    if (words[1] === "-v" || words[1] === "-V") return -1;
    return words[1] === "-p" || words[1] === "--" ? 2 : 1;
  }
  if (words[0] === "exec") return words[1] === "--" ? 2 : 1;
  return 0;
}

function shellInvocations(source) {
  let script;
  try {
    script = parse(source);
  } catch (error) {
    if (error instanceof ParseError) return [];
    throw error;
  }

  const violations = [];
  walk(script, (node) => {
    if (node.type !== "CallExpr") return;
    const words = node.args.map((word) => shellWord(word.parts));
    const index = shellInvocationIndex(words);
    if (index < 0) return;
    const sources = node.args
      .slice(index + 1)
      .map((word) => shellWord(word.parts, { allowDynamic: true }));
    for (const violation of invocations(
      words[index],
      words.slice(index + 1),
      sources,
    )) {
      violations.push(violation);
    }
  });
  return violations;
}

function usesShell(settings) {
  if (settings?.type !== "ObjectExpression") return false;
  const shell = settings.properties.findLast(
    (property) =>
      property.type === "Property" &&
      ((!property.computed && property.key.name === "shell") ||
        literal(property.key) === "shell"),
  );
  return shell?.value.value === true || Boolean(literal(shell?.value));
}

function* processInvocations(name, [command, argv, options]) {
  if (shellAPIs.has(name)) {
    yield* shellInvocations(shellSource(command) ?? "");
    return;
  }
  if (!argumentAPIs.has(name)) return;

  const elements = argv?.type === "ArrayExpression" ? argv.elements : [];
  const settings = options ?? argv;
  if (usesShell(settings)) {
    const source = [command, ...elements]
      .map((argument) => shellSource(argument) ?? dynamicOperand)
      .join(" ");
    yield* shellInvocations(source);
  } else {
    yield* invocations(
      literal(command),
      elements.map(literal),
      elements.map(shellSource),
    );
  }
}

export default {
  rules: {
    "portable-test-commands": {
      create(context) {
        if (!/\.test\.(mjs|ts)$/.test(context.filename)) return {};
        const namedImports = new Map();
        const moduleImports = new Set();
        return {
          Program(program) {
            for (const node of program.body) {
              if (
                node.type !== "ImportDeclaration" ||
                !["child_process", "node:child_process"].includes(
                  node.source.value,
                )
              )
                continue;
              for (const specifier of node.specifiers) {
                const variables =
                  context.sourceCode.getDeclaredVariables(specifier);
                for (const variable of variables) {
                  for (const { identifier } of variable.references) {
                    if (specifier.type === "ImportSpecifier") {
                      namedImports.set(
                        identifier,
                        specifier.imported.name ?? literal(specifier.imported),
                      );
                    } else {
                      moduleImports.add(identifier);
                    }
                  }
                }
              }
            }
          },
          CallExpression(node) {
            const { callee } = node;
            let name = namedImports.get(callee);
            if (
              callee.type === "MemberExpression" &&
              moduleImports.has(callee.object)
            ) {
              name = callee.computed
                ? literal(callee.property)
                : callee.property.name;
            }
            for (const violation of new Set(
              processInvocations(name, node.arguments),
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
