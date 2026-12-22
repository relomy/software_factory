#!/bin/sh
# The `dotnet` the factory puts first on every sandbox's PATH (see dotnet-shim.ts). Copied into the task cache whenever
# a sandbox opens. Flags go right after the subcommand, so they are always before the first `--`.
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

# A repository's own single-node switch means the caller chose; leave every argument alone.
[ -z "${VERIFY_SINGLE_NODE:-}" ] || exec "$real" "$@"
[ "$#" -gt 0 ] || exec "$real"
command=$1
case "$command" in
  restore | build | test | publish | pack | clean | msbuild) ;;
  *) exec "$real" "$@" ;;
esac
shift

# What the caller passed before the first --, in any case and with -, -- or / as the prefix.
has_nodes=
has_reuse=
has_compilation=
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
done

[ -n "$has_compilation" ] || set -- "-p:UseSharedCompilation=false" "$@"
[ -n "$has_reuse" ] || set -- "-nodeReuse:false" "$@"
[ -n "$has_nodes" ] || set -- "-m:1" "$@"
exec "$real" "$command" "$@"
