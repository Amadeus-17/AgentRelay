#!/usr/bin/env bash
set -euo pipefail

die() { echo "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || die 'Please run with sudo bash.'

repo_dir='/srv/agent-skills.git'
owner_user="${SUDO_USER:-root}"

while (($#)); do
    (($# >= 2)) || die "Missing value for argument: $1"
    case $1 in
        --repo) repo_dir=$2 ;;
        --user) owner_user=$2 ;;
        *) die "Unknown argument: $1" ;;
    esac
    shift 2
done

[[ $repo_dir == /* && $repo_dir != '/' && $repo_dir != *'..'* ]] || die 'Invalid --repo absolute path.'
id "$owner_user" >/dev/null 2>&1 || die "Linux user does not exist: $owner_user"

if ! command -v git >/dev/null 2>&1; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y git
fi

owner_group=$(id -gn "$owner_user")
install -d -m 700 -o "$owner_user" -g "$owner_group" "$repo_dir"

if [[ ! -f "$repo_dir/HEAD" ]]; then
    su -s /bin/bash "$owner_user" -c "git init --bare --initial-branch=main $(printf '%q' "$repo_dir")" \
        || su -s /bin/bash "$owner_user" -c "git init --bare $(printf '%q' "$repo_dir") && git -C $(printf '%q' "$repo_dir") symbolic-ref HEAD refs/heads/main"
fi

chown -R "$owner_user:$owner_group" "$repo_dir"
chmod 700 "$repo_dir"

echo "Skill bare repository ready at: $repo_dir (owner: $owner_user)"
echo "On your PC, configure remote as:"
echo "  ssh://${owner_user}@<YOUR_VPS_IP>${repo_dir}"
