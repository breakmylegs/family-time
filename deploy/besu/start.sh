#!/bin/bash
# Starts the family's single-validator QBFT Besu (ADR 0014). On the first start it writes the
# genesis, with this node as the only validator, into the data volume; after that it reuses it.
# Gas is free (min-gas-price 0 and a zero base fee) but each block and call is capped at 50
# million, Cancun is on from block 0 (the contract needs it), and only the ETH, NET and WEB3 APIs
# answer: no QBFT, so nothing can vote in another validator and halt the chain.
#
# A genesis made before the 50 million block gas limit keeps its own limit; that is fine.
#
# Blocks (ADR 0028): one every BLOCK_SECONDS while there are transactions, and otherwise one only
# every EMPTY_BLOCK_SECONDS (QBFT's emptyblockperiodseconds), so an idle household's chain neither
# grows nor works. 0 makes a block every BLOCK_SECONDS whatever happens, as before.
#
# The validator key comes from the Docker secret init.sh made. The test project has no secret,
# so it makes a throwaway key in its temporary data folder.
set -euo pipefail

DATA=${BESU_DATA:-/opt/besu/data}
BLOCK_SECONDS=${BLOCK_SECONDS:-5}
EMPTY_BLOCK_SECONDS=${EMPTY_BLOCK_SECONDS:-0}
CHAIN_ID=${CHAIN_ID:-4242}
KEY=${BESU_NODE_KEY_FILE:-}

case "$BLOCK_SECONDS$EMPTY_BLOCK_SECONDS" in
  *[!0-9]*) echo "start.sh: BLOCK_SECONDS and EMPTY_BLOCK_SECONDS must be whole numbers of seconds" >&2; exit 1 ;;
esac
if [ "$EMPTY_BLOCK_SECONDS" -gt 0 ] && [ "$EMPTY_BLOCK_SECONDS" -le "$BLOCK_SECONDS" ]; then
  echo "start.sh: EMPTY_BLOCK_SECONDS ($EMPTY_BLOCK_SECONDS) must be longer than BLOCK_SECONDS ($BLOCK_SECONDS), or 0 for off" >&2
  exit 1
fi

mkdir -p "$DATA"
if [ -z "$KEY" ]; then
  # The test project only: it sets no key file.
  KEY=$DATA/throwaway-key
  [ -s "$KEY" ] || od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$KEY"
  echo "start.sh: no validator key file set, so using a throwaway one (tests only)"
elif [ ! -r "$KEY" ] || [ ! -s "$KEY" ]; then
  echo "start.sh: the validator key $KEY is missing or empty. Run ./scripts/init.sh again." >&2
  exit 1
fi

# Besu's launcher always starts a Java Flight Recorder recording (ADR 0028), which nothing here
# reads. A copy of the launcher without that one option runs Besu instead, from a folder of its own
# that links to the image's libraries. If the image's launcher ever changes so that the option is
# not there exactly once, the stock launcher runs, unchanged.
# Any step failing means the stock launcher: this can never stop the chain from starting.
light_launcher() {
  local launcher home light jfr='"-XX:StartFlightRecording,settings=default.jfc" '
  launcher=$(command -v besu) && [ -f "$launcher" ] || return 1
  launcher=$(readlink -f "$launcher") && home=$(cd "$(dirname "$launcher")/.." && pwd) || return 1
  [ -d "$home/lib" ] && [ "$(grep -o -F -- "$jfr" "$launcher" | wc -l)" = 1 ] || return 1
  # The copy from the container's last start, if any: only ever this script's own folders.
  rm -rf /tmp/besu-launch.??????
  light=$(mktemp -d /tmp/besu-launch.XXXXXX) || return 1
  if mkdir "$light/bin" && ln -s "$home/lib" "$light/lib" \
    && { [ ! -d "$home/plugins" ] || ln -s "$home/plugins" "$light/plugins"; } \
    && sed 's/"-XX:StartFlightRecording,settings=default\.jfc" //' "$launcher" > "$light/bin/besu" \
    && ! grep -q -F -- 'StartFlightRecording' "$light/bin/besu" \
    && [ $(($(wc -c < "$launcher") - $(wc -c < "$light/bin/besu"))) = "${#jfr}" ] \
    && chmod 0755 "$light" "$light/bin" "$light/bin/besu"; then
    # Exactly that option gone, and nothing else changed.
    BESU=$light/bin/besu
    return 0
  fi
  rm -rf "$light"
  return 1
}
BESU=besu
light_launcher 2>/dev/null || echo "start.sh: running Besu's own launcher, Flight Recorder and all"

# The short commands below (an address, an RLP encoding) need almost no memory: a small heap and
# the simplest collector start faster and lighter than the node's settings would (ADR 0028).
short() { JAVA_OPTS='' BESU_OPTS='-Xmx64m -XX:+UseSerialGC -XX:TieredStopAtLevel=1' "$BESU" "$@"; }

