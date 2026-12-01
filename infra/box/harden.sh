#!/usr/bin/env bash
# Hardens a Sagitta box, Ubuntu 24.04. Idempotent: safe to run again.
#   fresh droplet:  ssh -i ~/.ssh/sagitta_deploy root@<ip> 'bash -s' < infra/box/harden.sh
#   afterwards:     ssh -i ~/.ssh/sagitta_deploy deploy@<ip> 'sudo bash -s' < infra/box/harden.sh
#   keeper box:     { printf 'TS_AUTHKEY=%q\n' "$TS_AUTHKEY"; cat infra/box/harden.sh; } |
#                     ssh -i ~/.ssh/sagitta_deploy root@<ip> 'bash -s -- --role keeper'
#                   (TS_AUTHKEY: a one-off Tailscale auth key, sent ahead of the script on ssh's stdin, so it is on no
#                   command line on either machine, never printed, and given to tailscale in a root-only file), then, once
#                   you are in over Tailscale SSH, again from there to close public SSH:
#                   ssh deploy@<tailnet name> 'sudo SSH_CONNECTION="$SSH_CONNECTION" bash -s -- --role keeper' < …
# Result (api, the default): SSH only as deploy, with the key root was created with; root and passwords refused;
# ufw open only on 22; a 2 GB swap file; daily security updates with a 04:30 UTC reboot when one needs it (05:30 on the
# keeper box, so the two never reboot together: the standby covers the keeper box's minute, and the reverse).
# Result (--role keeper, design §7.1: the keeper box, a second machine): the same, plus Tailscale with Tailscale SSH
# and port 22 open on the tailscale0 interface. Public 22 closes only when the run itself came in over the tailnet
# (SSH_CONNECTION from 100.64.0.0/10: a Tailscale SSH session is known to work) or with --close-public-ssh, and only
# while Tailscale is up; otherwise it stays open and the run says so, so a run over the public address never locks you
# out. No web port and no cloudflared, ever. The systemd units (on this line sagitta-ely-keeper.service and
# sagitta-ely-signer.service) are installed by `infra/box/deploy.sh ely-keeper` and `ely-signer`. The tailnet's SSH
# policy should `accept` the deploy user from your devices (not `check`, which asks for a browser login every 12 hours
# and stalls deploys): docs/runbooks/mainnet.md, section 13.1.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
role=api
close_public=0
while [ $# -gt 0 ]; do
  case "$1" in
    --close-public-ssh)
      close_public=1
      shift
      ;;
    --role)
      role=${2:-}
      shift 2 || { echo "--role takes api or keeper" >&2; exit 64; }
      ;;
    --role=*)
      role=${1#--role=}
      shift
      ;;
    *)
      echo "harden: unknown argument $1 (takes --role api|keeper, --close-public-ssh)" >&2
      exit 64
      ;;
  esac
done
case "$role" in api | keeper) ;; *) echo "harden: --role takes api or keeper, not $role" >&2; exit 64 ;; esac

# 1. deploy: passwordless sudo (it has no password); root's authorized_keys on the first run only
id deploy >/dev/null 2>&1 || adduser --disabled-password --gecos "" deploy >/dev/null
usermod -aG sudo deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
if [ ! -s /home/deploy/.ssh/authorized_keys ]; then
  install -m 600 -o deploy -g deploy /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
fi
[ -s /home/deploy/.ssh/authorized_keys ] || { echo "deploy has no authorized key; not locking SSH" >&2; exit 1; }
echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-deploy
chmod 440 /etc/sudoers.d/90-deploy
visudo -cf /etc/sudoers.d/90-deploy >/dev/null

# 2. packages
apt-get update -q >/dev/null
apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade >/dev/null
apt-get -y -q autoremove >/dev/null

# 3. SSH. sshd keeps the first value it reads, so 00- wins over 50-cloud-init.conf.
cat > /etc/ssh/sshd_config.d/00-sagitta.conf <<'CONF'
# Sagitta box: key-only SSH, deploy user only. sshd keeps the first value it reads, so this file wins over 50-cloud-init.conf.
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
AllowUsers deploy
PermitEmptyPasswords no
MaxAuthTries 3
LoginGraceTime 20
X11Forwarding no
AllowAgentForwarding no
ClientAliveInterval 300
ClientAliveCountMax 2
CONF
chmod 644 /etc/ssh/sshd_config.d/00-sagitta.conf
install -d -m 755 /run/sshd
sshd -t
systemctl restart ssh

