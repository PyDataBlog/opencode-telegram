# Host Prerequisites & k3s Setup

`opencode-telegram` targets single-node Kubernetes (`k3s`, `microk8s`, or `k3d`) on `linux/amd64`.

## 1. Verify CPU AVX Support

Bun and the OpenCode V2 binary require `avx` or `avx2` CPU instructions on `linux/amd64`:

```bash
grep -owE 'avx|avx2' /proc/cpuinfo | head -n 1
```

## 2. Raise Host `inotify` & Map Limits

Parallel worktree builds (Rust, Go, Python, Node) quickly exhaust default Linux `inotify` limits:

```bash
sudo tee /etc/sysctl.d/99-opencode-k8s.conf <<'EOF'
fs.inotify.max_user_watches = 1048576
fs.inotify.max_user_instances = 2048
fs.inotify.max_queued_events = 65536
vm.max_map_count = 262144
EOF
sudo sysctl --system
```

## 3. Install Native `k3s` (Zero-Ingress Default)

For the default zero-exposed-ports deployment, install `k3s` without public ingress or LoadBalancer controllers:

```bash
curl -sfL https://get.k3s.io | sh -s - --disable traefik --disable servicelb
```

Next: [Telegram Supergroup Setup](./telegram-setup.md).
