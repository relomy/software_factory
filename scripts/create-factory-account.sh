#!/bin/bash
set -euo pipefail

if [[ "${1:-}" != "--root" ]]; then
  echo "This creates the local standard account 'factory' and /Users/factory." >&2
  echo "macOS will ask for your administrator password, then prompt securely for the new account password." >&2
  exec sudo -- "$0" --root
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run this script from an administrator account so sudo can authorize it." >&2
  exit 1
fi

if dscl . -read /Users/factory >/dev/null 2>&1; then
  echo "Refusing to change the existing /Users/factory account." >&2
  exit 1
fi

uid=501
while dscl . -list /Users UniqueID | awk -v uid="$uid" '$2 == uid { found=1 } END { exit !found }'; do
  uid=$((uid + 1))
done

generated_uid="$(uuidgen)"
dscl . -create /Users/factory
dscl . -create /Users/factory RealName "Software Factory"
dscl . -create /Users/factory UniqueID "$uid"
dscl . -create /Users/factory PrimaryGroupID 20
dscl . -create /Users/factory NFSHomeDirectory /Users/factory
dscl . -create /Users/factory UserShell /bin/zsh
dscl . -create /Users/factory GeneratedUID "$generated_uid"

echo "Set a strong password for the new factory account when prompted. The password is not stored in this script."
dscl . -passwd /Users/factory

createhomedir -c -u factory
chown -R "$uid":20 /Users/factory
chmod 700 /Users/factory

echo "Created /Users/factory. Verification:"
dscl . -read /Users/factory UniqueID PrimaryGroupID NFSHomeDirectory UserShell
id factory
if dseditgroup -o checkmember -m factory admin | rg -q "yes"; then
  echo "ERROR: factory is an admin member." >&2
  exit 1
fi
echo "factory is not an admin-group member."