# 4. Firewall: SSH in, everything out. The Cloudflare Tunnel dials out, so no web ports open.
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
if [ "$role" = keeper ]; then
  # 4a. Tailscale (its signed apt repository) and Tailscale SSH: the keeper box's only way in
  if ! command -v tailscale >/dev/null; then
    . /etc/os-release
    curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/${VERSION_CODENAME}.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
    curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/${VERSION_CODENAME}.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list
    apt-get update -q >/dev/null
    apt-get install -y -q tailscale >/dev/null
  fi
  systemctl enable --now tailscaled >/dev/null
  if ! tailscale status >/dev/null 2>&1; then
    if [ -n "${TS_AUTHKEY:-}" ]; then
      # the key goes to tailscale through a root-only file (its file: form), never on a command line, then is removed
      keyfile=$(umask 077 && mktemp)
      printf '%s' "$TS_AUTHKEY" >"$keyfile"
      tailscale up --ssh --auth-key="file:$keyfile" --hostname="sagitta-keeper" >/dev/null || { rm -f "$keyfile"; exit 1; }
      rm -f "$keyfile"
    else
      echo "harden: Tailscale is installed but not up: run again with TS_AUTHKEY set (a one-off auth key)" >&2
    fi
  else
    tailscale set --ssh >/dev/null
  fi
  unset TS_AUTHKEY
  ufw allow in on tailscale0 to any port 22 proto tcp comment "ssh over tailscale" >/dev/null
  # this run came in over the tailnet (a CGNAT 100.64.0.0/10 client): Tailscale SSH demonstrably works
  client=${SSH_CONNECTION:-}
  client=${client%% *}
  over_tailnet=0
  if [[ "$client" =~ ^100\.([0-9]+)\. ]] && [ "${BASH_REMATCH[1]}" -ge 64 ] && [ "${BASH_REMATCH[1]}" -le 127 ]; then over_tailnet=1; fi
  if tailscale status >/dev/null 2>&1 && { [ "$over_tailnet" = 1 ] || [ "$close_public" = 1 ]; }; then
    # up on the tailnet, and reached over it: nothing inbound from the internet, SSH included
    ufw --force delete allow 22/tcp >/dev/null 2>&1 || true
    ufw --force delete allow ssh >/dev/null 2>&1 || true
  else
    ufw allow 22/tcp comment "ssh until reached over tailscale" >/dev/null
    if tailscale status >/dev/null 2>&1; then
      echo "harden: public SSH stays open: run this again over Tailscale SSH (ssh deploy@<tailnet name> 'sudo SSH_CONNECTION=\"\$SSH_CONNECTION\" bash -s -- --role keeper'), or pass --close-public-ssh" >&2
    else
      echo "harden: public SSH stays open until Tailscale is up; run this again once it is" >&2
    fi
  fi
else
  ufw allow 22/tcp comment ssh >/dev/null
fi
ufw --force enable >/dev/null

# 5. Swap: a 2 GB safety net for a 1 GB box
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  [ -f /swapfile ] || { fallocate -l 2G /swapfile; chmod 600 /swapfile; mkswap /swapfile >/dev/null; }
  swapon /swapfile
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/90-sagitta.conf
sysctl -q -p /etc/sysctl.d/90-sagitta.conf

# 6. Security updates: Ubuntu runs them daily; add cleanup and a quiet-hour reboot when a kernel needs one. The two boxes
#    take the same updates the same day, so each role reboots at its own hour: the API box (with the standby) at 04:30
#    UTC, the keeper box at 05:30, an hour apart, and both clear of the 03:00 backups
reboot_at=04:30
if [ "$role" = keeper ]; then reboot_at=05:30; fi
#    Ubuntu's own archives are the only ones unattended-upgrades takes by default: Cloudflare's (cloudflared, deploy.sh
#    tunnel) and Tailscale's (tailscaled, step 3) are added by their hosts, so the tunnel and the tailnet daemon take
#    their fixes the same night as the rest of the system (the restarts are apt's own; cloudflared.yml keeps its own
#    updater off)
cat > /etc/apt/apt.conf.d/52sagitta-unattended <<CONF
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "$reboot_at";
Unattended-Upgrade::Origins-Pattern {
  "site=pkg.cloudflare.com";
  "site=pkgs.tailscale.com";
};
CONF

inbound="22 (public)"
if [ "$role" = keeper ]; then
  inbound=$(ufw status | grep -q '^22/tcp .*ALLOW IN.*Anywhere' && echo "22 (public, until tailscale is up)" || echo "22 on tailscale0 only")
fi
echo "hardened $(hostname) ($role): ufw $(ufw status | awk 'NR==1{print $2}'), inbound $inbound, swap $(swapon --show=SIZE --noheadings | head -1), reboot at $reboot_at UTC when needed, reboot-required $([ -f /var/run/reboot-required ] && echo yes || echo no)"