if [ ! -s "$DATA/genesis.json" ]; then
  short public-key export-address --node-private-key-file="$KEY" --to="$DATA/validator-address"
  printf '["%s"]' "$(tr -d '[:space:]' < "$DATA/validator-address")" > "$DATA/validators.json"
  extra=$(short rlp encode --from="$DATA/validators.json" --type=QBFT_EXTRA_DATA | tr -d '[:space:]')
  empty=''
  [ "$EMPTY_BLOCK_SECONDS" -gt 0 ] && empty="\"emptyblockperiodseconds\": $EMPTY_BLOCK_SECONDS, "
  cat > "$DATA/genesis.json.tmp" <<EOF
{
  "config": {
    "chainId": $CHAIN_ID,
    "berlinBlock": 0,
    "londonBlock": 0,
    "shanghaiTime": 0,
    "cancunTime": 0,
    "zeroBaseFee": true,
    "qbft": { ${empty}"blockperiodseconds": $BLOCK_SECONDS, "epochlength": 30000, "requesttimeoutseconds": $((BLOCK_SECONDS * 2)) }
  },
  "nonce": "0x0",
  "timestamp": "0x0",
  "gasLimit": "0x2faf080",
  "difficulty": "0x1",
  "mixHash": "0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365",
  "coinbase": "0x0000000000000000000000000000000000000000",
  "alloc": {},
  "extraData": "$extra"
}
EOF
  mv "$DATA/genesis.json.tmp" "$DATA/genesis.json"
  echo "start.sh: wrote the genesis for validator $(cat "$DATA/validator-address")"
elif [ "$EMPTY_BLOCK_SECONDS" -gt 0 ] && ! grep -q '"emptyblockperiodseconds"' "$DATA/genesis.json"; then
  # A chain from before ADR 0028: the one change start.sh ever makes to an existing genesis, and
  # only this one. emptyblockperiodseconds only decides when this node proposes; no block
  # validation rule reads it, so every block already made stays valid, and the genesis block (and
  # so the chain) is the same, because a genesis's config is not part of the block. The new file
  # must be the old one with exactly that key added, or nothing changes. The old file is kept.
  g=$DATA/genesis.json
  if [ "$(grep -c '"qbft": {' "$g")" = 1 ]; then
    sed "s/\"qbft\": {/\"qbft\": { \"emptyblockperiodseconds\": $EMPTY_BLOCK_SECONDS,/" "$g" > "$g.tmp"
    if [ "$(grep -c '"emptyblockperiodseconds"' "$g.tmp")" = 1 ] \
      && sed "s/\"qbft\": { \"emptyblockperiodseconds\": $EMPTY_BLOCK_SECONDS,/\"qbft\": {/" "$g.tmp" | cmp -s - "$g"; then
      [ -e "$g.before-adr-0028" ] || cp -p "$g" "$g.before-adr-0028"
      mv "$g.tmp" "$g"
      echo "start.sh: added emptyblockperiodseconds $EMPTY_BLOCK_SECONDS to the existing genesis (ADR 0028); the old one is $g.before-adr-0028"
    else
      rm -f "$g.tmp"
      echo "start.sh: could not add emptyblockperiodseconds to the genesis cleanly, so it is unchanged: a block every $BLOCK_SECONDS s as before" >&2
    fi
  else
    echo "start.sh: the genesis has no qbft section start.sh recognises, so it is unchanged: a block every $BLOCK_SECONDS s as before" >&2
  fi
fi

# The node key must be the genesis validator, or this lone validator never proposes a block and the
# chain sits at block 0 with its RPC answering as if all were well (ADR 0026). Checked on every
# start, so a key replaced after the genesis was written is caught too. Only reads.
#
# The answer depends on the key and the genesis and nothing else, so it is kept with a fingerprint
# of both (ADR 0028): the next start with the same key and the same genesis reuses it, without two
# more Java start-ups, and any change to either checks again from scratch. The fingerprint is one
# SHA-256 over both files, which reveals nothing of the key.
fingerprint=$(cat "$KEY" "$DATA/genesis.json" | sha256sum | cut -d' ' -f1)
checked="$DATA/validator-check"
node_address=''
if [ -s "$checked" ] && [ "$(cut -d' ' -f1 "$checked")" = "$fingerprint" ]; then
  node_address=$(cut -d' ' -f2 "$checked")
  echo "start.sh: this node's validator address is $node_address, a genesis validator (checked before, with this same key and genesis)"
