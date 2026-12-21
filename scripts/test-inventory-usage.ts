// The `--help` text of scripts/test-inventory.ts.
export const USAGE = `usage: node scripts/test-inventory.ts [--base <ref>] [--pure-move] [--strip-types] [--no-advisory] [--summary] [--pair <base>=<head> [--symbol <name>]... [--test <title>]... [--block "<function>: <first> .. <last>"]... [--drop-wrapper <Class>.<method>]... [--drop-method <Class>.<method>]... [--into-existing] [--advisory-rest]]... [paths or globs...]
       node scripts/test-inventory.ts --preflight [--base <ref>] [--strip-types] --pair <base>=<head> [selections]...
  --base <ref>  ref to compare against (default origin/main)
  Test inventory: reports every lost, renamed, skipped or added test between base and
                head. Pair the paths of a rename or split; a pair also scopes the run.
  --pair <base path>=<head path>
                ordered, two-sided move proof of the base file at the base ref
                against the head file in the working tree; repeatable. Ignores
                whitespace outside literals, tolerates and lists an added
                "export" and added imports, and reports every other difference
                (reordered, removed or added statements, edited strings and
                import specifiers). One base file may pair with several head files
                by --symbol or --test; the rest of the base file is compared with
                the same path at head
  --symbol <name>  with the preceding --pair: only this top-level declaration of
                the base file moved; repeatable. "<Class>.<method>" selects one
                whole method of a top-level class (a plain method, optionally
                async or a generator; not a block inside it): it moved to a head
                function of the same name that adds one leading parameter
                ('runner', or the <to> of --rename this=<to>) and is compared
                like any --symbol. The class keeps the method, with the same name
                and parameter list, as a wrapper whose body is exactly one
                statement, 'return <name>(this, <the parameters>);' or the same
                with 'return await' (listed as "tolerated wrapper"); any other
                change to the method fails, with or without --strip-types.
                'this' left in the moved method fails: declare --rename
                this=<leading parameter>. An import named like a member of a base
                class is not reported as shadowing a name the base uses.
                "<Class>.constructor=<function>" selects a constructor (the
                symbol names its head function); the class keeps
                'constructor(<name>) { <function>(this, <name>); }'
  --drop-wrapper <Class>.<method>
                with the preceding --pair (needs a --symbol, --test or --block
                on a --pair of the same base file): the class deletes the wrapper
                in this change, because the last code calling it moved. At the
                base ref the method is exactly 'return <name>(this, <the
                parameters>);' (or 'return await'); at head the class has no
                member of that name. Every 'this.<name>(args)' in the moved
                selections of the base file reads '<name>(this, args)' before the
                comparison ('--rename this=runner' then makes it
                '<name>(runner, args)'; listed as "dropped wrapper call" with its
                count, one advisory). Any other '.<name>', '?.<name>' or
                '["<name>"]' fails: in the base file outside those calls, or in
                the code of the working tree outside the parent file (an engine,
                a subclass, a test or fixture keeps the wrapper). A head file
                with a rewritten call must import <name> from the module the
                parent imports it from, or be that module. Comments directly
                before the wrapper leave with it; any other change to the class
                fails, with or without --strip-types. Repeatable
  --drop-method <Class>.<method>
                with the preceding --pair: a method with a full body at the base
                ref moves to the pair's head file as '--symbol <Class>.<method>'
                does (the head function adds the leading parameter; compared like
                any moved method) and the class keeps no wrapper: at head it has
                no member of that name. Every '<this>.<method>(args)' in the moved
                selections of the base file reads '<method>(this, args)' before
                the comparison, as for --drop-wrapper (listed as "dropped wrapper
                call", one advisory), and any other '.<method>', '?.<method>' or
                '["<method>"]' fails as "method still called": in the base file,
                or in the code of the working tree outside the parent file. A head
                file with a rewritten call is the pair's head file or imports
                <method> from it. A method that is a wrapper at base fails ("use
                --drop-wrapper"); the method may not also be a --symbol or a
                --drop-wrapper. Comments directly before it leave with it.
                Repeatable
  --into-existing
                with the preceding --pair, which needs a --symbol or --test (not
                a --block): the head file already exists at the base ref, as when
                a function moves into its only caller. The pair compares the
                selections with the head statements of the same names, against
                the head imports the moved code reads (an import that reaches a
                name the moved code reads at another module fails). The rest of
                the head file is compared with itself at the base ref, listed as
                "existing code of <head>": every difference fails except an
                added import or binding of a name the moved code reads and the
                removed import of a moved symbol from the file it left (listed
                as "moved-in import"). An added side-effect import, or an added
                import or binding of any other name, fails as "import the move
                does not read". Every --pair into that head
                file needs the flag; a --pair <head>=<head> beside it, or the
                head as the base of a --pair, is an error. Example: --pair
                a.ts=b.ts --symbol check --into-existing
  --advisory-rest
                with the preceding --pair, which needs a --symbol or --test: the
                selections are proved as before, but every difference in the rest
                of the base file (listed as "remainder of <base>") is an advisory,
                not a failure: for a move proved beside an unrelated edit of the
                same file. Not for a class method (<Class>.<method>). The PR body justifies each one; --no-advisory makes
                them fail again
  --preflight   read the base ref only, before any head file exists: for the same
                --pair, --symbol, --test, --block, --drop-wrapper and
                --drop-method options, print per selection whether it resolves at
                base, its shape (full body, wrapper, top-level declaration, block)
                and its line count, then the total. A selection that does not
                resolve, or whose flag does not fit its shape (--drop-wrapper on a
                full body, --drop-method on a wrapper, a method both --symbol and
                --drop-method or --drop-wrapper, a --block beside --symbol), is
                INVALID with a message naming it, and the exit is 1
  --test <title>   with the preceding --pair: only this top-level test( of the
                base file moved; repeatable. A base test title in no head file
                or in more than one is reported
  --block "<function>[ > try | > finally | > try > try | > try > catch | > try > finally | > try[N] [> catch | > finally]]: <first> .. <last>"
                with the preceding --pair: only the statements of the body of
                this top-level function (with "> try" or "> finally", of the body
                or the finally clause of its one try statement; with "> try > try",
                "> try > catch" or "> try > finally", of that clause of the one
                try statement directly inside the body of that try; the rest of
                those try statements and every other statement must stay unchanged, and a call site that returns, or
                awaits, must do so exactly where the block's last statement
                did; a block ending in a try and catch whose every path returns
                or throws takes "return await <call>"), from the one that starts with <first>
                to the one that starts with <last> (source text, whitespace
                ignored; each must match one statement; no ".." is one
                statement), moved to the head function that holds it. Every
                difference fails, with or without --strip-types, except a
                declared --rename. The source function must hold, in the
                block's place, exactly one statement that calls the extracted
                function (listed as "added call site"); the head function may
                add only its signature, a destructuring of one of its own
                parameters before the block (defaults only literals) and a
                final return of plain names after it (listed as "added
                extraction code"; a default in its own parameter list may only be a
                literal). Repeatable; not with --symbol or --test.
                "<Class>.<method>" in place of <function> selects inside a
                plain method of a top-level class, with the same paths and the
                path "> catch" (the catch clause of the method's one try); the
                head function is a top-level function, and the method's
                "this" reads --rename this=runner (a "this" left in the moved
                code, or read in a nested function or class, fails).
                "> try[N]", "> try[N] > catch" and "> try[N] > finally" take the
                body, the catch clause and the finally clause of the Nth (from
                1) try statement of a body that has several, for a function
                and a method; without N a body with several try statements is
                an error that lists their lines. One run selects blocks of
                one try statement
  --rename <from>=<to>
                with the preceding --pair: the block reads <to> where the source
                read <from> (e.g. options.values=values); each is an identifier
                or a dotted path (a dotted <to> may replace an assignment target:
                --rename stage=progress.stage). An undotted <from> matches names, never a
                property after ".", an object key or a method name, and a
                shorthand property keeps its key ({ a } becomes { a: to });
                <to> may not already occur in the block as a name, nor be the
                <to> or <from> of another rename. Every occurrence in the block
                is replaced before the comparison; each rename applied is
                listed with its count and is one advisory; one that matches
                nothing is an error.
                Repeatable; needs a --block, or a --symbol <Class>.<method> on the
                same --pair (where --rename this=runner is the usual rename)
  --strip-types strip the types of every .ts base and head file (module.stripTypeScriptTypes,
                experimental) before the proof. A file with syntax that cannot
                be stripped (enum, parameter property) is a type strip error,
                reported apart from any diff. What then differs is advisory:
                listed, not a gate, except inside a moved class method or
                constructor (--symbol <Class>.<method>, --drop-method,
                --symbol <Class>.constructor=<fn>) or a moved top-level function
                (--symbol <name> of a function declaration, or of a const bound
                to an arrow or function expression), where a changed, dropped or
                inserted statement fails and names its line, as in a block;
                "!" and "satisfies" are flagged as "erased
                non-null assertion" and "erased satisfies" lines, which a reviewer
                reads because they erase silently and can hide a weaker static
                contract. The parentheses of a cast of a plain name or member
                chain, "(error as Error).message", are blanked after the strip
                and listed as "erased cast parentheses". A type strip error fails the run: use
                erasable syntax. The final line reads
                "RESULT: PASS (N advisory)"
  --no-advisory fail on any advisory (a declared --rename, a runtime difference
                after --strip-types), so the run passes only as a bare RESULT: PASS.
                A pure move requires it; a typed extraction justifies each advisory
                in the PR body instead
  --summary     omit the source lines of tolerated findings (added exports and
                imports, and the like); keeps each pair's tolerated counts,
                every advisory, every difference and the RESULT line, so the
                proof still gates. The full output stays the default; when a
                proof is long, a PR body may use the --summary output, because
                tolerated findings are by definition passing
  --pure-move   without --pair, one pair of all scoped files at base and head,
                each side in path order
  no paths      compares the whole unit suite (a --pair alone scopes to its files)
  output ends with a RESULT line stating PASS, FAIL with reasons, or ERROR; with
                an advisory, the line before it, "advisory by kind: 7 <label>, 4 <label>",
                counts every advisory by label (most first, then by label)`;
