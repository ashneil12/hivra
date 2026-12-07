FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    systemd systemd-sysv openssh-server sudo curl ca-certificates gnupg iproute2 \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && useradd -m -s /bin/bash -G sudo hivra-test \
 && echo "hivra-test ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/hivra-test \
 && chmod 0440 /etc/sudoers.d/hivra-test

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
