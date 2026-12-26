#!/bin/sh
# The `dotnet` the factory puts first on every sandbox's PATH (see dotnet-shim.ts). Copied into the task cache whenever
# a sandbox opens. Flags go right after the subcommand, so they are always before the first `--`. A file-based app
# (`dotnet build x.cs`) is not given `-m:1` or `-nodeReuse:false`: either makes dotnet read the script as a project file.
# It also gets the sandbox's HOME as its macOS user home, or .NET has nowhere to put the script's build output. So does
# `dotnet test`: a test that starts `dotnet` itself bypasses this shim (.NET looks beside the running dotnet before PATH)
# and only inherits the environment.
own=$(cd "$(dirname "$0")" && pwd -P)
real=
old_ifs=$IFS
IFS=:
for entry in $PATH; do
  [ -n "$entry" ] || continue
  dir=$(cd "$entry" 2>/dev/null && pwd -P) || continue
  [ "$dir" = "$own" ] && continue
  if [ -f "$dir/dotnet" ] && [ -x "$dir/dotnet" ]; then
    real=$dir/dotnet
    break
  fi
done
IFS=$old_ifs
if [ -z "$real" ]; then
  echo "dotnet shim: no real dotnet found on PATH (the shim never runs itself)" >&2
  exit 127
fi

[ "$#" -gt 0 ] || exec "$real"
command=$1
case "$command" in
  restore | build | test | publish | pack | clean | msbuild) ;;
  *) exec "$real" "$@" ;;
esac
shift

# True when the argument after $1 is $1's value: an option that is neither a flag of these subcommands nor already
# holds its value. A flag missing here only means a script after it keeps the single-node flags.
awaits_value() {
  case "$command:$1" in
    restore:-f | pack:-s) return 1 ;; # --force and --serviceable
  esac
  case "$1" in
    /*/*) return 1 ;; # a path
    --force | --nologo | -nologo | --no-restore | --no-incremental | --no-dependencies | --no-build) return 1 ;;
    --no-cache | --no-http-cache | --disable-parallel | --ignore-failed-sources | --force-evaluate) return 1 ;;
    --use-lock-file | --locked-mode | --interactive | --disable-build-servers | --no-self-contained) return 1 ;;
    --include-source | --include-symbols | --serviceable | --use-current-runtime | --ucr) return 1 ;;
    --sc | --self-contained | --no-logo | /nologo | -bl | /bl | --tl | -tl | /tl) return 1 ;;
    *:* | *=*) return 1 ;;
    -* | /*) return 0 ;;
    *) return 1 ;;
  esac
}

# As dotnet decides it (CreateVirtualOrPhysicalCommand, dotnet/sdk 10 and 11): only these subcommands take a
# file-based app, and it is an existing .cs file that is the one argument left after options and their values. dotnet
# also takes a file that starts with `#!`; that is not detected here.
takes_script=
case "$command" in
  restore | build | publish | pack | clean) takes_script=1 ;;
esac

# What the caller passed before the first --, in any case and with -, -- or / as the prefix.
has_nodes=
has_reuse=
has_compilation=
arguments=0
argument=
previous=
for arg in "$@"; do
  [ "$arg" = "--" ] && break
  name=$(printf '%s' "$arg" | tr 'A-Z' 'a-z')
  name=${name#/}
  name=${name#-}
  name=${name#-}
  case "$name" in
    m | m:* | m=* | maxcpucount | maxcpucount:* | maxcpucount=*) has_nodes=1 ;;
    nr | nr:* | nr=* | nodereuse | nodereuse:* | nodereuse=*) has_reuse=1 ;;
    p:usesharedcompilation* | property:usesharedcompilation*) has_compilation=1 ;;
  esac
  is_argument=1
  case "$arg" in
    /*/*) ;; # a path
    -* | /*) is_argument= ;;
  esac
  # The optional value of a flag such as --self-contained or --tl is not an argument either.
  case "$previous:$arg" in
    -*:[Tt]rue | -*:[Ff]alse | *tl:auto | *tl:on | *tl:off) is_argument= ;;
  esac
  if [ -n "$is_argument" ] && ! awaits_value "$previous"; then
    arguments=$((arguments + 1))
    argument=$arg
  fi
  previous=$arg
done

has_script=
if [ -n "$takes_script" ] && [ "$arguments" -eq 1 ] && [ -f "$argument" ]; then
  case "$argument" in
    *.[cC][sS]) has_script=1 ;;
  esac
fi

[ -n "$has_compilation" ] || set -- "-p:UseSharedCompilation=false" "$@"
# .NET puts a script's build output under the macOS user home, which it does not take from HOME and which the sandbox
# denies. CFFIXED_USER_HOME moves it. The sandbox's HOME, not the task cache: each sandbox has its own, so a checks
# sandbox never reuses output that the model's sandbox wrote. `test` gets it for the scripts its tests build.
if { [ -n "$has_script" ] || [ "$command" = test ]; } && [ -z "${CFFIXED_USER_HOME:-}" ]; then
  if [ -n "${HOME:-}" ] && mkdir -p "$HOME/Library/Application Support" 2>/dev/null; then
    CFFIXED_USER_HOME=$HOME
    export CFFIXED_USER_HOME
  else
    echo "dotnet shim: cannot create 'Library/Application Support' under HOME='${HOME:-}', so dotnet cannot build a file-based app, including one that dotnet test starts" >&2
  fi
fi

if [ -z "$has_script" ]; then
  [ -n "$has_reuse" ] || set -- "-nodeReuse:false" "$@"
  [ -n "$has_nodes" ] || set -- "-m:1" "$@"
fi
exec "$real" "$command" "$@"
