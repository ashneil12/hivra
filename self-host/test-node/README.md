# Local Systemd Fake-VPS Test Node

Disposable Ubuntu 24.04 container running real `systemd` and OpenSSH for testing Hivra's server enrollment, `services/host-connector/`, and `self-host/install.sh --check` locally without spending cloud capacity.

## Usage

```bash
bash self-host/test-node/up.sh
docker exec -it hivra-test-node bash
bash self-host/test-node/down.sh
```
