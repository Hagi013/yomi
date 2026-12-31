# 索引を作るための、使い捨てコンテナのイメージ。
# 版はすべて固定する。rust-src がないと、エラーも出ずに解決率が大きく落ちる。
FROM rust:1.100.1-slim-bookworm AS build
COPY egress.rs /egress.rs
RUN rustc -O --edition 2021 -o /egress /egress.rs

FROM rust:1.100.1-slim-bookworm
ARG RA_VERSION=2026-12-28
ARG TARGETARCH
RUN set -eu; \
    case "$TARGETARCH" in \
      arm64) a=aarch64; h=8c44f363581353a47fe8d8f200548ee98526015c9e0d9e40480ef83a434c4a77 ;; \
      amd64) a=x86_64;  h=2611c78a21cddfc3f7e8755783b1d984b81f4cf23f5cfec70a4f3a0378429578 ;; \
      *) echo "対応していないCPUです: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    apt-get update; apt-get install -y --no-install-recommends curl git; rm -rf /var/lib/apt/lists/*; \
    curl -fsSL -o /tmp/ra.gz "https://github.com/rust-lang/rust-analyzer/releases/download/${RA_VERSION}/rust-analyzer-${a}-unknown-linux-gnu.gz"; \
    echo "$h  /tmp/ra.gz" | sha256sum -c -; \
    rm -f /usr/local/cargo/bin/rust-analyzer; \
    gunzip -c /tmp/ra.gz > /usr/local/bin/rust-analyzer; chmod 755 /usr/local/bin/rust-analyzer; rm /tmp/ra.gz; \
    rustup component add rust-src; \
    test -d "$(rustc --print sysroot)/lib/rustlib/src/rust/library/core"
# リポジトリの rust-toolchain.toml より優先させる
ENV RUSTUP_TOOLCHAIN=1.100.1
COPY --from=build /egress /usr/local/bin/egress
RUN useradd --uid 1000 --create-home yomi && mkdir /work && chown 1000:1000 /work
USER 1000
WORKDIR /work
