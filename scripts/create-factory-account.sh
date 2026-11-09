#!/bin/bash
set -euo pipefail

account=factory
home=/Users/factory
group_id=20
shell=/bin/zsh
full_name="Software Factory"

if [[ "${1:-}" != "--root" ]]; then
  echo "This creates or completes the local standard account 'factory' and /Users/factory." >&2
  echo "macOS will ask for your administrator password, then securely prompt for a new account password if needed." >&2
  exec sudo -- "$0" --root
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run this script from an administrator account so sudo can authorize it." >&2
  exit 1
fi

record_exists() {
  dscl . -read "/Users/$account" "$1" 2>/dev/null | awk -v key="$1" '
    index($0, key ":") == 1 {
      value = substr($0, length(key) + 2)
      if (value == "") getline value
      sub(/^[[:space:]]+/, "", value)
      print value
      found = 1
      exit
    }
    END { if (!found) exit 1 }
  '
}

is_factory_admin() {
  dseditgroup -o checkmember -m "$account" admin | rg -q 'yes'
}

if dscl . -read "/Users/$account" >/dev/null 2>&1; then
  # Resume only the exact account shape this script creates. Do not reset its
  # password or take over a pre-existing account/home with the same short name.
  [[ "$(record_exists RealName)" == "$full_name" ]] || { echo "Refusing to change existing /Users/$account: unexpected RealName." >&2; exit 1; }
  [[ "$(record_exists PrimaryGroupID)" == "$group_id" ]] || { echo "Refusing to change existing /Users/$account: unexpected PrimaryGroupID." >&2; exit 1; }
  [[ "$(record_exists NFSHomeDirectory)" == "$home" ]] || { echo "Refusing to change existing /Users/$account: unexpected home path." >&2; exit 1; }
  [[ "$(record_exists UserShell)" == "$shell" ]] || { echo "Refusing to change existing /Users/$account: unexpected shell." >&2; exit 1; }
  uid="$(record_exists UniqueID)"
  [[ "$uid" =~ ^[0-9]+$ && "$uid" -ge 500 ]] || { echo "Refusing to change existing /Users/$account: unexpected UID." >&2; exit 1; }
  [[ -n "$(record_exists GeneratedUID)" ]] || { echo "Refusing to change existing /Users/$account: missing GeneratedUID." >&2; exit 1; }
  if is_factory_admin; then
    echo "Refusing to change /Users/$account: it belongs to the admin group." >&2
    exit 1
  fi

  if [[ -e "$home" ]]; then
    echo "Refusing to change existing $home; inspect it before continuing." >&2
    exit 1
  fi
  echo "Found the expected partial factory account (UID $uid); preserving its existing password and completing only its missing home directory."
else
  uid=501
  while dscl . -list /Users UniqueID | awk -v uid="$uid" '$2 == uid { found=1 } END { exit !found }'; do
    uid=$((uid + 1))
  done

  echo "Set a strong password for the new factory account when macOS prompts. The password is not stored in this script."
  sysadminctl -addUser "$account" -fullName "$full_name" -UID "$uid" -GID "$group_id" -shell "$shell" -home "$home" -password -
fi

if [[ ! -d "$home" ]]; then
  install -d -m 700 -o "$uid" -g "$group_id" "$home"
fi
chown "$uid:$group_id" "$home"
chmod 700 "$home"

echo "Created or completed /Users/factory. Verification:"
dscl . -read "/Users/$account" UniqueID PrimaryGroupID NFSHomeDirectory UserShell
id "$account"
if is_factory_admin; then
  echo "ERROR: factory is an admin member." >&2
  exit 1
fi
echo "factory is not an admin-group member."
