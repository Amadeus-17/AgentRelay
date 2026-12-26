#!/usr/bin/env bash
set -euo pipefail

die() { echo "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || die '请使用 sudo bash 运行。'
public_ip=''
https_port=18443
frp_port=17000
version=0.61.1
disable_nginx=no
while (($#)); do
    (($# >= 2)) || die "缺少参数值: $1"
    case $1 in
        --disable-nginx) disable_nginx=$2 ;;
        --ip) public_ip=$2 ;;
        --https-port) https_port=$2 ;;
        --frp-port) frp_port=$2 ;;
        --frp-version) version=$2 ;;
        *) die "未知参数: $1" ;;
    esac
    shift 2
done
[[ $disable_nginx == yes || $disable_nginx == no ]] || die '--disable-nginx 请选择 yes 或 no。'
for port in "$https_port" "$frp_port"; do
    [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((port <= 65535 && port >= 1024)) || die '端口无效或需要特权。'
done
((frp_port >= 1024 && frp_port != https_port)) || die 'frp 端口必须非特权且与 HTTPS 不同。'
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'frp 版本无效。'
if [[ -z $public_ip ]]; then
    public_ip=$(hostname -I | awk '{print $1}')
fi
[[ $public_ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die '请传入 --ip 公网IPv4。'
for octet in ${public_ip//./ }; do
    [[ $octet == 0 || $octet != 0* ]] && ((octet <= 255)) || die 'IPv4 无效。'
done
case $public_ip in
    0.*|10.*|127.*|169.254.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|192.168.*|100.6[4-9].*|100.[789]?.*|100.1[01]?.*|100.12[0-7].*|192.0.[02].*|192.88.99.*|198.1[89].*|198.51.100.*|203.0.113.*|22[4-9].*|2[345]?.*)
        die '请传入 --ip 公网IPv4（阿里云 EIP），不要使用内网地址。' ;;
esac
arch=$(dpkg --print-architecture)
[[ $arch == amd64 || $arch == arm64 ]] || die '仅支持 amd64 / arm64。'
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y openssl curl tar ca-certificates
umask 077
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
package=frp_${version}_linux_${arch}
archive=/tmp/$package.tar.gz
if [[ -f $archive ]]; then
    [[ ! -L $archive && -O $archive ]] && ! find "$archive" -perm /022 -print | grep -q . || die '离线包须为 root 所有，且组和其他用户不可写。'
elif [[ ! -x /usr/local/bin/frps || $(/usr/local/bin/frps -v) != "$version" ]]; then
    archive=$work/frp.tar.gz
    curl -fL --retry 3 --proto '=https' "https://github.com/fatedier/frp/releases/download/v$version/$package.tar.gz" -o "$archive"
else
    archive=''
fi
if [[ -n $archive ]]; then
    tar -xOzf "$archive" "$package/frps" > "$work/frps"
    install -m 755 "$work/frps" /usr/local/bin/frps
fi
getent group agentrelay >/dev/null || groupadd --system agentrelay
id agentrelay >/dev/null 2>&1 || useradd --system -g agentrelay --no-create-home --shell /usr/sbin/nologin agentrelay
dir=/etc/agentrelay-frp
install -d -m 750 -o root -g agentrelay "$dir"
if [[ ! -f $dir/frps-ca.crt ]]; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -days 3651 -nodes \
        -subj '/CN=AgentRelay FRP CA' -addext 'basicConstraints=critical,CA:TRUE' \
        -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout "$dir/frps-ca.key" -out "$dir/frps-ca.crt"
fi
chmod 600 "$dir/frps-ca.key"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj '/CN=AgentRelay FRP' \
    -keyout "$work/frps.key" -out "$work/frps.csr"
printf 'subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' "$public_ip" > "$work/extensions"
openssl x509 -req -in "$work/frps.csr" -CA "$dir/frps-ca.crt" -CAkey "$dir/frps-ca.key" \
    -CAcreateserial -days 3650 -extfile "$work/extensions" -out "$work/frps.crt"
openssl verify -CAfile "$dir/frps-ca.crt" -verify_ip "$public_ip" "$work/frps.crt"
install -g agentrelay -m 640 "$work/frps.key" "$work/frps.crt" "$dir/"
config=$dir/frps.toml
if [[ -f $config ]]; then
    token=$(sed -n 's/^auth\.token = "\([0-9a-f]\{64\}\)"$/\1/p' "$config")
    [[ $token =~ ^[0-9a-f]{64}$ ]] || die '请检查已有 frps.toml 中的认证配置。'
else
    token=$(openssl rand -hex 32)
fi
cat > "$work/frps.toml" <<EOF
bindAddr = "0.0.0.0"
bindPort = $frp_port
proxyBindAddr = "0.0.0.0"
auth.method = "token"
auth.token = "$token"
transport.tls.force = true
transport.tls.certFile = "$dir/frps.crt"
transport.tls.keyFile = "$dir/frps.key"
allowPorts = [{ single = $https_port }]
EOF
install -g agentrelay -m 640 "$work/frps.toml" "$config"
/usr/local/bin/frps verify -c "$config"
removed=no
for site in /etc/nginx/sites-enabled/agentrelay-{frp,relay}; do
    if [[ -e $site || -L $site ]]; then
        unlink "$site"
        removed=yes
    fi
done
if [[ $removed == yes ]]; then
    if [[ $disable_nginx == yes ]]; then
        systemctl disable --now nginx
    elif systemctl is-active --quiet nginx; then
        systemctl reload nginx
    fi
fi
cat > /etc/systemd/system/agentrelay-frps.service <<'EOF'
[Unit]
Description=AgentRelay frps
After=network-online.target
Wants=network-online.target

[Service]
User=agentrelay
Group=agentrelay
ExecStart=/usr/local/bin/frps -c /etc/agentrelay-frp/frps.toml
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
chmod 644 /etc/systemd/system/agentrelay-frps.service
systemctl daemon-reload
systemctl enable agentrelay-frps.service
systemctl restart agentrelay-frps.service
systemctl is-active --quiet agentrelay-frps.service
cat > "$dir/summary.env" <<EOF
RELAY_ORIGIN=https://$public_ip:$https_port
FRPS_CA_CERT=$dir/frps-ca.crt
FRP_PORT=$frp_port
FRP_TOKEN=$token
EOF
chmod 600 "$dir/summary.env"
echo '部署完成。仅在可信终端执行 sudo cat /etc/agentrelay-frp/summary.env 查看配置；请勿分享令牌或私钥。'