else
  check=$(mktemp -d)
  short --data-path="$check/data" public-key export-address --node-private-key-file="$KEY" --to="$check/address" >/dev/null
  node_address=$(tr -d '[:space:]' < "$check/address" | tr 'A-F' 'a-f')
  sed -n 's/.*"extraData"[[:space:]]*:[[:space:]]*"\(0x[0-9a-fA-F]*\)".*/\1/p' "$DATA/genesis.json" > "$check/extra"
  validators=$(short rlp decode --from="$check/extra" --type=QBFT_EXTRA_DATA 2>/dev/null | grep -oiE '0x[0-9a-f]{40}' | tr 'A-F' 'a-f' | tr '\n' ' ' || true)
  rm -rf "$check"
  echo "start.sh: this node's validator address is $node_address; the genesis validators are: ${validators:-none found}"
  case " $validators " in
    *" $node_address "*)
      if [[ "$node_address" =~ ^0x[0-9a-f]{40}$ ]]; then
        printf '%s %s\n' "$fingerprint" "$node_address" > "$checked.tmp"
        mv "$checked.tmp" "$checked"
      fi
      ;;
    *)
      rm -f "$checked"
      echo "start.sh: this node's key is not a validator in $DATA/genesis.json, so the chain would never make a block. Is the key the one the genesis was written with? (ADR 0026)" >&2
      exit 1
      ;;
  esac
fi

# Drop root (ADR 0014, 0017). Started as root only to read the key secret, which Compose mounts
# root-only: the key is copied to a tmpfs that Besu's own user owns, the data folder is handed to
# that user, and Besu runs as it. If any step is not possible (an image without setpriv or the
# besu user), it carries on as root and says so, rather than leave the chain stopped.
RUN_AS=()
if [ "$(id -u)" = 0 ] && id besu >/dev/null 2>&1 && command -v setpriv >/dev/null 2>&1 && [ -d /run/besu ]; then
  if install -o besu -g besu -m 0400 "$KEY" /run/besu/node_key 2>/dev/null && chown -R besu:besu "$DATA" 2>/dev/null; then
    KEY=/run/besu/node_key
    RUN_AS=(setpriv --reuid=besu --regid=besu --init-groups --)
  else
    echo "start.sh: could not hand the key and data to the besu user, so Besu runs as root" >&2
  fi
fi

# Only the ledger signer may send transactions, when allowlist.sh has written the list. The test
# project has none, so any account may.
PERMS=()
ACCOUNTS=${PERMISSIONS_FILE:-/permissions/accounts.toml}
if [ -s "$ACCOUNTS" ]; then
  PERMS=(--permissions-accounts-config-file-enabled --permissions-accounts-config-file="$ACCOUNTS")
  echo "start.sh: account permissioning on, from $ACCOUNTS"
fi

# P2P is on but shut in (ADR 0026): Besu 26 starts its synchronizer only when P2P is enabled, and a
# QBFT validator's block production is switched on only by the synchronizer finishing its initial
# sync. With --p2p-enabled=false the node answers RPC but never makes a block. So P2P listens on the
# container's own loopback, which nothing outside the container can reach (and Compose publishes no
# P2P port), with discovery off and no peers allowed: no other node can ever connect.
#
# Sized for one household on a small server (ADR 0028): no parallel transaction processing or
# parallel state roots (two cores, a handful of transactions), a small RocksDB cache with two
# background threads (so a slow disk's flushes do not hold up the next block) and no table-cache
# warm-up, a transaction pool capped in memory, and no NAT
# detection or gas-price sampling. The JVM's own settings come from BESU_OPTS (compose.yml).
exec "${RUN_AS[@]}" "$BESU" "${PERMS[@]}" \
  --data-path="$DATA/chain" \
  --genesis-file="$DATA/genesis.json" \
  --node-private-key-file="$KEY" \
  --min-gas-price=0 \
  --p2p-enabled=true \
  --p2p-host=127.0.0.1 \
  --p2p-interface=127.0.0.1 \
  --discovery-enabled=false \
  --max-peers=0 \
  --nat-method=NONE \
  --rpc-http-enabled \
  --rpc-http-host=0.0.0.0 \
  --rpc-http-port=8545 \
  --rpc-http-api=ETH,NET,WEB3 \
  --rpc-gas-cap=50000000 \
  --rpc-http-max-active-connections=16 \
  --host-allowlist=besu,localhost \
  --api-gas-price-blocks=0 \
  --bonsai-parallel-tx-processing-enabled=false \
  --bonsai-parallel-state-root-computation-enabled=false \
  --tx-pool-layer-max-capacity=8000000 \
  --Xplugin-rocksdb-cache-capacity=16777216 \
  --Xplugin-rocksdb-background-thread-count=2 \
  --Xplugin-rocksdb-max-open-files=256 \
  --Xplugin-rocksdb-table-cache-warmup-enabled=false \
  --logging=INFO
